import { FIELD_PREFIX, openTextPdf, writeTextPdfResult } from './text-engine.ts';
import type {
  AddedField,
  BoxUpdate,
  Rect,
  TextChanges,
  TextField,
  TextSnapshot,
  WrittenTextPdf,
} from './text-engine.ts';
import { hash } from './recovery.ts';
import {
  normalizeSymbols,
  validColor,
  validSpacing,
  spacedWidth,
  textGraphemes,
} from './text-format.ts';
import type { PdfColor, PdfFonts, TextFormat } from './text-format.ts';
import type { BackupPurpose } from './recovery.ts';
import { InteractionGate } from './interaction-gate.ts';
import { INK_PREFIX, strokeBounds, validateStroke } from './ink-engine.ts';
import type { InkKind, InkStroke, Point } from './ink-engine.ts';
import { growRuledBlock, validRuledLayout } from './ruled-text.ts';
import type { RuledLayout } from './ruled-text';
import fontkit from '@pdf-lib/fontkit';
import type { Font } from '@pdf-lib/fontkit';
import type { FontFamily } from './text-format.ts';
import { wrapText } from './wrap-text.ts';
import type { ChoiceField } from './choice-engine.ts';
import {
  MARK_PREFIX,
  isTextMark,
  NOTE_SIZE,
  pdfDate,
  quadsOverlap,
  subtractQuads,
  unionRect,
  validateMark,
} from './mark-engine.ts';
import type { MarkKind, PdfMark, TextMarkKind } from './mark-engine.ts';
import { SHAPE_PREFIX, shapeRect, validateShape } from './shape-engine.ts';
import type { PdfShape, Point as ShapePoint, ShapeKind } from './shape-engine.ts';
import { IMAGE_PREFIX, storeImage, validateImage } from './image-engine.ts';
import type { PdfImage, QuarterTurn } from './image-engine.ts';

const MAX_HISTORY_ENTRIES = 50;
export const AUTOSAVE_IDLE_MS = 1500;
export const AUTOSAVE_CHECKPOINT_MS = 15_000;

export interface PdfStore {
  draft?: {
    read(): Promise<PdfDraft | null>;
    write(draft: PdfDraft): Promise<void>;
    clear(): Promise<void>;
  };
  read(): Promise<Uint8Array>;
  write(bytes: Uint8Array): Promise<void>;
  backup(bytes: Uint8Array, purpose?: BackupPurpose): Promise<string>;
}
type TextState = {
  fields: TextField[];
  choiceFields?: ChoiceField[];
  choices?: Map<string, string>;
  markList?: PdfMark[];
  marks?: Map<string, PdfMark>;
  deletedMarks?: Set<string>;
  shapeList?: PdfShape[];
  shapes?: Map<string, PdfShape>;
  deletedShapes?: Set<string>;
  imageList?: PdfImage[];
  images?: Map<string, PdfImage>;
  deletedImages?: Set<string>;
  values: TextChanges['values'];
  added: TextChanges['added'];
  boxes: TextChanges['boxes'];
  deleted: TextChanges['deleted'];
  formats: TextChanges['formats'];
};
export interface PdfObject {
  kind: 'text' | 'ink' | 'shape' | 'image';
  id: string;
}
export type CopiedPdfObject =
  | {
      kind: 'text';
      page: number;
      rect: Rect;
      rotation: number;
      value: string;
      fontSize: number;
      fontFamily: FontFamily;
      color: PdfColor;
      multiline: boolean;
      ruled?: RuledLayout;
      letterSpacing?: number;
      lineSpacing?: number;
      alignment?: TextFormat['alignment'];
    }
  | {
      kind: 'ink';
      page: number;
      rect: Rect;
      points: Point[];
      strokeKind: InkKind;
      width: number;
      color: PdfColor;
      opacity: number;
    }
  | { kind: 'shape'; page: number; rect: Rect; shape: PdfShape }
  | { kind: 'image'; page: number; rect: Rect; image: PdfImage };

/** Area a shape covers for group moves: its (turned) box, or the line between its ends. */
export function shapeArea(shape: PdfShape): Rect {
  if (shape.box) {
    return shapeRect(shape);
  }
  const [a, b] = [shape.start!, shape.end!];
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}
export function shiftShape(shape: PdfShape, dx: number, dy: number): PdfShape {
  const next = structuredClone(shape);
  if (next.box) {
    next.box = [next.box[0] + dx, next.box[1] + dy, next.box[2] + dx, next.box[3] + dy];
  } else {
    next.start = [next.start![0] + dx, next.start![1] + dy];
    next.end = [next.end![0] + dx, next.end![1] + dy];
  }
  return next;
}
type UndoEntry =
  | { kind: 'objects'; state: TextState; strokes: InkStroke[] }
  | { kind: 'ink'; strokes: InkStroke[] }
  | { kind: 'text'; state: TextState; key: string; time: number };

export interface PdfDraft {
  baselineHash: string;
  bytes: Uint8Array;
}
export type SaveStatus = 'saved' | 'unsaved' | 'saving' | 'error' | 'conflict';
export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) {
    return true;
  }
  if (a.length !== b.length) {
    return false;
  }
  let offset = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const words = Math.floor(a.length / 4);
    const a32 = new Uint32Array(a.buffer, a.byteOffset, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let i = 0; i < words; i++) {
      if (a32[i] !== b32[i]) {
        return false;
      }
    }
    offset = words * 4;
  }
  for (let i = offset; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
function sameStrokes(a: InkStroke[], b: InkStroke[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (left === right) {
      continue;
    }
    if (
      left.id !== right.id ||
      left.page !== right.page ||
      left.kind !== right.kind ||
      left.width !== right.width ||
      left.opacity !== right.opacity ||
      left.readOnly !== right.readOnly ||
      left.hidden !== right.hidden ||
      left.color[0] !== right.color[0] ||
      left.color[1] !== right.color[1] ||
      left.color[2] !== right.color[2] ||
      left.rect[0] !== right.rect[0] ||
      left.rect[1] !== right.rect[1] ||
      left.rect[2] !== right.rect[2] ||
      left.rect[3] !== right.rect[3] ||
      left.points.length !== right.points.length
    ) {
      return false;
    }
    for (let j = 0; j < left.points.length; j++) {
      if (
        left.points[j]![0] !== right.points[j]![0] ||
        left.points[j]![1] !== right.points[j]![1]
      ) {
        return false;
      }
    }
  }
  return true;
}
const emptyChanges = (): TextChanges => ({
  values: new Map(),
  added: new Map(),
  boxes: new Map(),
  deleted: new Set(),
  strokes: new Map(),
  deletedStrokes: new Set(),
  formats: new Map(),
  choices: new Map(),
  marks: new Map(),
  deletedMarks: new Set(),
  shapes: new Map(),
  deletedShapes: new Set(),
  images: new Map(),
  deletedImages: new Set(),
});

/** One session per vault PDF; every view shares its model and serialized writer. */
export class TextSession {
  snapshot: TextSnapshot;
  renderEpoch = 0;
  renderBytes(): Promise<Uint8Array> {
    return Promise.resolve((this.displayBytes ?? this.seed).slice());
  }
  status: SaveStatus = 'saved';
  error = '';
  backupPath = '';
  private seed: Uint8Array;
  private displayBytes?: Uint8Array;
  private baseline: Uint8Array;
  private store: PdfStore;
  private font: PdfFonts;
  private metrics = new Map<FontFamily, Font>();
  private changes: TextChanges = emptyChanges();
  private undoHistory: UndoEntry[] = [];
  private inkAction?: InkStroke[];
  private inkActionChanged = false;
  private inkOwner?: object;
  private redoHistory: UndoEntry[] = [];
  private seedStrokeIds = new Set<string>();
  private draftQueue: Promise<void> = Promise.resolve();
  private candidate?: { revision: number; result: WrittenTextPdf };
  private revision = 0;
  private savedRevision = 0;
  private draftRevision = -1;
  private lastDraft?: { baseline: Uint8Array; bytes: Uint8Array };
  get drafted(): boolean {
    return this.dirty && this.draftRevision === this.revision;
  }
  private queue: Promise<void> = Promise.resolve();
  private listeners = new Set<() => void>();
  private writing = false;
  private interactions = new InteractionGate();
  private activeGestures = 0;
  private autosaveViews: ((error: unknown) => void)[] = [];
  private autosaveTimer?: number;
  private autosavePending = false;
  private autosaveDelayMs = AUTOSAVE_IDLE_MS;
  private autosaveCheckpointMs = AUTOSAVE_CHECKPOINT_MS;
  private firstPendingAt?: number;
  private lastCheckpointAt?: number;
  private autoCheckpointing = false;
  private editEpoch = 0;
  private waitingForInteraction = false;
  private textEditors = new Map<string, number>();
  private persistedFieldNames: Set<string>;
  private replacements = 0;
  get replacing(): boolean {
    return this.replacements > 0;
  }
  private assertAvailable(): void {
    if (this.replacing) {
      throw new Error('Wait for the PDF reload or restore to finish before editing.');
    }
  }

  /** Empty placeholders stay alive while any view is actively typing in them. */
  beginTextEdit(name: string): () => void {
    this.textEditors.set(name, (this.textEditors.get(name) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      const count = (this.textEditors.get(name) ?? 1) - 1;
      if (count) {
        this.textEditors.set(name, count);
      } else {
        this.textEditors.delete(name);
      }
    };
  }
  pruneEmptyBoxes(only?: string): number {
    if (this.conflicted || this.replacing) {
      return 0;
    }
    const empty = this.snapshot.fields.filter(
      (field) =>
        this.changes.added.has(field.name) &&
        !this.persistedFieldNames.has(field.name) &&
        field.owned &&
        !field.readOnly &&
        !field.value.trim() &&
        (!only || field.name === only) &&
        !this.textEditors.has(field.name),
    );
    for (const field of empty) {
      this.delete(field.name);
    }
    return empty.length;
  }

  private constructor(
    store: PdfStore,
    font: PdfFonts,
    seed: Uint8Array,
    snapshot: TextSnapshot,
    displayBytes?: Uint8Array,
  ) {
    this.store = store;
    this.font = font;
    this.seed = seed;
    this.displayBytes = displayBytes;
    this.baseline = seed;
    this.snapshot = snapshot;
    this.seedStrokeIds = new Set(snapshot.strokes.map((stroke) => stroke.id));
    this.persistedFieldNames = new Set(snapshot.fields.map((field) => field.name));
  }

  static async open(store: PdfStore, font: PdfFonts): Promise<TextSession> {
    const [bytes, draft] = await Promise.all([store.read(), store.draft?.read()]);
    const source = draft?.bytes ?? bytes;
    const { snapshot, displayBytes } = await openTextPdf(source);
    const seed = source.slice();
    const session = new TextSession(store, font, seed, snapshot, displayBytes);
    session.baseline = draft ? bytes.slice() : seed;
    if (draft) {
      session.lastDraft = { baseline: session.baseline, bytes: seed };
    }
    if (draft && !equalBytes(bytes, draft.bytes)) {
      session.revision = 1;
      session.draftRevision = 1;
      session.status = (await hash(bytes)) === draft.baselineHash ? 'unsaved' : 'conflict';
      if (session.status === 'conflict') {
        session.error =
          'A recovered draft belongs to an older PDF. Pending edits are preserved. Reload to discard them and use the current file.';
      }
    }
    return session;
  }

  subscribe(callback: () => void): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }
  private removedFieldListeners = new Set<(field: TextField) => void>();
  subscribeRemovedField(callback: (field: TextField) => void): () => void {
    this.removedFieldListeners.add(callback);
    return () => this.removedFieldListeners.delete(callback);
  }
  private removedField(field: TextField): void {
    for (const listener of this.removedFieldListeners) {
      listener(field);
    }
  }
  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
  private changed(): void {
    this.revision++;
    if (this.status !== 'conflict') {
      this.status = this.writing && !this.waitingForInteraction ? 'saving' : 'unsaved';
    }
    this.error = '';
    this.notify();
  }
  get dirty(): boolean {
    return this.revision !== this.savedRevision;
  }
  private get conflicted(): boolean {
    return this.status === 'conflict';
  }

  /** Set a checkbox/radio on-state or a dropdown/list export value ('' turns it off or clears it). */
  setChoice(name: string, value: string): void {
    this.assertAvailable();
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before editing after an external change.');
    }
    const field = this.snapshot.choices?.find((field) => field.name === name);
    if (!field || field.readOnly) {
      throw new Error('This form field is not editable.');
    }
    const valid =
      value === '' ||
      (field.kind === 'checkbox' || field.kind === 'radio'
        ? field.widgets.some((widget) => widget.onValue === value)
        : field.options.some((option) => option.value === value));
    if (!valid) {
      throw new Error(`"${value}" is not an option of this field.`);
    }
    if (field.value === value) {
      return;
    }
    this.rememberText(`choice:${name}`, false);
    field.value = value;
    (this.changes.choices ??= new Map()).set(name, value);
    this.changed();
  }

  /** Add a text highlight (quads in PDF points) or a comment note at a point. */
  addMark(input: {
    page: number;
    kind: MarkKind;
    quads?: Rect[];
    at?: [number, number];
    color: PdfColor;
    opacity?: number;
    comment?: string;
  }): PdfMark {
    this.assertEditable();
    const bounds = this.snapshot.pages[input.page - 1];
    if (!bounds) {
      throw new Error('The page no longer exists.');
    }
    let rect: Rect;
    let quads: Rect[] = [];
    if (isTextMark(input.kind)) {
      quads = (input.quads ?? []).map(
        (quad) =>
          [
            Math.max(bounds[0], quad[0]),
            Math.max(bounds[1], quad[1]),
            Math.min(bounds[2], quad[2]),
            Math.min(bounds[3], quad[3]),
          ] as Rect,
      );
      quads = quads.filter((quad) => quad[2] > quad[0] && quad[3] > quad[1]);
      if (!quads.length) {
        throw new Error('Select some text on the PDF page to highlight it.');
      }
      rect = unionRect(quads);
    } else {
      const [x, y] = input.at ?? [bounds[0] + 20, bounds[3] - 20];
      const left = Math.min(Math.max(bounds[0], x), bounds[2] - NOTE_SIZE);
      const top = Math.max(Math.min(bounds[3], y), bounds[1] + NOTE_SIZE);
      rect = [left, top - NOTE_SIZE, left + NOTE_SIZE, top];
    }
    const mark: PdfMark = {
      id: `${MARK_PREFIX}${crypto.randomUUID()}`,
      page: input.page,
      kind: input.kind,
      quads,
      rect,
      color: [...input.color] as PdfColor,
      opacity: input.kind === 'highlight' ? (input.opacity ?? 0.45) : 1,
      comment: input.comment ?? '',
      modified: pdfDate(),
    };
    validateMark(mark, bounds);
    this.rememberText(`mark:${mark.id}`, false);
    (this.snapshot.marks ??= []).push(mark);
    (this.changes.marks ??= new Map()).set(mark.id, structuredClone(mark));
    this.changed();
    return mark;
  }

  /** Change a highlight's comment or colour; typing in one comment merges into one undo step. */
  updateMark(id: string, update: { comment?: string; color?: PdfColor }): void {
    this.assertEditable();
    const mark = this.snapshot.marks?.find((item) => item.id === id);
    if (!mark) {
      throw new Error('This highlight no longer exists.');
    }
    if (update.color && !validColor(update.color)) {
      throw new Error('Invalid color.');
    }
    if (
      (update.comment === undefined || update.comment === mark.comment) &&
      (!update.color || update.color.every((value, i) => value === mark.color[i]))
    ) {
      return;
    }
    this.rememberText(update.color ? `mark:${id}` : `mark-comment:${id}`, !update.color);
    if (update.comment !== undefined) {
      mark.comment = update.comment;
    }
    if (update.color) {
      mark.color = [...update.color] as PdfColor;
    }
    mark.modified = pdfDate();
    (this.changes.marks ??= new Map()).set(id, structuredClone(mark));
    this.changed();
  }

  /** Draw a rectangle/ellipse (box) or a line/arrow (start → end), in PDF points. */
  addShape(input: {
    page: number;
    kind: ShapeKind;
    box?: Rect;
    start?: ShapePoint;
    end?: ShapePoint;
    color: PdfColor;
    fill?: PdfColor;
    width: number;
    opacity?: number;
    rotation?: number;
  }): PdfShape {
    this.assertEditable();
    const bounds = this.snapshot.pages[input.page - 1];
    if (!bounds) {
      throw new Error('The page no longer exists.');
    }
    const boxed = input.kind === 'rectangle' || input.kind === 'ellipse';
    const shape: PdfShape = {
      id: `${SHAPE_PREFIX}${crypto.randomUUID()}`,
      page: input.page,
      kind: input.kind,
      ...(boxed
        ? { box: [...input.box!] as Rect }
        : { start: [...input.start!] as ShapePoint, end: [...input.end!] as ShapePoint }),
      color: [...input.color] as PdfColor,
      ...(boxed && input.fill ? { fill: [...input.fill] as PdfColor } : {}),
      width: input.width,
      opacity: input.opacity ?? 1,
      modified: pdfDate(),
      ...(boxed && input.rotation ? { rotation: input.rotation } : {}),
    };
    validateShape(shape, bounds);
    this.rememberText(`shape:${shape.id}`, false);
    (this.snapshot.shapes ??= []).push(shape);
    (this.changes.shapes ??= new Map()).set(shape.id, structuredClone(shape));
    this.changed();
    return shape;
  }

  /** Move, resize or restyle a shape (one undo step each). */
  updateShape(
    id: string,
    update: Partial<Pick<PdfShape, 'box' | 'start' | 'end' | 'color' | 'width' | 'rotation'>> & {
      fill?: PdfColor | null;
      locked?: boolean;
    },
  ): void {
    this.assertEditable();
    const shape = this.snapshot.shapes?.find((item) => item.id === id);
    if (!shape) {
      throw new Error('This shape no longer exists.');
    }
    const next: PdfShape = structuredClone(shape);
    if (update.box) {
      next.box = [...update.box] as Rect;
    }
    if (update.start) {
      next.start = [...update.start] as ShapePoint;
    }
    if (update.end) {
      next.end = [...update.end] as ShapePoint;
    }
    if (update.color) {
      next.color = [...update.color] as PdfColor;
    }
    if (update.width !== undefined) {
      next.width = update.width;
    }
    const geometry =
      !!update.box || !!update.start || !!update.end || update.rotation !== undefined;
    if (shape.locked && update.locked !== false && geometry) {
      throw new Error('This shape is locked. Unlock it to move, resize or rotate it.');
    }
    if (update.locked !== undefined) {
      if (update.locked) {
        next.locked = true;
      } else {
        delete next.locked;
      }
    }
    if (update.rotation !== undefined && next.box) {
      // Keep angles in (-180, 180]; an unrotated shape stores no angle.
      const turn = ((((update.rotation + 180) % 360) + 360) % 360) - 180;
      if (Math.abs(turn) < 0.01) {
        delete next.rotation;
      } else {
        next.rotation = turn === -180 ? 180 : Math.round(turn * 100) / 100;
      }
    }
    if (update.fill === null) {
      delete next.fill;
    } else if (update.fill && (next.kind === 'rectangle' || next.kind === 'ellipse')) {
      next.fill = [...update.fill] as PdfColor;
    }
    next.modified = pdfDate();
    validateShape(next, this.snapshot.pages[shape.page - 1]!);
    if (JSON.stringify({ ...next, modified: '' }) === JSON.stringify({ ...shape, modified: '' })) {
      return;
    }
    this.rememberText(`shape:${id}`, false);
    Object.assign(shape, next);
    if (!next.fill) {
      delete shape.fill;
    }
    if (!next.rotation) {
      delete shape.rotation;
    }
    if (!next.locked) {
      delete shape.locked;
    }
    (this.changes.shapes ??= new Map()).set(id, structuredClone(shape));
    this.changed();
  }

  deleteShape(id: string): void {
    this.assertEditable();
    const shape = this.snapshot.shapes?.find((item) => item.id === id);
    if (!shape) {
      return;
    }
    if (shape.locked) {
      throw new Error('This shape is locked. Unlock it before deleting it.');
    }
    this.rememberText(`shape:${id}`, false);
    this.snapshot.shapes = (this.snapshot.shapes ?? []).filter((item) => item.id !== id);
    this.changes.shapes?.delete(id);
    (this.changes.deletedShapes ??= new Set()).add(id);
    this.changed();
  }

  /** Place a PNG or JPEG picture (one undo step). */
  addImage(input: {
    page: number;
    box: Rect;
    bytes?: Uint8Array;
    source?: string;
    rotation?: QuarterTurn;
  }): PdfImage {
    this.assertEditable();
    const bounds = this.snapshot.pages[input.page - 1];
    if (!bounds) {
      throw new Error('The page no longer exists.');
    }
    const image: PdfImage = {
      id: `${IMAGE_PREFIX}${crypto.randomUUID()}`,
      page: input.page,
      box: [...input.box] as Rect,
      ...(input.rotation ? { rotation: input.rotation } : {}),
      source: input.bytes ? storeImage(input.bytes) : input.source!,
      modified: pdfDate(),
    };
    validateImage(image, bounds);
    this.rememberText(`image:${image.id}`, false);
    (this.snapshot.images ??= []).push(image);
    (this.changes.images ??= new Map()).set(image.id, structuredClone(image));
    this.changed();
    return image;
  }

  /** Move, resize, turn or lock a picture (one undo step each). */
  updateImage(id: string, update: { box?: Rect; rotation?: QuarterTurn; locked?: boolean }): void {
    this.assertEditable();
    const image = this.snapshot.images?.find((item) => item.id === id);
    if (!image) {
      throw new Error('This picture no longer exists.');
    }
    if (image.locked && update.locked !== false && (update.box || update.rotation !== undefined)) {
      throw new Error('This picture is locked. Unlock it to move, resize or turn it.');
    }
    const next: PdfImage = structuredClone(image);
    if (update.box) {
      next.box = [...update.box] as Rect;
    }
    if (update.rotation !== undefined) {
      next.rotation = (((update.rotation % 360) + 360) % 360) as QuarterTurn;
    }
    if (update.locked !== undefined) {
      next.locked = update.locked || undefined;
    }
    if (!next.rotation) {
      delete next.rotation;
    }
    if (!next.locked) {
      delete next.locked;
    }
    if (JSON.stringify({ ...next, modified: '' }) === JSON.stringify({ ...image, modified: '' })) {
      return;
    }
    next.modified = pdfDate();
    validateImage(next, this.snapshot.pages[image.page - 1]!);
    this.rememberText(`image:${id}`, false);
    for (const key of ['rotation', 'locked'] as const) {
      delete image[key];
    }
    Object.assign(image, next);
    (this.changes.images ??= new Map()).set(id, structuredClone(image));
    this.changed();
  }

  deleteImage(id: string): void {
    this.assertEditable();
    const image = this.snapshot.images?.find((item) => item.id === id);
    if (!image) {
      return;
    }
    if (image.locked) {
      throw new Error('This picture is locked. Unlock it before deleting it.');
    }
    this.rememberText(`image:${id}`, false);
    this.snapshot.images = (this.snapshot.images ?? []).filter((item) => item.id !== id);
    this.changes.images?.delete(id);
    (this.changes.deletedImages ??= new Set()).add(id);
    this.changed();
  }

  /** Highlights on this page that the selection touches. */
  highlightsAt(page: number, cuts: Rect[], kind: TextMarkKind = 'highlight'): PdfMark[] {
    return (this.snapshot.marks ?? []).filter(
      (mark) => mark.page === page && mark.kind === kind && quadsOverlap(mark.quads, cuts),
    );
  }

  /**
   * Remove the selected parts of highlights on a page as one undo step. Marks left
   * without any highlighted text are deleted; the rest keep their colour and comment.
   */
  eraseHighlights(
    page: number,
    cuts: Rect[],
    kind: TextMarkKind = 'highlight',
    keep: ReadonlySet<string> = new Set(),
  ): number {
    this.assertEditable();
    const touched = this.highlightsAt(page, cuts, kind).filter((mark) => !keep.has(mark.id));
    if (!touched.length) {
      return 0;
    }
    this.rememberText(`mark-erase:${page}`, false);
    const bounds = this.snapshot.pages[page - 1]!;
    for (const mark of touched) {
      const quads = subtractQuads(mark.quads, cuts);
      if (!quads.length) {
        this.snapshot.marks = this.snapshot.marks!.filter((item) => item.id !== mark.id);
        this.changes.marks?.delete(mark.id);
        (this.changes.deletedMarks ??= new Set()).add(mark.id);
        continue;
      }
      mark.quads = quads;
      mark.rect = unionRect(quads);
      mark.modified = pdfDate();
      validateMark(mark, bounds);
      (this.changes.marks ??= new Map()).set(mark.id, structuredClone(mark));
    }
    this.changed();
    return touched.length;
  }

  /**
   * Bring a shape or image to the front or send it to the back of its page. The whole
   * page's set is rewritten in the new order, because annotation order is stacking order.
   */
  reorder(kind: 'shape' | 'image', id: string, to: 'front' | 'back'): void {
    this.assertEditable();
    const list = (kind === 'shape' ? this.snapshot.shapes : this.snapshot.images) as
      (PdfShape | PdfImage)[] | undefined;
    const item = list?.find((entry) => entry.id === id);
    if (!list || !item) {
      return;
    }
    const page = list.filter((entry) => entry.page === item.page);
    if (page.length < 2 || (to === 'front' ? page.at(-1) : page[0]) === item) {
      return;
    }
    this.rememberText(`${kind}-order`, false);
    const rest = list.filter((entry) => entry !== item);
    const next = to === 'front' ? [...rest, item] : [item, ...rest];
    const changes = (
      kind === 'shape' ? (this.changes.shapes ??= new Map()) : (this.changes.images ??= new Map())
    ) as Map<string, PdfShape | PdfImage>;
    for (const entry of next.filter((entry) => entry.page === item.page)) {
      changes.delete(entry.id);
      changes.set(entry.id, structuredClone(entry));
    }
    if (kind === 'shape') {
      this.snapshot.shapes = next as PdfShape[];
    } else {
      this.snapshot.images = next as PdfImage[];
    }
    this.changed();
  }

  /** Turn a highlight into an underline or strikethrough (or back), keeping its comment. */
  convertMark(id: string, kind: TextMarkKind, color: PdfColor): PdfMark | undefined {
    this.assertEditable();
    const mark = this.snapshot.marks?.find((item) => item.id === id);
    if (!mark || mark.kind === kind || !isTextMark(mark.kind)) {
      return undefined;
    }
    if (mark.foreign) {
      // Replacing another app's annotation would drop its author and replies.
      throw new Error('Highlights made in other apps cannot be converted.');
    }
    const next: PdfMark = {
      id: `${MARK_PREFIX}${crypto.randomUUID()}`,
      page: mark.page,
      kind,
      quads: structuredClone(mark.quads),
      rect: [...mark.rect] as Rect,
      color: [...color] as PdfColor,
      opacity: kind === 'highlight' ? 0.45 : 1,
      comment: mark.comment,
      modified: pdfDate(),
    };
    validateMark(next, this.snapshot.pages[mark.page - 1]!);
    this.rememberText(`mark:${id}`, false);
    this.snapshot.marks = this.snapshot.marks!.map((item) => (item.id === id ? next : item));
    this.changes.marks?.delete(id);
    (this.changes.deletedMarks ??= new Set()).add(id);
    (this.changes.marks ??= new Map()).set(next.id, structuredClone(next));
    this.changed();
    return next;
  }

  deleteMark(id: string): void {
    this.assertEditable();
    const mark = this.snapshot.marks?.find((item) => item.id === id);
    if (!mark) {
      return;
    }
    this.rememberText(`mark:${id}`, false);
    this.snapshot.marks = this.snapshot.marks!.filter((item) => item.id !== id);
    this.changes.marks?.delete(id);
    (this.changes.deletedMarks ??= new Set()).add(id);
    this.changed();
  }

  private assertEditable(): void {
    this.assertAvailable();
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before editing after an external change.');
    }
  }

  /** `separate` starts a new undo step instead of merging with recent typing (list actions). */
  setValue(name: string, value: string, separate = false): void {
    this.assertAvailable();
    value = normalizeSymbols(value);
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before editing after an external change.');
    }
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field || field.readOnly) {
      throw new Error('This text field is not editable.');
    }
    if (field.value === value) {
      return;
    }
    this.rememberText(name, !separate);
    field.value = value;
    this.changes.values.set(name, value);
    this.fitRuledField(name);
    this.changed();
  }

  /** Return one printable grapheme's font advance and one line of height, including PDF insets. */
  minimumTextBoxSize(name: string): [number, number] {
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field) {
      throw new Error('This text box no longer exists.');
    }
    let font = this.metrics.get(field.fontFamily);
    if (!font) {
      font = fontkit.create(
        this.font instanceof Uint8Array ? this.font : this.font[field.fontFamily],
      );
      this.metrics.set(field.fontFamily, font);
    }
    const character = textGraphemes(field.value).find((part) => !/\s/u.test(part)) ?? 'M';
    const width = spacedWidth(
      character,
      (part) =>
        (font
          .layout(part, { liga: false, clig: false, kern: false })
          .glyphs.reduce((sum, glyph) => sum + glyph.advanceWidth, 0) *
          field.fontSize) /
        font.unitsPerEm,
      field.letterSpacing,
    );
    return [Math.max(0.1, width) + 2, field.fontSize * (field.lineSpacing ?? 1.2) + 2];
  }

  /** Use the same glyph advances as the PDF writer, including offscreen/draft edits. */
  fitRuledField(name: string, minimumRows = 1): void {
    this.assertAvailable();
    if (this.conflicted) {
      return;
    }
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field?.ruled || !field.owned || field.readOnly || field.widgets.length !== 1) {
      return;
    }
    let font = this.metrics.get(field.fontFamily);
    if (!font) {
      font = fontkit.create(
        this.font instanceof Uint8Array ? this.font : this.font[field.fontFamily],
      );
      this.metrics.set(field.fontFamily, font);
    }
    const widget = field.widgets[0]!;
    const rows = Math.max(
      minimumRows,
      wrapText(field.value, widget.rect[2] - widget.rect[0] - 2, (text) =>
        spacedWidth(
          text,
          (part) =>
            (font
              .layout(part, { liga: false, clig: false, kern: false })
              .glyphs.reduce((sum, glyph) => sum + glyph.advanceWidth, 0) *
              field.fontSize) /
            font.unitsPerEm,
          field.letterSpacing,
        ),
      ).length,
    );
    const next = growRuledBlock(
      widget.rect,
      field.ruled,
      rows,
      field.fontSize,
      this.snapshot.pages[widget.page - 1]!,
    );
    if (
      widget.rect.every((n, i) => Math.abs(n - next.rect[i]!) < 0.001) &&
      next.layout?.spacing === field.ruled.spacing &&
      next.layout?.rows === field.ruled.rows
    ) {
      return;
    }
    this.rememberText(name);
    widget.rect = next.rect;
    field.ruled = next.layout;
    this.changes.boxes.set(name, {
      rect: [...next.rect],
      fontSize: field.fontSize,
      multiline: true,
      ...(next.layout ? { ruled: { ...next.layout } } : {}),
    });
    this.changes.values.set(name, field.value);
    this.changed();
  }

  add(
    page: number,
    rect: Rect,
    fontSize: number,
    multiline: boolean,
    rotation = 0,
    ruled?: RuledLayout,
  ): TextField {
    this.assertAvailable();
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before adding text after an external change.');
    }
    const bounds = this.snapshot.pages[page - 1];
    if (
      !Number.isInteger(page) ||
      !bounds ||
      ![...rect, fontSize, rotation].every(Number.isFinite) ||
      rect[2] <= rect[0] ||
      rect[3] <= rect[1] ||
      fontSize < 1 ||
      fontSize > 200 ||
      rotation % 90 !== 0 ||
      rect[0] < bounds[0] ||
      rect[1] < bounds[1] ||
      rect[2] > bounds[2] ||
      rect[3] > bounds[3] ||
      (ruled && (!multiline || rotation !== 0 || !validRuledLayout(ruled, rect)))
    ) {
      throw new Error('Invalid text box geometry. Keep the box inside its PDF page.');
    }
    const name = FIELD_PREFIX + crypto.randomUUID();
    const added: AddedField = {
      name,
      page,
      rect: [...rect],
      fontSize,
      multiline,
      rotation,
      ...(ruled ? { ruled: { ...ruled } } : {}),
    };
    const field: TextField = {
      name,
      value: '',
      fontSize,
      fontFamily: 'sans',
      color: [0.05, 0.05, 0.05],
      multiline,
      readOnly: false,
      owned: true,
      widgets: [{ page, rect: [...rect], rotation }],
      ...(ruled ? { ruled: { ...ruled } } : {}),
    };
    this.rememberText(name);
    this.changes.added.set(name, added);
    this.changes.values.set(name, '');
    this.snapshot.fields.push(field);
    this.changed();
    return field;
  }

  delete(name: string, explicit = false): void {
    this.assertAvailable();
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field?.owned || field.readOnly) {
      throw new Error('Only editable text boxes created here can be removed.');
    }
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before removing text after an external change.');
    }
    this.rememberText(name, false);
    if (this.changes.added.has(name)) {
      this.changes.added.delete(name);
    } else {
      this.changes.deleted.add(name);
    }
    this.changes.values.delete(name);
    this.changes.boxes.delete(name);
    this.changes.formats.delete(name);
    this.snapshot.fields = this.snapshot.fields.filter((field) => field.name !== name);
    if (explicit) {
      this.removedField(field);
    }
    this.changed();
  }

  updateBox(name: string, rect: Rect, options: Partial<Omit<BoxUpdate, 'rect'>> = {}): void {
    this.assertAvailable();
    if (this.status === 'conflict') {
      throw new Error('Reload the PDF before moving or resizing text.');
    }
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field?.owned || field.readOnly || field.widgets.length !== 1) {
      throw new Error('Only added text boxes can be moved or resized.');
    }
    const widget = field.widgets[0]!;
    const bounds = this.snapshot.pages[widget.page - 1]!;
    const fontSize = options.fontSize ?? field.fontSize;
    const multiline = options.multiline ?? field.multiline;
    if (
      ![...rect, fontSize].every(Number.isFinite) ||
      rect[2] <= rect[0] ||
      rect[3] <= rect[1] ||
      fontSize < 1 ||
      fontSize > 200 ||
      rect[0] < bounds[0] - 0.001 ||
      rect[1] < bounds[1] - 0.001 ||
      rect[2] > bounds[2] + 0.001 ||
      rect[3] > bounds[3] + 0.001
    ) {
      throw new Error('Keep the text box inside its PDF page.');
    }
    if (
      widget.rect.every((value, index) => Math.abs(value - rect[index]!) < 0.001) &&
      fontSize === field.fontSize &&
      multiline === field.multiline
    ) {
      return;
    }
    this.rememberText(name);
    if (
      Math.abs(widget.rect[2] - widget.rect[0] - (rect[2] - rect[0])) > 0.001 ||
      Math.abs(widget.rect[3] - widget.rect[1] - (rect[3] - rect[1])) > 0.001 ||
      !multiline
    ) {
      delete field.ruled;
    }
    widget.rect = [...rect];
    field.fontSize = fontSize;
    field.multiline = multiline;
    this.changes.boxes.set(name, {
      rect: [...rect],
      fontSize,
      multiline,
      ...(field.ruled ? { ruled: { ...field.ruled } } : {}),
    });
    this.changes.values.set(name, field.value);
    if (this.changes.formats.has(name)) {
      this.changes.formats.set(name, { ...this.changes.formats.get(name)!, fontSize });
    }
    this.changed();
  }

  adoptRuledBlock(name: string, rect: Rect, layout: RuledLayout): boolean {
    this.assertAvailable();
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (
      !field?.owned ||
      field.readOnly ||
      field.widgets.length !== 1 ||
      this.status === 'conflict'
    ) {
      return false;
    }
    const widget = field.widgets[0]!;
    const bounds = this.snapshot.pages[widget.page - 1]!;
    const firstHeight = rect[3] - rect[1] - (layout.rows - 1) * layout.spacing;
    if (
      widget.rotation !== 0 ||
      !validRuledLayout(layout, rect) ||
      field.fontSize * 1.2 + 2 > firstHeight + 0.001 ||
      rect[0] < bounds[0] ||
      rect[1] < bounds[1] ||
      rect[2] > bounds[2] ||
      rect[3] > bounds[3]
    ) {
      return false;
    }
    this.rememberText(name, false);
    widget.rect = [...rect];
    field.multiline = true;
    field.ruled = { ...layout };
    this.changes.boxes.set(name, {
      rect: [...rect],
      fontSize: field.fontSize,
      multiline: true,
      ruled: { ...layout },
    });
    this.changes.values.set(name, field.value);
    this.changed();
    return true;
  }

  /** Validate supported formatting and commit it to the shared text history without overriding ruled pitch. */
  formatField(name: string, format: Partial<TextFormat>): void {
    this.assertAvailable();
    const field = this.snapshot.fields.find((field) => field.name === name);
    if (!field || field.readOnly || this.conflicted) {
      throw new Error('This text cannot be formatted.');
    }
    if (!field.owned && (format.letterSpacing !== undefined || format.lineSpacing !== undefined)) {
      throw new Error('Spacing is supported only for added text boxes.');
    }
    if (
      field.ruled &&
      format.lineSpacing !== undefined &&
      format.lineSpacing !== field.lineSpacing
    ) {
      throw new Error('Answer lines use their printed line spacing. Resize the box to change it.');
    }
    const next = {
      alignment: field.alignment ?? 'left',
      fontFamily: field.fontFamily,
      fontSize: field.fontSize,
      color: [...field.color] as PdfColor,
      ...(field.letterSpacing !== undefined ? { letterSpacing: field.letterSpacing } : {}),
      ...(field.lineSpacing !== undefined ? { lineSpacing: field.lineSpacing } : {}),
      ...format,
    };
    if (field.autoSize && format.fontSize === undefined) {
      next.autoSize = true;
    } else {
      delete next.autoSize;
    }
    if (
      !field.owned &&
      format.fontSize === undefined &&
      (!this.changes.formats.has(name) || this.changes.formats.get(name)?.preserveWidgetSizes)
    ) {
      next.preserveWidgetSizes = true;
    } else {
      delete next.preserveWidgetSizes;
    }
    if (
      !['sans', 'serif', 'mono'].includes(next.fontFamily) ||
      !Number.isFinite(next.fontSize) ||
      next.fontSize < 1 ||
      next.fontSize > 200 ||
      !validColor(next.color) ||
      !validSpacing(next.letterSpacing, next.lineSpacing) ||
      !['left', 'center', 'right'].includes(next.alignment)
    ) {
      throw new Error('Invalid text formatting.');
    }
    if (
      next.fontFamily === field.fontFamily &&
      next.fontSize === field.fontSize &&
      next.color.every((v, i) => v === field.color[i]) &&
      next.autoSize === field.autoSize &&
      next.letterSpacing === field.letterSpacing &&
      next.lineSpacing === field.lineSpacing &&
      next.alignment === (field.alignment ?? 'left')
    ) {
      return;
    }
    this.rememberText(name, false);
    Object.assign(field, next);
    if (!next.autoSize) {
      delete field.autoSize;
    }
    for (const widget of field.widgets) {
      if (!next.preserveWidgetSizes) {
        delete widget.fontSize;
      }
      if (format.color) {
        delete widget.color;
      }
    }
    this.changes.formats.set(name, next);
    this.changes.values.set(name, field.value);
    this.fitRuledField(name);
    this.changed();
  }

  private textState(): TextState {
    const {
      values,
      added,
      boxes,
      deleted,
      formats,
      choices,
      marks,
      deletedMarks,
      shapes,
      deletedShapes,
      images,
      deletedImages,
    } = this.changes;
    return structuredClone({
      fields: this.snapshot.fields,
      choiceFields: this.snapshot.choices,
      choices,
      markList: this.snapshot.marks,
      marks,
      deletedMarks,
      shapeList: this.snapshot.shapes,
      shapes,
      deletedShapes,
      imageList: this.snapshot.images,
      images,
      deletedImages,
      values,
      added,
      boxes,
      deleted,
      formats,
    });
  }
  /** Text, ink and mixed selections share one bounded history. */
  private pushUndoEntry(entry: UndoEntry): void {
    this.undoHistory.push(entry);
    if (this.undoHistory.length > MAX_HISTORY_ENTRIES) {
      this.undoHistory.shift();
    }
  }
  private rememberText(key: string, merge = true): void {
    this.redoHistory = [];
    const last = this.undoHistory.at(-1);
    const time = Date.now();
    if (merge && last?.kind === 'text' && last.key === key && time - last.time < 1000) {
      last.time = time;
      return;
    }
    this.pushUndoEntry({ kind: 'text', state: this.textState(), key, time });
  }
  private restoreHistory(entry: UndoEntry): void {
    if (entry.kind === 'ink') {
      this.restoreInk(entry.strokes);
      return;
    }
    const { fields, choiceFields, markList, shapeList, imageList, ...changes } = structuredClone(
      entry.state,
    );
    this.snapshot.fields = fields;
    if (choiceFields) {
      this.snapshot.choices = choiceFields;
    }
    if (markList) {
      this.snapshot.marks = markList;
    }
    if (shapeList) {
      this.snapshot.shapes = shapeList;
    }
    if (imageList) {
      this.snapshot.images = imageList;
    }
    Object.assign(this.changes, changes);
    if (entry.kind === 'objects') {
      this.restoreInk(entry.strokes);
    } else {
      this.changed();
    }
  }
  private historyNow(entry: UndoEntry): UndoEntry {
    switch (entry.kind) {
      case 'objects':
        return {
          kind: 'objects',
          state: this.textState(),
          strokes: structuredClone(this.snapshot.strokes),
        };
      case 'ink':
        return { kind: 'ink', strokes: structuredClone(this.snapshot.strokes) };
      case 'text':
        return { kind: 'text', state: this.textState(), key: entry.key, time: 0 };
    }
  }
  private rememberInk(owner: object = this): void {
    if (this.inkOwner && this.inkOwner !== owner) {
      throw new Error('Finish the current drawing gesture first.');
    }
    if (!this.inkAction) {
      this.redoHistory = [];
      this.pushUndoEntry({ kind: 'ink', strokes: structuredClone(this.snapshot.strokes) });
    }
  }
  beginInkAction(owner: object = this): boolean {
    if (this.replacing || this.conflicted) {
      return false;
    }
    if (this.inkOwner && this.inkOwner !== owner) {
      return false;
    }
    if (!this.inkAction) {
      this.inkAction = [...this.snapshot.strokes];
      this.inkActionChanged = false;
      this.inkOwner = owner;
    }
    return true;
  }
  finishInkAction(cancel = false, owner: object = this): void {
    if (this.inkOwner !== owner) {
      return;
    }
    const before = this.inkAction;
    const changed = this.inkActionChanged;
    this.inkAction = undefined;
    this.inkActionChanged = false;
    this.inkOwner = undefined;
    if (!before || !changed || sameStrokes(before, this.snapshot.strokes)) {
      return;
    }
    if (cancel) {
      this.restoreInk(before);
    } else {
      this.redoHistory = [];
      this.pushUndoEntry({ kind: 'ink', strokes: structuredClone(before) });
      this.notify();
    }
  }
  private restoreInk(strokes: InkStroke[]): void {
    this.snapshot.strokes = structuredClone(strokes);
    this.changes.strokes = new Map(
      strokes.filter((stroke) => !stroke.readOnly).map((stroke) => [stroke.id, stroke]),
    );
    const ids = new Set(strokes.map((stroke) => stroke.id));
    this.changes.deletedStrokes = new Set([...this.seedStrokeIds].filter((id) => !ids.has(id)));
    this.changed();
  }
  moveStroke(id: string, delta: Point, owner: object = this): void {
    this.assertAvailable();
    if (this.conflicted) {
      throw new Error('Reload the PDF before moving marks.');
    }
    const index = this.snapshot.strokes.findIndex((stroke) => stroke.id === id);
    const stroke = this.snapshot.strokes[index];
    if (!stroke || stroke.readOnly || !delta.every(Number.isFinite)) {
      throw new Error('This mark cannot be moved.');
    }
    const b = this.snapshot.pages[stroke.page - 1]!;
    const dx = Math.max(b[0] - stroke.rect[0], Math.min(b[2] - stroke.rect[2], delta[0]));
    const dy = Math.max(b[1] - stroke.rect[1], Math.min(b[3] - stroke.rect[3], delta[1]));
    if (Math.abs(dx) + Math.abs(dy) < 0.001) {
      return;
    }
    this.rememberInk(owner);
    if (this.inkAction) {
      this.inkActionChanged = true;
    }
    const points = stroke.points.map(([x, y]) => [x + dx, y + dy] as Point);
    const next = { ...stroke, points, rect: strokeBounds(points, stroke.width, b) };
    this.snapshot.strokes[index] = next;
    this.changes.strokes.set(id, next);
    this.changed();
  }

  /** Commit geometry once; the UI keeps interrupted resize previews out of the document. */
  resizeStroke(id: string, points: Point[], owner: object = this): void {
    this.assertAvailable();
    if (this.conflicted) {
      throw new Error('Reload the PDF before resizing marks.');
    }
    const index = this.snapshot.strokes.findIndex((stroke) => stroke.id === id);
    const stroke = this.snapshot.strokes[index];
    if (!stroke || stroke.readOnly || stroke.hidden) {
      throw new Error('This mark cannot be resized.');
    }
    const bounds = this.snapshot.pages[stroke.page - 1]!;
    const next = {
      ...stroke,
      points: points.map<Point>((point) => [...point]),
      rect: strokeBounds(points, stroke.width, bounds),
    };
    validateStroke(next, bounds);
    if (JSON.stringify(stroke.points) === JSON.stringify(next.points)) {
      return;
    }
    this.rememberInk(owner);
    if (this.inkAction) {
      this.inkActionChanged = true;
    }
    this.snapshot.strokes[index] = next;
    this.changes.strokes.set(id, next);
    this.changed();
  }

  get canEditObjects(): boolean {
    return !this.conflicted && !this.replacing && !this.inkAction;
  }

  private objectItems(
    objects: PdfObject[],
    copying = false,
  ): { object: PdfObject; page: number; rect: Rect }[] {
    this.assertAvailable();
    if (this.conflicted || this.inkAction) {
      throw new Error('Finish the current gesture or reload the PDF before editing a group.');
    }
    const seen = new Set<string>();
    return objects
      .filter((object) => {
        const key = object.kind + ':' + object.id;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .map((object) => {
        if (object.kind === 'text') {
          const field = this.snapshot.fields.find((field) => field.name === object.id);
          if (!field?.owned || field.readOnly || field.widgets.length !== 1) {
            throw new Error('This text box cannot be edited as part of a group.');
          }
          return { object, page: field.widgets[0]!.page, rect: field.widgets[0]!.rect };
        }
        if (object.kind === 'shape') {
          const shape = this.snapshot.shapes?.find((item) => item.id === object.id);
          // Locked objects can be copied, not changed.
          if (!shape || (shape.locked && !copying)) {
            throw new Error('This shape cannot be edited as part of a group.');
          }
          return { object, page: shape.page, rect: shapeArea(shape) };
        }
        if (object.kind === 'image') {
          const image = this.snapshot.images?.find((item) => item.id === object.id);
          if (!image || (image.locked && !copying)) {
            throw new Error('This picture cannot be edited as part of a group.');
          }
          return { object, page: image.page, rect: [...image.box] as Rect };
        }
        if (object.kind !== 'ink') {
          throw new Error('Invalid object selection.');
        }
        const stroke = this.snapshot.strokes.find((stroke) => stroke.id === object.id);
        if (!stroke || stroke.readOnly || stroke.hidden) {
          throw new Error('This drawing cannot be edited as part of a group.');
        }
        return { object, page: stroke.page, rect: stroke.rect };
      });
  }
  copyObjects(objects: PdfObject[]): CopiedPdfObject[] {
    return this.objectItems(objects, true).map(({ object, page, rect }) => {
      if (object.kind === 'text') {
        const field = this.snapshot.fields.find((field) => field.name === object.id)!;
        return {
          kind: 'text',
          page,
          rect: [...rect],
          rotation: field.widgets[0]!.rotation,
          value: field.value,
          fontSize: field.fontSize,
          fontFamily: field.fontFamily,
          color: [...field.color],
          multiline: field.multiline,
          alignment: field.alignment,
          ...(field.letterSpacing !== undefined ? { letterSpacing: field.letterSpacing } : {}),
          ...(field.lineSpacing !== undefined ? { lineSpacing: field.lineSpacing } : {}),
          ...(field.ruled ? { ruled: { ...field.ruled } } : {}),
        };
      }
      if (object.kind === 'shape') {
        const shape = this.snapshot.shapes!.find((item) => item.id === object.id)!;
        const copy = structuredClone(shape);
        delete copy.locked;
        return { kind: 'shape', page, rect: [...rect] as Rect, shape: copy };
      }
      if (object.kind === 'image') {
        const image = this.snapshot.images!.find((item) => item.id === object.id)!;
        const copy = structuredClone(image);
        delete copy.locked;
        return { kind: 'image', page, rect: [...rect] as Rect, image: copy };
      }
      const stroke = this.snapshot.strokes.find((stroke) => stroke.id === object.id)!;
      return {
        kind: 'ink',
        page,
        rect: [...rect],
        points: stroke.points.map((point) => [...point]),
        strokeKind: stroke.kind,
        width: stroke.width,
        color: [...stroke.color],
        opacity: stroke.opacity,
      };
    });
  }
  /** Add independent IDs and one undo entry for a copied selection. */
  pasteObjects(copied: CopiedPdfObject[], offset: Point = [12, -12]): PdfObject[] {
    this.assertAvailable();
    if (this.conflicted || this.inkAction) {
      throw new Error('Finish the current gesture or reload the PDF before pasting objects.');
    }
    if (!copied.length || copied.length > 500 || !offset.every(Number.isFinite)) {
      return [];
    }
    let left = -Infinity;
    let right = Infinity;
    let bottom = -Infinity;
    let top = Infinity;
    for (const item of copied) {
      const bounds = this.snapshot.pages[item.page - 1];
      if (
        !bounds ||
        !Number.isInteger(item.page) ||
        item.rect.length !== 4 ||
        item.rect.some((n) => !Number.isFinite(n)) ||
        item.rect[0] < bounds[0] ||
        item.rect[1] < bounds[1] ||
        item.rect[2] > bounds[2] ||
        item.rect[3] > bounds[3] ||
        // Horizontal and vertical lines cover no area in one direction.
        (item.kind === 'shape'
          ? item.rect[2] < item.rect[0] ||
            item.rect[3] < item.rect[1] ||
            (item.rect[2] === item.rect[0] && item.rect[3] === item.rect[1])
          : item.rect[2] <= item.rect[0] || item.rect[3] <= item.rect[1])
      ) {
        throw new Error('Copied object does not fit on this PDF page.');
      }
      if (item.kind === 'text') {
        if (
          !Number.isFinite(item.fontSize) ||
          item.fontSize < 1 ||
          item.fontSize > 200 ||
          item.rotation % 90 !== 0 ||
          (item.alignment !== undefined && !['left', 'center', 'right'].includes(item.alignment)) ||
          !validColor(item.color) ||
          !validSpacing(item.letterSpacing, item.lineSpacing) ||
          !['sans', 'serif', 'mono'].includes(item.fontFamily) ||
          (item.ruled && !validRuledLayout(item.ruled, item.rect))
        ) {
          throw new Error('Invalid copied text box.');
        }
      } else if (item.kind === 'ink') {
        validateStroke(
          {
            id: INK_PREFIX + 'copy',
            page: item.page,
            kind: item.strokeKind,
            points: item.points,
            width: item.width,
            color: item.color,
            opacity: item.opacity,
            rect: item.rect,
            readOnly: false,
          },
          bounds,
        );
      } else if (item.kind === 'shape') {
        validateShape({ ...item.shape, id: SHAPE_PREFIX + 'copy', page: item.page }, bounds);
      } else if (item.kind === 'image') {
        validateImage({ ...item.image, id: IMAGE_PREFIX + 'copy', page: item.page }, bounds);
      } else {
        throw new Error('Invalid copied PDF object.');
      }
      left = Math.max(left, bounds[0] - item.rect[0]);
      right = Math.min(right, bounds[2] - item.rect[2]);
      bottom = Math.max(bottom, bounds[1] - item.rect[1]);
      top = Math.min(top, bounds[3] - item.rect[3]);
    }
    const dx = Math.max(left, Math.min(right, offset[0]));
    const dy = Math.max(bottom, Math.min(top, offset[1]));
    this.rememberObjects();
    const created: PdfObject[] = [];
    for (const item of copied) {
      if (item.kind === 'text') {
        const name = FIELD_PREFIX + crypto.randomUUID();
        const rect: Rect = [
          item.rect[0] + dx,
          item.rect[1] + dy,
          item.rect[2] + dx,
          item.rect[3] + dy,
        ];
        const added: AddedField = {
          name,
          page: item.page,
          rect,
          fontSize: item.fontSize,
          multiline: item.multiline,
          rotation: item.rotation,
          ...(item.ruled ? { ruled: { ...item.ruled } } : {}),
        };
        this.snapshot.fields.push({
          name,
          value: item.value,
          fontSize: item.fontSize,
          fontFamily: item.fontFamily,
          color: [...item.color],
          alignment: item.alignment,
          multiline: item.multiline,
          readOnly: false,
          owned: true,
          ...(item.letterSpacing !== undefined ? { letterSpacing: item.letterSpacing } : {}),
          ...(item.lineSpacing !== undefined ? { lineSpacing: item.lineSpacing } : {}),
          widgets: [{ page: item.page, rect: [...rect], rotation: item.rotation }],
          ...(item.ruled ? { ruled: { ...item.ruled } } : {}),
        });
        this.changes.added.set(name, added);
        this.changes.values.set(name, item.value);
        this.changes.formats.set(name, {
          fontFamily: item.fontFamily,
          fontSize: item.fontSize,
          color: [...item.color],
          alignment: item.alignment,
          ...(item.letterSpacing !== undefined ? { letterSpacing: item.letterSpacing } : {}),
          ...(item.lineSpacing !== undefined ? { lineSpacing: item.lineSpacing } : {}),
        });
        created.push({ kind: 'text', id: name });
      } else if (item.kind === 'shape') {
        const shape: PdfShape = {
          ...shiftShape(item.shape, dx, dy),
          id: SHAPE_PREFIX + crypto.randomUUID(),
          page: item.page,
          modified: pdfDate(),
        };
        (this.snapshot.shapes ??= []).push(shape);
        (this.changes.shapes ??= new Map()).set(shape.id, structuredClone(shape));
        created.push({ kind: 'shape', id: shape.id });
      } else if (item.kind === 'image') {
        const box = item.image.box;
        const image: PdfImage = {
          ...structuredClone(item.image),
          id: IMAGE_PREFIX + crypto.randomUUID(),
          page: item.page,
          box: [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy],
          modified: pdfDate(),
        };
        (this.snapshot.images ??= []).push(image);
        (this.changes.images ??= new Map()).set(image.id, structuredClone(image));
        created.push({ kind: 'image', id: image.id });
      } else {
        const id = INK_PREFIX + crypto.randomUUID();
        const bounds = this.snapshot.pages[item.page - 1]!;
        const points = item.points.map<Point>(([x, y]) => [x + dx, y + dy]);
        const stroke: InkStroke = {
          id,
          page: item.page,
          kind: item.strokeKind,
          points,
          width: item.width,
          color: [...item.color],
          opacity: item.opacity,
          rect: strokeBounds(points, item.width, bounds),
          readOnly: false,
        };
        this.snapshot.strokes.push(stroke);
        this.changes.strokes.set(id, stroke);
        created.push({ kind: 'ink', id });
      }
    }
    this.changed();
    return created;
  }
  /** One shared translation keeps spacing intact, even when a group reaches an edge. */
  objectDelta(objects: PdfObject[], delta: Point): Point {
    if (!delta.every(Number.isFinite)) {
      throw new Error('Invalid group movement.');
    }
    let left = -Infinity;
    let right = Infinity;
    let bottom = -Infinity;
    let top = Infinity;
    for (const item of this.objectItems(objects)) {
      const bounds = this.snapshot.pages[item.page - 1]!;
      left = Math.max(left, bounds[0] - item.rect[0]);
      right = Math.min(right, bounds[2] - item.rect[2]);
      bottom = Math.max(bottom, bounds[1] - item.rect[1]);
      top = Math.min(top, bounds[3] - item.rect[3]);
    }
    return [Math.max(left, Math.min(right, delta[0])), Math.max(bottom, Math.min(top, delta[1]))];
  }
  private rememberObjects(): void {
    this.redoHistory = [];
    this.pushUndoEntry({
      kind: 'objects',
      state: this.textState(),
      strokes: structuredClone(this.snapshot.strokes),
    });
  }
  moveObjects(objects: PdfObject[], delta: Point): void {
    const items = this.objectItems(objects);
    const [dx, dy] = this.objectDelta(objects, delta);
    if (!items.length || Math.abs(dx) + Math.abs(dy) < 0.001) {
      return;
    }
    this.rememberObjects();
    for (const item of items) {
      this.shiftObject(item, dx, dy);
    }
    this.changed();
  }

  /** Bounds of editable objects, for aligning and distributing a group. */
  objectRects(objects: PdfObject[]): { object: PdfObject; page: number; rect: Rect }[] {
    return this.objectItems(objects);
  }

  /** Move each object by its own offset (align, distribute) as one undo step. */
  moveEach(moves: { object: PdfObject; delta: Point }[]): void {
    const items = this.objectItems(moves.map((move) => move.object));
    const shifts = items.map((item, index) => {
      const [dx, dy] = this.objectDelta([item.object], moves[index]!.delta);
      return { item, dx, dy };
    });
    if (shifts.every(({ dx, dy }) => Math.abs(dx) + Math.abs(dy) < 0.001)) {
      return;
    }
    this.rememberObjects();
    for (const { item, dx, dy } of shifts) {
      this.shiftObject(item, dx, dy);
    }
    this.changed();
  }

  private shiftObject(
    { object, rect, page }: { object: PdfObject; page: number; rect: Rect },
    dx: number,
    dy: number,
  ): void {
    {
      if (object.kind === 'text') {
        const field = this.snapshot.fields.find((field) => field.name === object.id)!;
        const next: Rect = [rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy];
        field.widgets[0]!.rect = next;
        this.changes.boxes.set(object.id, {
          rect: next,
          fontSize: field.fontSize,
          multiline: field.multiline,
          ...(field.ruled ? { ruled: { ...field.ruled } } : {}),
        });
        this.changes.values.set(object.id, field.value);
      } else if (object.kind === 'shape') {
        const index = this.snapshot.shapes!.findIndex((item) => item.id === object.id);
        const next = { ...shiftShape(this.snapshot.shapes![index]!, dx, dy), modified: pdfDate() };
        this.snapshot.shapes![index] = next;
        (this.changes.shapes ??= new Map()).set(object.id, structuredClone(next));
      } else if (object.kind === 'image') {
        const index = this.snapshot.images!.findIndex((item) => item.id === object.id);
        const image = this.snapshot.images![index]!;
        const next: PdfImage = {
          ...structuredClone(image),
          box: [rect[0] + dx, rect[1] + dy, rect[2] + dx, rect[3] + dy],
          modified: pdfDate(),
        };
        this.snapshot.images![index] = next;
        (this.changes.images ??= new Map()).set(object.id, structuredClone(next));
      } else {
        const index = this.snapshot.strokes.findIndex((stroke) => stroke.id === object.id);
        const stroke = this.snapshot.strokes[index]!;
        const points = stroke.points.map<Point>(([x, y]) => [x + dx, y + dy]);
        const next = {
          ...stroke,
          points,
          rect: strokeBounds(points, stroke.width, this.snapshot.pages[page - 1]!),
        };
        this.snapshot.strokes[index] = next;
        this.changes.strokes.set(object.id, next);
      }
    }
  }
  deleteObjects(objects: PdfObject[]): void {
    const items = this.objectItems(objects);
    if (!items.length) {
      return;
    }
    this.rememberObjects();
    for (const { object } of items) {
      if (object.kind === 'text') {
        const field = this.snapshot.fields.find((field) => field.name === object.id)!;
        if (!this.changes.added.delete(object.id)) {
          this.changes.deleted.add(object.id);
        }
        this.changes.values.delete(object.id);
        this.changes.boxes.delete(object.id);
        this.changes.formats.delete(object.id);
        this.snapshot.fields = this.snapshot.fields.filter((field) => field.name !== object.id);
        this.removedField(field);
      } else if (object.kind === 'shape') {
        this.snapshot.shapes = (this.snapshot.shapes ?? []).filter((item) => item.id !== object.id);
        this.changes.shapes?.delete(object.id);
        (this.changes.deletedShapes ??= new Set()).add(object.id);
      } else if (object.kind === 'image') {
        this.snapshot.images = (this.snapshot.images ?? []).filter((item) => item.id !== object.id);
        this.changes.images?.delete(object.id);
        (this.changes.deletedImages ??= new Set()).add(object.id);
      } else {
        this.changes.strokes.delete(object.id);
        if (this.seedStrokeIds.has(object.id)) {
          this.changes.deletedStrokes.add(object.id);
        }
        this.snapshot.strokes = this.snapshot.strokes.filter((stroke) => stroke.id !== object.id);
      }
    }
    this.changed();
  }

  addStroke(
    page: number,
    kind: InkKind,
    points: Point[],
    width = kind === 'marker' ? 14 : 2,
    color?: PdfColor,
    owner: object = this,
  ): InkStroke {
    this.assertAvailable();
    if (this.conflicted) {
      throw new Error('Reload the PDF before drawing after an external change.');
    }
    const bounds = this.snapshot.pages[page - 1];
    if (!bounds || !Number.isInteger(page)) {
      throw new Error('The drawing page does not exist.');
    }
    const stroke: InkStroke = {
      id: INK_PREFIX + crypto.randomUUID(),
      page,
      kind,
      points: points.map((point) => [...point]),
      width,
      color: color ? [...color] : kind === 'marker' ? [1, 0.84, 0] : [0.085, 0.085, 0.085],
      opacity: kind === 'marker' ? 0.4 : 1,
      rect: strokeBounds(points, width, bounds),
      readOnly: false,
    };
    validateStroke(stroke, bounds);
    this.rememberInk(owner);
    if (this.inkAction) {
      this.inkActionChanged = true;
    }
    this.changes.strokes.set(stroke.id, stroke);
    this.snapshot.strokes.push(stroke);
    this.changed();
    return stroke;
  }

  deleteStroke(id: string, owner: object = this): void {
    this.assertAvailable();
    if (this.conflicted) {
      throw new Error('Reload the PDF before removing a drawing.');
    }
    const stroke = this.snapshot.strokes.find((stroke) => stroke.id === id);
    if (!stroke || stroke.readOnly) {
      throw new Error('This drawing cannot be removed.');
    }
    this.rememberInk(owner);
    if (this.inkAction) {
      this.inkActionChanged = true;
    }
    this.changes.strokes.delete(id);
    if (this.seedStrokeIds.has(id)) {
      this.changes.deletedStrokes.add(id);
    }
    this.snapshot.strokes = this.snapshot.strokes.filter((stroke) => stroke.id !== id);
    this.changed();
  }

  get canUndoStroke(): boolean {
    return !this.inkAction && this.undoHistory.length > 0;
  }
  undoStroke(): void {
    this.assertAvailable();
    if (this.conflicted) {
      throw new Error('Reload the PDF before undoing a mark.');
    }
    if (this.inkAction) {
      return;
    }
    const before = this.undoHistory.pop();
    if (before) {
      this.redoHistory.push(this.historyNow(before));
      this.restoreHistory(before);
    }
  }

  get canRedoStroke(): boolean {
    return !this.inkAction && this.redoHistory.length > 0;
  }
  redoStroke(): void {
    this.assertAvailable();
    if (this.conflicted || this.inkAction) {
      return;
    }
    const after = this.redoHistory.pop();
    if (after) {
      this.undoHistory.push(this.historyNow(after));
      this.restoreHistory(after);
    }
  }

  private cloneChanges(): TextChanges {
    const changes = structuredClone(this.changes);
    // Writers keep annotations in the order given here: hand them stacking order, not
    // the order of edits, so saving an edit never brings an object to the front.
    const stacked = <T extends { id: string }>(map: Map<string, T> | undefined, list?: T[]) => {
      if (!map || map.size < 2) {
        return map;
      }
      const index = new Map((list ?? []).map((item, position) => [item.id, position]));
      const rank = (id: string) => index.get(id) ?? Number.MAX_SAFE_INTEGER;
      return new Map([...map].sort(([a], [b]) => rank(a) - rank(b)));
    };
    changes.shapes = stacked(changes.shapes, this.snapshot.shapes);
    changes.images = stacked(changes.images, this.snapshot.images);
    return changes;
  }
  /** Verified pending PDF in hidden storage; does not reload the displayed PDF. */
  checkpoint(): Promise<void> {
    return this.performCheckpoint(false);
  }

  private performCheckpoint(deferOnGesture: boolean, singlePass = false): Promise<void> {
    const epoch = this.editEpoch;
    const result = this.draftQueue
      .catch(() => {})
      .then(async () => {
        if (
          !this.store.draft ||
          epoch !== this.editEpoch ||
          !this.dirty ||
          this.conflicted ||
          this.replacing ||
          (deferOnGesture && this.activeGestures > 0)
        ) {
          return;
        }
        let revision: number;
        let baseline: Uint8Array;
        let written: WrittenTextPdf;
        do {
          revision = this.revision;
          baseline = this.baseline;
          written =
            this.candidate?.revision === revision
              ? this.candidate.result
              : await writeTextPdfResult(this.seed, this.cloneChanges(), this.font);
          if (epoch !== this.editEpoch || !this.dirty || this.conflicted || this.replacing) {
            return;
          }
        } while (
          !deferOnGesture &&
          !singlePass &&
          (revision !== this.revision || baseline !== this.baseline)
        );
        if (baseline === this.baseline && revision >= (this.candidate?.revision ?? -1)) {
          this.candidate = { revision, result: written };
        }
        if (
          baseline !== this.baseline ||
          revision <= this.savedRevision ||
          (deferOnGesture && (revision <= this.draftRevision || this.activeGestures > 0))
        ) {
          return;
        }
        const baselineHash = await hash(baseline);
        if (
          epoch !== this.editEpoch ||
          !this.dirty ||
          this.conflicted ||
          this.replacing ||
          baseline !== this.baseline ||
          revision <= this.savedRevision ||
          (deferOnGesture && (revision <= this.draftRevision || this.activeGestures > 0))
        ) {
          return;
        }
        await this.store.draft.write({ baselineHash, bytes: written.bytes });
        this.lastDraft = { baseline, bytes: written.bytes };
        if (epoch === this.editEpoch && baseline === this.baseline) {
          this.draftRevision = Math.max(this.draftRevision, revision);
          this.lastCheckpointAt = Date.now();
        }
        this.notify();
      });
    this.draftQueue = result;
    return result;
  }

  private staleDraftBytes(baseline = this.baseline): Uint8Array | undefined {
    return this.lastDraft &&
      this.lastDraft.baseline !== baseline &&
      !equalBytes(this.lastDraft.bytes, baseline)
      ? this.lastDraft.bytes
      : undefined;
  }

  private rebaselineDraftBytes(
    baseline: Uint8Array,
    bytes: Uint8Array,
    epoch?: number,
    deferOnGesture = false,
  ): Promise<void> {
    const result = this.draftQueue
      .catch(() => {})
      .then(async () => {
        if (
          !this.store.draft ||
          (epoch !== undefined && epoch !== this.editEpoch) ||
          baseline !== this.baseline ||
          this.lastDraft?.bytes !== bytes ||
          (deferOnGesture && this.activeGestures > 0)
        ) {
          return;
        }
        const baselineHash = await hash(baseline);
        if (
          !this.store.draft ||
          (epoch !== undefined && epoch !== this.editEpoch) ||
          baseline !== this.baseline ||
          this.lastDraft?.bytes !== bytes ||
          (deferOnGesture && this.activeGestures > 0)
        ) {
          return;
        }
        await this.store.draft.write({ baselineHash, bytes });
        this.lastDraft = { baseline, bytes };
      });
    this.draftQueue = result;
    return result;
  }

  private clearAutosaveTimer(): void {
    if (this.autosaveTimer !== undefined) {
      window.clearTimeout(this.autosaveTimer);
      this.autosaveTimer = undefined;
    }
  }

  /** Defer automatic checkpoints and PDF writes while pointer or IME gestures are active. */
  beginGesture(): () => void {
    this.activeGestures++;
    this.clearAutosaveTimer();
    const releaseInteraction = this.interactions.begin();
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      this.activeGestures = Math.max(0, this.activeGestures - 1);
      releaseInteraction();
      if (this.activeGestures === 0 && !this.writing && !this.conflicted && !this.replacing) {
        const staleDraft = this.staleDraftBytes();
        if (staleDraft) {
          void this.rebaselineDraftBytes(this.baseline, staleDraft, this.editEpoch, true).catch(
            () => {},
          );
        }
      }
      if (
        this.activeGestures === 0 &&
        this.autosavePending &&
        this.dirty &&
        (!this.writing || this.waitingForInteraction) &&
        !this.conflicted &&
        !this.replacing
      ) {
        this.scheduleAutosave(this.autosaveDelayMs, this.autosaveCheckpointMs);
      }
    };
  }

  /** Tie shared autosave timer cleanup to mounted editor surfaces. */
  attachAutosave(onError: (error: unknown) => void = () => {}): () => void {
    this.autosaveViews.push(onError);
    let detached = false;
    return () => {
      if (detached) {
        return;
      }
      detached = true;
      const index = this.autosaveViews.indexOf(onError);
      if (index >= 0) {
        this.autosaveViews.splice(index, 1);
      }
      if (!this.autosaveViews.length) {
        this.cancelAutosave();
      }
    };
  }

  cancelAutosave(): void {
    this.clearAutosaveTimer();
    this.autosavePending = false;
  }

  /** Coalesce automatic saves across views and wait for an editing pause. */
  scheduleAutosave(delayMs = AUTOSAVE_IDLE_MS, checkpointMs = AUTOSAVE_CHECKPOINT_MS): void {
    this.autosaveDelayMs = delayMs;
    this.autosaveCheckpointMs = checkpointMs;
    this.clearAutosaveTimer();
    if (!this.dirty || this.conflicted || this.replacing) {
      this.autosavePending = false;
      return;
    }
    this.autosavePending = true;
    const now = Date.now();
    this.firstPendingAt ??= now;
    if (this.activeGestures > 0) {
      return;
    }
    if (
      !this.writing &&
      !this.autoCheckpointing &&
      this.store.draft &&
      this.draftRevision < this.revision &&
      now - (this.lastCheckpointAt ?? this.firstPendingAt) >= checkpointMs
    ) {
      this.autoCheckpointing = true;
      void this.performCheckpoint(true)
        .finally(() => {
          this.autoCheckpointing = false;
        })
        .catch(() => {});
    }
    if (this.writing && !this.waitingForInteraction) {
      return;
    }
    this.autosaveTimer = window.setTimeout(() => {
      this.autosaveTimer = undefined;
      if (!this.dirty || this.conflicted || this.replacing || this.activeGestures > 0) {
        return;
      }
      if (this.waitingForInteraction) {
        this.autosavePending = false;
        this.interactions.flush();
        return;
      }
      if (this.writing) {
        return;
      }
      this.autosavePending = false;
      void this.queueAutosave().catch((error) => {
        try {
          this.autosaveViews.at(-1)?.(error);
        } catch {
          /* View error handlers must not produce unhandled rejections. */
        }
      });
    }, delayMs);
  }

  private queueAutosave(): Promise<void> {
    const epoch = this.editEpoch;
    const result = this.queue.catch(() => {}).then(() => this.performSave(undefined, epoch, true));
    this.queue = result;
    return result;
  }

  save(): Promise<void> {
    // Explicit Save/Done/close must also release an automatic save already
    // waiting in the queue, otherwise the explicit request would deadlock.
    this.cancelAutosave();
    this.interactions.flush();
    const epoch = this.editEpoch;
    const result = this.queue.catch(() => {}).then(() => this.performSave(undefined, epoch));
    this.queue = result;
    return result;
  }

  beginInteraction(): () => void {
    return this.interactions.begin();
  }

  private async waitForInteraction(generation: number): Promise<void> {
    if (this.interactions.isIdle(generation)) {
      return;
    }
    this.waitingForInteraction = true;
    if (this.status !== 'conflict') {
      this.status = 'unsaved';
      this.notify();
    }
    await this.interactions.whenIdle(generation);
    this.waitingForInteraction = false;
    if (this.writing && this.status !== 'conflict') {
      this.status = 'saving';
      this.notify();
    }
  }

  saveWhenIdle(): Promise<void> {
    const generation = this.interactions.generation;
    const epoch = this.editEpoch;
    const result = this.queue.catch(() => {}).then(() => this.performSave(generation, epoch));
    this.queue = result;
    return result;
  }

  /** Caller confirms discarding pending edits. The current PDF is backed up first. */
  restore(bytes: Uint8Array): Promise<void> {
    bytes = bytes.slice();
    const restore = async (): Promise<void> => {
      const { snapshot, displayBytes } = await openTextPdf(bytes);
      if (!equalBytes(await this.store.read(), this.baseline)) {
        return this.conflict();
      }
      this.writing = true;
      this.status = 'saving';
      this.notify();
      try {
        const recovery = await this.store.backup(this.baseline, 'restore');
        if (!equalBytes(await this.store.read(), this.baseline)) {
          return this.conflict();
        }
        await this.store.write(bytes);
        if (!equalBytes(await this.store.read(), bytes)) {
          return this.conflict();
        }
        await this.draftQueue.catch(() => {});
        this.reset(bytes, snapshot, displayBytes);
        this.backupPath = recovery;
        await this.store.draft?.clear();
        this.status = 'saved';
        this.error = '';
        this.notify();
      } catch (error) {
        if (!this.conflicted) {
          this.status = 'error';
        }
        this.error = error instanceof Error ? error.message : String(error);
        this.notify();
        throw error;
      } finally {
        this.writing = false;
      }
    };
    return this.replaceDocument(restore);
  }

  /** Reload/restore own the save queue and reject edits until their snapshot is installed. */
  private replaceDocument(operation: () => Promise<void>): Promise<void> {
    this.cancelAutosave();
    this.firstPendingAt = undefined;
    this.lastCheckpointAt = undefined;
    this.editEpoch++;
    this.candidate = undefined;
    this.draftRevision = -1;
    this.lastDraft = undefined;
    this.replacements++;
    this.interactions.flush();
    this.notify();
    const result = this.queue
      .catch(() => {})
      .then(operation)
      .catch((error) => {
        if (!this.conflicted) {
          this.status = 'error';
        }
        this.error = error instanceof Error ? error.message : String(error);
        throw error;
      })
      .finally(() => {
        this.replacements--;
        this.notify();
      });
    this.queue = result;
    return result;
  }

  private reset(bytes: Uint8Array, snapshot: TextSnapshot, displayBytes?: Uint8Array): void {
    this.cancelAutosave();
    this.firstPendingAt = undefined;
    this.lastCheckpointAt = undefined;
    const seed = bytes.slice();
    this.seed = seed;
    this.displayBytes = displayBytes;
    this.baseline = seed;
    this.snapshot = snapshot;
    this.renderEpoch++;
    this.candidate = undefined;
    this.draftRevision = -1;
    this.lastDraft = undefined;
    this.changes = emptyChanges();
    this.undoHistory = [];
    this.redoHistory = [];
    this.inkAction = undefined;
    this.inkActionChanged = false;
    this.inkOwner = undefined;
    this.seedStrokeIds = new Set(snapshot.strokes.map((stroke) => stroke.id));
    this.persistedFieldNames = new Set(snapshot.fields.map((field) => field.name));
    this.revision = 0;
    this.savedRevision = 0;
  }

  private async performSave(generation?: number, epoch?: number, automatic = false): Promise<void> {
    // A queued autosave may follow an explicit commit. A clean document must
    // not wait for focus or change its already-saved status.
    if (epoch !== undefined && epoch !== this.editEpoch) {
      return;
    }
    if (!this.dirty && this.status !== 'conflict') {
      return;
    }
    if (automatic && (this.activeGestures > 0 || this.replacing)) {
      this.scheduleAutosave(this.autosaveDelayMs, this.autosaveCheckpointMs);
      return;
    }
    if (generation !== undefined) {
      await this.waitForInteraction(generation);
    }
    if (epoch !== undefined && epoch !== this.editEpoch) {
      return;
    }
    if (this.status === 'conflict') {
      throw new Error(
        this.error || 'The PDF changed outside this editing session. Reload before saving.',
      );
    }
    if (!this.dirty) {
      return;
    }
    if (!automatic) {
      this.cancelAutosave();
    }
    this.status = 'saving';
    this.error = '';
    this.notify();
    this.writing = true;
    let deferred = false;
    let failed = false;
    try {
      let revision: number;
      let written: WrittenTextPdf;
      do {
        if (generation !== undefined) {
          await this.waitForInteraction(generation);
        }
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (automatic && this.activeGestures > 0) {
          deferred = true;
          return;
        }
        revision = this.revision;
        const changes = this.cloneChanges();
        if (!equalBytes(await this.store.read(), this.baseline)) {
          return this.conflict();
        }
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (!automatic) {
          const deferredStale = this.staleDraftBytes(this.baseline);
          if (deferredStale) {
            await this.rebaselineDraftBytes(this.baseline, deferredStale, epoch, false);
          }
        }
        if (automatic && (this.activeGestures > 0 || revision !== this.revision)) {
          deferred = true;
          return;
        }
        written =
          this.candidate?.revision === revision
            ? this.candidate.result
            : await writeTextPdfResult(this.seed, changes, this.font);
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (revision >= (this.candidate?.revision ?? -1)) {
          this.candidate = { revision, result: written };
        }
        if (automatic && (this.activeGestures > 0 || revision !== this.revision)) {
          deferred = true;
          return;
        }
        // An explicit Save can happen before the UI's checkpoint timer. Keep a
        // complete verified candidate before touching the source, including on
        // adapters that can fail after a partial write.
        if (this.store.draft) {
          const baseline = this.baseline;
          const candidate = written.bytes;
          const journal = this.draftQueue
            .catch(() => {})
            .then(async () => {
              if (
                (epoch !== undefined && epoch !== this.editEpoch) ||
                baseline !== this.baseline ||
                this.draftRevision >= revision ||
                (automatic && (this.activeGestures > 0 || revision !== this.revision))
              ) {
                return;
              }
              const baselineHash = await hash(baseline);
              if (
                (epoch !== undefined && epoch !== this.editEpoch) ||
                baseline !== this.baseline ||
                this.draftRevision >= revision ||
                (automatic && (this.activeGestures > 0 || revision !== this.revision))
              ) {
                return;
              }
              await this.store.draft!.write({ baselineHash, bytes: candidate });
              this.lastDraft = { baseline, bytes: candidate };
              if (baseline === this.baseline && (epoch === undefined || epoch === this.editEpoch)) {
                this.draftRevision = Math.max(this.draftRevision, revision);
                this.lastCheckpointAt = Date.now();
              }
            });
          this.draftQueue = journal;
          await journal;
        }
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (automatic && (this.activeGestures > 0 || revision !== this.revision)) {
          deferred = true;
          return;
        }
        this.backupPath = await this.store.backup(this.baseline);
        // A new tap/focus can arrive during PDF serialization or backup I/O.
        // Wait again at the write boundary and regenerate if the answer changed.
        if (generation !== undefined) {
          await this.waitForInteraction(generation);
        }
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (automatic && (this.activeGestures > 0 || revision !== this.revision)) {
          deferred = true;
          return;
        }
        // Recheck after serialization/backup/waiting. The synchronous idle check
        // also catches a new interaction during this final asynchronous read.
        if (!equalBytes(await this.store.read(), this.baseline)) {
          return this.conflict();
        }
        if (epoch !== undefined && epoch !== this.editEpoch) {
          return;
        }
        if (automatic && (this.activeGestures > 0 || revision !== this.revision)) {
          deferred = true;
          return;
        }
      } while (
        revision !== this.revision ||
        (generation !== undefined && !this.interactions.isIdle(generation))
      );
      const output = written.bytes;
      await this.store.write(output);
      if (!equalBytes(await this.store.read(), output)) {
        return this.conflict();
      }
      this.baseline = output;
      this.candidate = undefined;
      this.draftRevision = -1;
      for (const name of written.persistedFieldNames) {
        this.persistedFieldNames.add(name);
      }
      if (this.snapshot.strokes.length) {
        for (const stroke of this.snapshot.strokes) {
          stroke.annotationId = written.strokeAnnotationIds.get(stroke.id);
        }
      }
      this.savedRevision = revision;
      await this.draftQueue.catch(() => {});
      const staleDraft = this.staleDraftBytes(output);
      if (!this.dirty) {
        this.autosavePending = false;
        this.firstPendingAt = undefined;
        this.lastCheckpointAt = undefined;
        if (this.store.draft) {
          const clear = this.draftQueue
            .catch(() => {})
            .then(async () => {
              if (
                this.dirty ||
                (epoch !== undefined && epoch !== this.editEpoch) ||
                this.baseline !== output
              ) {
                return;
              }
              await this.store.draft!.clear();
              this.lastDraft = undefined;
            });
          this.draftQueue = clear;
          await clear;
        }
      } else if (automatic) {
        this.status = 'unsaved';
        this.notify();
        if (staleDraft) {
          await this.rebaselineDraftBytes(output, staleDraft, epoch, true);
        }
        deferred = true;
        return;
      } else {
        if (staleDraft) {
          await this.rebaselineDraftBytes(output, staleDraft, epoch, false);
        }
        await this.performCheckpoint(false, true);
      }
      this.status = this.dirty ? 'unsaved' : 'saved';
      this.notify();
    } catch (error) {
      failed = true;
      if (!this.conflicted) {
        this.status = 'error';
      }
      this.error = error instanceof Error ? error.message : String(error);
      this.notify();
      throw error;
    } finally {
      this.writing = false;
      if (!failed && !this.conflicted && !this.replacing && this.activeGestures === 0) {
        const deferredStale = this.staleDraftBytes();
        if (deferredStale) {
          void this.rebaselineDraftBytes(this.baseline, deferredStale, this.editEpoch, true).catch(
            () => {},
          );
        }
      }
      if (!failed && !this.conflicted && !this.replacing && this.dirty) {
        if (deferred && this.status !== 'unsaved') {
          this.status = 'unsaved';
          this.notify();
        }
        if (deferred || this.autosavePending || automatic) {
          this.scheduleAutosave(this.autosaveDelayMs, this.autosaveCheckpointMs);
        }
      }
    }
  }

  private conflict(): never {
    this.cancelAutosave();
    this.status = 'conflict';
    this.error =
      'The PDF changed outside this session. Your pending text and marks are kept here. Reload to use the newer PDF.';
    this.notify();
    throw new Error(this.error);
  }

  async checkExternal(): Promise<void> {
    if (this.writing || this.replacing || this.status === 'conflict') {
      return;
    }
    const baseline = this.baseline;
    const epoch = this.editEpoch;
    const bytes = await this.store.read();
    if (this.writing || this.replacing || baseline !== this.baseline || epoch !== this.editEpoch) {
      return;
    }
    if (equalBytes(bytes, baseline)) {
      return;
    }
    if (this.dirty) {
      try {
        this.conflict();
      } catch {
        /* State is displayed by every view. */
      }
    } else {
      await this.reload();
    }
  }

  /** Caller must explicitly discard pending changes before reload if dirty. */
  reload(): Promise<void> {
    return this.replaceDocument(async () => {
      const bytes = await this.store.read();
      const { snapshot, displayBytes } = await openTextPdf(bytes);
      await this.draftQueue.catch(() => {});
      this.reset(bytes, snapshot, displayBytes);
      await this.store.draft?.clear();
      this.status = 'saved';
      this.error = '';
      this.notify();
    });
  }
}
