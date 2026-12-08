import {
  PDFDocument,
  PDFHexString,
  PDFString,
  PDFDict,
  PDFArray,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFStream,
  PDFTextField,
  StandardFonts,
  TextAlignment,
  rgb,
  setFontAndSize,
  setFillingRgbColor,
} from 'pdf-lib';
import type { PDFFont } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { multilineAppearance } from './text-appearance.ts';
import { readInk, verifyInk, writeInk } from './ink-engine.ts';
import type { InkStroke } from './ink-engine.ts';
import { defaultColor, isPrivateUse, validColor, validSpacing } from './text-format.ts';
import type { FontFamily, PdfColor, PdfFonts, TextFormat } from './text-format.ts';
import { referencedObjects, pruneReplacedObjects } from './object-references.ts';
import { createYielder, displaySaveOptions, loadPdfDocument, pdfSaveOptions } from './pdf-load.ts';
import { validRuledLayout } from './ruled-text.ts';
import {
  createPageLookup,
  editableChoiceWidgets,
  readChoices,
  replacedChoiceAppearances,
  verifyChoices,
  writeChoices,
} from './choice-engine.ts';
import type { ChoiceField } from './choice-engine.ts';
import { readMarks, stripMarks, verifyMarks, writeMarks } from './mark-engine.ts';
import { fieldIndex } from './field-index.ts';
import { readShapes, stripShapes, verifyShapes, writeShapes } from './shape-engine.ts';
import type { PdfShape } from './shape-engine.ts';
import { readImages, stripImages, verifyImages, writeImages } from './image-engine.ts';
import type { PdfImage } from './image-engine.ts';
import type { PdfMark } from './mark-engine.ts';
import type { RuledLayout } from './ruled-text';

export const FIELD_PREFIX = 'pdf-form-studio-';
export type Rect = [number, number, number, number];
export interface TextWidget {
  page: number;
  rect: Rect;
  rotation: number;
  appearance?: {
    borderWidth: number;
    borderStyle: 'solid' | 'dashed' | 'inset' | 'outset' | 'underline';
    borderColor?: PdfColor;
    backgroundColor?: PdfColor;
  };
  fontSize?: number;
  color?: PdfColor;
}
export interface TextField {
  name: string;
  value: string;
  fontSize: number;
  fontFamily: FontFamily;
  color: PdfColor;
  multiline: boolean;
  readOnly: boolean;
  owned: boolean;
  autoSize?: true;
  alignment?: 'left' | 'center' | 'right';
  maxLength?: number;
  widgets: TextWidget[];
  ruled?: RuledLayout;
  letterSpacing?: number;
  lineSpacing?: number;
}
export interface TextSnapshot {
  pages: Rect[];
  /** Intrinsic /Rotate angle (0, 90, 180, or 270) for each page. */
  pageRotations?: number[];
  fields: TextField[];
  strokes: InkStroke[];
  /** Checkboxes, radio groups, dropdowns and list boxes. */
  choices?: ChoiceField[];
  /** Text highlights and comment notes made by this plugin. */
  marks?: PdfMark[];
  /** Rectangles, ellipses, lines and arrows made by this plugin. */
  shapes?: PdfShape[];
  images?: PdfImage[];
}
export interface AddedField {
  name: string;
  page: number;
  rect: Rect;
  fontSize: number;
  multiline: boolean;
  rotation: number;
  ruled?: RuledLayout;
}
export interface BoxUpdate {
  rect: Rect;
  fontSize: number;
  multiline: boolean;
  ruled?: RuledLayout;
}
export interface TextChanges {
  values: Map<string, string>;
  added: Map<string, AddedField>;
  boxes: Map<string, BoxUpdate>;
  deleted: Set<string>;
  strokes: Map<string, InkStroke>;
  deletedStrokes: Set<string>;
  formats: Map<string, TextFormat>;
  /** Choice field name to on-state/export value, or '' for off/none. */
  choices?: Map<string, string>;
  /** Added or changed highlights/notes by ID, and removed IDs. */
  marks?: Map<string, PdfMark>;
  deletedMarks?: Set<string>;
  shapes?: Map<string, PdfShape>;
  deletedShapes?: Set<string>;
  images?: Map<string, PdfImage>;
  deletedImages?: Set<string>;
}
export interface WrittenTextPdf {
  bytes: Uint8Array;
  persistedFieldNames: string[];
  strokeAnnotationIds: Map<string, string | undefined>;
}

async function loadWritable(bytes: Uint8Array): Promise<PDFDocument> {
  const pdf = await loadPdfDocument(bytes);
  const acroForm = pdf.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict);
  if (acroForm?.has(PDFName.of('XFA'))) {
    throw new Error('XFA PDFs are read only in this version.');
  }
  const byteRangeKey = PDFName.of('ByteRange');
  const ftKey = PDFName.of('FT');
  const typeKey = PDFName.of('Type');
  const sigName = PDFName.of('Sig');
  const pending: (PDFDict | PDFArray)[] = [];
  for (const [, object] of pdf.context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict || object instanceof PDFArray) {
      pending.push(object);
    } else if (object instanceof PDFStream) {
      pending.push(object.dict);
    }
  }
  const visited = new Set<PDFDict | PDFArray>();
  const maybeYield = createYielder();
  let visitedObjects = 0;
  while (pending.length) {
    const object = pending.pop()!;
    if (visited.has(object)) {
      continue;
    }
    visited.add(object);
    if (object instanceof PDFDict) {
      if (
        object.has(byteRangeKey) ||
        object.get(ftKey) === sigName ||
        object.get(typeKey) === sigName
      ) {
        throw new Error('PDFs containing signature fields are read only in this version.');
      }
      for (const value of object.values()) {
        if (value instanceof PDFDict || value instanceof PDFArray) {
          pending.push(value);
        } else if (value instanceof PDFStream) {
          pending.push(value.dict);
        }
      }
    } else {
      for (const value of object.asArray()) {
        if (value instanceof PDFDict || value instanceof PDFArray) {
          pending.push(value);
        } else if (value instanceof PDFStream) {
          pending.push(value.dict);
        }
      }
    }
    if (++visitedObjects % 2000 === 0) {
      const pause = maybeYield();
      if (pause) {
        await pause;
      }
    }
  }
  validateTree(pdf, pdf.catalog.lookup(PDFName.of('Pages')), 'page');
  const roots = acroForm?.lookup(PDFName.of('Fields'));
  if (acroForm?.has(PDFName.of('Fields')) && !(roots instanceof PDFArray)) {
    throw new Error('Malformed PDF form fields.');
  }
  const reachable =
    roots instanceof PDFArray ? validateTree(pdf, roots, 'form') : new Set<PDFDict | PDFArray>();
  const recovered = recoverTextWidgets(pdf, reachable);
  const fields = pdf.getForm().getFields();
  const textWidgets = new Set(
    fields.flatMap((field) =>
      field instanceof PDFTextField
        ? field.acroField.getWidgets().map((widget) => widget.dict)
        : [],
    ),
  );
  if ([...recovered].some((widget) => !textWidgets.has(widget))) {
    throw new Error('Malformed PDF orphan form: incompatible field and widget types.');
  }
  const names = new Set<string>();
  for (const field of fields) {
    const name = field.getName();
    if (field instanceof PDFTextField && !name) {
      throw new Error('The PDF contains an unnamed text field. Editing would be ambiguous.');
    }
    if (names.has(name)) {
      throw new Error('The PDF contains duplicate field names. Editing would be ambiguous.');
    }
    names.add(name);
  }
  return pdf;
}

/** Bound recursive library traversal before entering page/form trees. */
function validateTree(pdf: PDFDocument, root: unknown, kind: string): Set<PDFDict | PDFArray> {
  const pending = [{ value: root, depth: 0 }];
  const seen = new Set<PDFDict | PDFArray>();
  while (pending.length) {
    const { value, depth } = pending.pop()!;
    if (value instanceof PDFArray) {
      if (seen.has(value)) {
        throw new Error(`Malformed PDF ${kind} tree: cyclic array.`);
      }
      seen.add(value);
      for (const child of value.asArray()) {
        pending.push({ value: pdf.context.lookup(child), depth });
      }
      continue;
    }
    if (!(value instanceof PDFDict) || depth > 128 || seen.has(value)) {
      throw new Error(`Malformed PDF ${kind} tree: cyclic, repeated or excessively deep entries.`);
    }
    seen.add(value);
    const parents = new Set<PDFDict>([value]);
    let parent = value.lookup(PDFName.of('Parent'));
    if (value.has(PDFName.of('Parent')) && !(parent instanceof PDFDict)) {
      throw new Error(`Malformed PDF ${kind} parent chain.`);
    }
    while (parent instanceof PDFDict) {
      if (parents.has(parent) || parents.size > 128) {
        throw new Error(`Malformed PDF ${kind} parent chain.`);
      }
      parents.add(parent);
      const hasParent = parent.has(PDFName.of('Parent'));
      parent = parent.lookup(PDFName.of('Parent'));
      if (hasParent && !(parent instanceof PDFDict)) {
        throw new Error(`Malformed PDF ${kind} parent chain.`);
      }
    }
    const children = value.lookup(PDFName.of('Kids'));
    if (children !== undefined) {
      if (!(children instanceof PDFArray)) {
        throw new Error(`Malformed PDF ${kind} children.`);
      }
      pending.push({ value: children, depth: depth + 1 });
    }
  }
  return seen;
}

/** Some PDFs store real field/widgets only in page Annots. Repair this copy, never the source on open. */
function recoverTextWidgets(pdf: PDFDocument, reachable: Set<PDFDict | PDFArray>): Set<PDFDict> {
  const recovered = new Set<PDFDict>();
  for (const page of pdf.getPages()) {
    const annotations = page.node.Annots();
    for (const entry of annotations?.asArray() ?? []) {
      const widget = pdf.context.lookup(entry);
      if (
        !(widget instanceof PDFDict) ||
        widget.get(PDFName.of('Subtype')) !== PDFName.of('Widget') ||
        reachable.has(widget)
      ) {
        continue;
      }
      let root = widget;
      let type: unknown;
      const parents = new Set<PDFDict>();
      for (;;) {
        if (parents.has(root) || parents.size > 128) {
          throw new Error('Malformed PDF orphan form parent chain.');
        }
        parents.add(root);
        type ??= root.lookup(PDFName.of('FT'));
        const parent = root.lookup(PDFName.of('Parent'));
        if (!root.has(PDFName.of('Parent'))) {
          break;
        }
        if (!(parent instanceof PDFDict)) {
          throw new Error('Malformed PDF orphan form parent chain.');
        }
        root = parent;
      }
      if (type !== PDFName.of('Tx')) {
        continue;
      } // Preserve unsupported controls without making them editable.
      const tree = validateTree(pdf, root, 'orphan form');
      if (!tree.has(widget) || [...tree].some((object) => reachable.has(object))) {
        throw new Error('Malformed PDF orphan form: inconsistent parent or shared children.');
      }
      // PDF-LIB ignores direct child fields. Do not silently recover only part of a hierarchy.
      for (const object of tree) {
        if (
          object instanceof PDFArray &&
          object.asArray().some((child) => !(child instanceof PDFRef))
        ) {
          throw new Error('Malformed PDF orphan form children: expected indirect references.');
        }
      }
      for (const object of tree) {
        if (object instanceof PDFDict) {
          const children = object.lookup(PDFName.of('Kids'));
          if (
            children instanceof PDFArray &&
            children
              .asArray()
              .some(
                (child) =>
                  pdf.context.lookup(child, PDFDict).lookup(PDFName.of('Parent')) !== object,
              )
          ) {
            throw new Error('Malformed PDF orphan form: inconsistent child parent.');
          }
        }
      }
      const ref = pdf.context.getObjectRef(root) ?? pdf.context.register(root);
      pdf.getForm().acroForm.addField(ref);
      recovered.add(widget);
      for (const object of tree) {
        reachable.add(object);
      }
    }
  }
  return recovered;
}

function editableText(field: PDFTextField): boolean {
  return (
    !field.isReadOnly() &&
    !field.isPassword() &&
    !field.isRichFormatted() &&
    field.acroField
      .getWidgets()
      .every((widget) => !(widget.getFlags() & (1 | 2 | 32 | 64 | 128 | 256 | 512)))
  );
}

/** Names alone are not proof of ownership: authored forms can use our prefix. */
function ownedText(field: PDFTextField): boolean {
  if (!field.getName().startsWith(FIELD_PREFIX)) {
    return false;
  }
  const kind = field.acroField.dict.get(PDFName.of('PFSKind'))?.toString();
  if (kind) {
    return kind === '/Text';
  }
  // Earlier releases wrote UUID names and PFSFont metadata, without a kind marker.
  return (
    /^pdf-form-studio-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(
      field.getName(),
    ) &&
    ['/sans', '/serif', '/mono'].includes(
      field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() ?? '',
    )
  );
}

function widgetColor(components?: number[]): PdfColor | undefined {
  if (!components?.every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) {
    return undefined;
  }
  if (components.length === 1) {
    return [components[0]!, components[0]!, components[0]!];
  }
  if (components.length === 3) {
    return components as PdfColor;
  }
  if (components.length === 4) {
    return components
      .slice(0, 3)
      .map((value) => 1 - Math.min(1, value + components[3]!)) as PdfColor;
  }
  return undefined;
}

function inheritedAppearance(pdf: PDFDocument, field: PDFTextField): string {
  return (
    field.acroField.getDefaultAppearance() ??
    field.acroField.dict.context
      .lookupMaybe(
        field.acroField.getInheritableAttribute(PDFName.of('DA')),
        PDFString,
        PDFHexString,
      )
      ?.decodeText() ??
    pdf
      .getForm()
      .acroForm.dict.lookupMaybe(PDFName.of('DA'), PDFString, PDFHexString)
      ?.decodeText() ??
    ''
  );
}

function originalFont(pdf: PDFDocument, field: PDFTextField): string | undefined {
  const widget = field.acroField.getWidgets()[0];
  const name = /\/([^\s]+)\s+[\d.]+\s+Tf/.exec(
    widget?.getDefaultAppearance() ?? inheritedAppearance(pdf, field),
  )?.[1];
  if (!name) {
    return undefined;
  }
  const normal = widget?.getAppearances()?.normal;
  const resources = [
    normal instanceof PDFStream
      ? normal.dict.lookupMaybe(PDFName.of('Resources'), PDFDict)
      : undefined,
    pdf.context.lookupMaybe(field.acroField.getInheritableAttribute(PDFName.of('DR')), PDFDict),
    pdf.getForm().acroForm.dict.lookupMaybe(PDFName.of('DR'), PDFDict),
  ];
  for (const resource of resources) {
    const font = resource
      ?.lookupMaybe(PDFName.of('Font'), PDFDict)
      ?.lookupMaybe(PDFName.of(name), PDFDict);
    const base = font?.get(PDFName.of('BaseFont'));
    if (base instanceof PDFName) {
      return base.decodeText().replace(/^[A-Z]{6}\+/, '');
    }
  }
  return undefined;
}

function extractSnapshot(pdf: PDFDocument): TextSnapshot {
  const pages = pdf.getPages();
  const pageLookup = createPageLookup(pdf);
  const fields: TextField[] = [];
  for (const field of pdf.getForm().getFields()) {
    if (!(field instanceof PDFTextField)) {
      continue;
    }
    const da = inheritedAppearance(pdf, field);
    const owned = ownedText(field);
    const widgets: TextWidget[] = [];
    for (const widget of field.acroField.getWidgets()) {
      const pageNumber = pageLookup.pageNumber(widget);
      if (pageNumber < 1) {
        throw new Error(`Cannot locate the page for field ${field.getName()}.`);
      }
      const { x, y, width, height } = widget.getRectangle();
      const characteristics = widget.getAppearanceCharacteristics();
      const border = widget.getBorderStyle();
      const borderArray = widget.dict.lookupMaybe(PDFName.of('Border'), PDFArray);
      const style = border?.dict.get(PDFName.of('S'))?.toString();
      const widgetDa = widget.getDefaultAppearance();
      const widgetSize =
        Number(/([\d.]+)\s+Tf/.exec(widgetDa ?? '')?.[1]) ||
        Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) ||
        14;
      const color = defaultColor(widgetDa ?? da);
      widgets.push({
        page: pageNumber,
        rect: [x, y, x + width, y + height],
        rotation: characteristics?.getRotation() ?? 0,
        ...(!owned
          ? {
              appearance: {
                borderWidth:
                  border?.getWidth() ?? borderArray?.lookupMaybe(2, PDFNumber)?.asNumber() ?? 0,
                borderStyle:
                  style === '/D'
                    ? 'dashed'
                    : style === '/I'
                      ? 'inset'
                      : style === '/B'
                        ? 'outset'
                        : style === '/U'
                          ? 'underline'
                          : 'solid',
                borderColor: widgetColor(characteristics?.getBorderColor()),
                backgroundColor: widgetColor(characteristics?.getBackgroundColor()),
              },
            }
          : {}),
        ...(!owned && widgetSize !== (Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) || 14)
          ? { fontSize: widgetSize }
          : {}),
        ...(!owned && color.some((value, i) => value !== defaultColor(da)[i]) ? { color } : {}),
      });
    }
    const size = /([\d.]+)\s+Tf/.exec(da)?.[1];
    const stored = field.acroField.dict.lookupMaybe(PDFName.of('PFSRuled'), PDFArray);
    const spacing = stored?.lookupMaybe(0, PDFNumber)?.asNumber();
    const rows = stored?.lookupMaybe(1, PDFNumber)?.asNumber();
    const ruled =
      spacing !== undefined &&
      rows !== undefined &&
      owned &&
      field.isMultiline() &&
      widgets.length === 1 &&
      widgets[0]!.rotation === 0 &&
      validRuledLayout({ spacing, rows }, widgets[0]!.rect)
        ? { spacing, rows }
        : undefined;
    fields.push({
      name: field.getName(),
      value: field.getText() ?? '',
      fontSize: Number(size) || 14,
      fontFamily:
        field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() === '/serif' ||
        originalFont(pdf, field)?.startsWith('Times')
          ? 'serif'
          : field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() === '/mono' ||
              originalFont(pdf, field)?.startsWith('Courier')
            ? 'mono'
            : 'sans',
      color: defaultColor(da),
      multiline: field.isMultiline(),
      readOnly: !editableText(field),
      owned,
      alignment:
        field.getAlignment() === TextAlignment.Center
          ? 'center'
          : field.getAlignment() === TextAlignment.Right
            ? 'right'
            : 'left',
      ...(!owned && size !== undefined && Number(size) === 0 ? { autoSize: true as const } : {}),
      maxLength: field.getMaxLength(),
      widgets,
      ...(ruled ? { ruled } : {}),
      ...(owned && field.acroField.dict.has(PDFName.of('PFSLetterSpacing'))
        ? {
            letterSpacing: field.acroField.dict
              .lookup(PDFName.of('PFSLetterSpacing'), PDFNumber)
              .asNumber(),
          }
        : {}),
      ...(owned && field.acroField.dict.has(PDFName.of('PFSLineSpacing'))
        ? {
            lineSpacing: field.acroField.dict
              .lookup(PDFName.of('PFSLineSpacing'), PDFNumber)
              .asNumber(),
          }
        : {}),
    });
    if (!validSpacing(fields.at(-1)!.letterSpacing, fields.at(-1)!.lineSpacing)) {
      throw new Error('Invalid PDF text spacing.');
    }
  }
  return {
    pages: pages.map((page) => {
      const box = page.getCropBox();
      return [box.x, box.y, box.x + box.width, box.y + box.height];
    }),
    pageRotations: pages.map((page) => ((page.getRotation().angle % 360) + 360) % 360),
    fields,
    strokes: readInk(pdf),
    choices: readChoices(pdf, pageLookup),
    marks: readMarks(pdf),
    shapes: readShapes(pdf),
    images: readImages(pdf),
  };
}

/** Read editable forms and owned formatting while retaining stable widget identities and authored appearances. */
export async function readTextPdf(bytes: Uint8Array): Promise<TextSnapshot> {
  return extractSnapshot(await loadWritable(bytes));
}

/** Parse once and build both the editable snapshot and, when overlays were stripped, the display copy. */
export async function openTextPdf(
  bytes: Uint8Array,
): Promise<{ snapshot: TextSnapshot; displayBytes?: Uint8Array }> {
  const pdf = await loadWritable(bytes);
  const snapshot = extractSnapshot(pdf);
  if (!stripDisplayOverlays(pdf)) {
    return { snapshot };
  }
  return { snapshot, displayBytes: await pdf.save(displaySaveOptions()) };
}

/** Always serializes the session seed plus its complete change set, preventing repeated font/field accumulation. */
export async function writeTextPdfResult(
  seed: Uint8Array,
  changes: TextChanges,
  fontBytes: PdfFonts,
): Promise<WrittenTextPdf> {
  const pdf = await loadWritable(seed);
  pdf.registerFontkit(fontkit);
  const form = pdf.getForm();
  const fields = fieldIndex(form);
  const replaced = referencedObjects(
    pdf,
    form
      .getFields()
      .flatMap((field) =>
        changes.values.has(field.getName()) ||
        changes.boxes.has(field.getName()) ||
        changes.deleted.has(field.getName())
          ? field.acroField
              .getWidgets()
              .flatMap(
                (widget) => widget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.values() ?? [],
              )
          : [],
      )
      .concat(replacedChoiceAppearances(pdf, changes.choices ?? new Map<string, string>())),
  );
  const embedded = new Map<FontFamily, PDFFont>();
  const getFont = async (family: FontFamily): Promise<PDFFont> => {
    let font = embedded.get(family);
    if (!font) {
      font = await pdf.embedFont(fontBytes instanceof Uint8Array ? fontBytes : fontBytes[family], {
        subset: true,
        features: { liga: false, clig: false, kern: false },
      });
      embedded.set(family, font);
    }
    return font;
  };
  for (const name of changes.deleted) {
    const field = fields.maybe(name);
    if (!(field instanceof PDFTextField) || !ownedText(field) || !editableText(field)) {
      throw new Error('Only editable text boxes created by this plugin can be deleted.');
    }
    if (field) {
      // PDF-LIB 1.17 removes appearance refs instead of separate widget refs.
      // Capture the exact page entries before it deletes their dictionaries.
      const widgets = new Set(field.acroField.getWidgets().map((widget) => widget.dict));
      const entries = pdf.getPages().map((page) => ({
        annotations: page.node.Annots(),
        refs: new Set(
          page.node
            .Annots()
            ?.asArray()
            .filter((ref) => widgets.has(pdf.context.lookup(ref) as PDFDict)) ?? [],
        ),
      }));
      form.removeField(field);
      fields.forget(name);
      for (const { annotations, refs } of entries) {
        if (annotations) {
          for (let i = annotations.size() - 1; i >= 0; i--) {
            if (refs.has(annotations.get(i))) {
              annotations.remove(i);
            }
          }
        }
      }
    }
  }
  for (const added of changes.added.values()) {
    if (!added.name.startsWith(FIELD_PREFIX) || fields.has(added.name)) {
      throw new Error('Invalid or duplicate text box ID.');
    }
    const page = pdf.getPages()[added.page - 1];
    if (!page) {
      throw new Error('The target PDF page no longer exists.');
    }
    const [x1, y1, x2, y2] = added.rect;
    if (![x1, y1, x2, y2, added.fontSize].every(Number.isFinite) || x2 <= x1 || y2 <= y1) {
      throw new Error('Invalid text box geometry.');
    }
    const field = form.createTextField(added.name);
    fields.add(field);
    field.acroField.dict.set(PDFName.of('PFSKind'), PDFName.of('Text'));
    if (added.multiline) {
      field.enableMultiline();
    }
    field.addToPage(page, {
      x: x1,
      y: y1,
      width: x2 - x1,
      height: y2 - y1,
      borderWidth: 0,
      backgroundColor: undefined,
      borderColor: undefined,
      textColor: rgb(0.05, 0.05, 0.05),
      font: await getFont('sans'),
    });
    field.setFontSize(added.fontSize);
    if (added.ruled) {
      if (!added.multiline || added.rotation || !validRuledLayout(added.ruled, added.rect)) {
        throw new Error('Invalid ruled answer layout.');
      }
      field.acroField.dict.set(
        PDFName.of('PFSRuled'),
        pdf.context.obj([added.ruled.spacing, added.ruled.rows]),
      );
    }
    // Rotate the widget appearance to follow the user's current viewport orientation.
    if (added.rotation) {
      field.acroField
        .getWidgets()[0]
        ?.getOrCreateAppearanceCharacteristics()
        .setRotation(added.rotation);
    }
  }
  for (const [name, box] of changes.boxes) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const field = fields.text(name);
    if (!ownedText(field)) {
      throw new Error('Only added text boxes can be moved or resized.');
    }
    const widgets = field.acroField.getWidgets();
    if (widgets.length !== 1 || field.isReadOnly()) {
      throw new Error('This text box cannot be resized.');
    }
    const [x1, y1, x2, y2] = box.rect;
    if (
      ![...box.rect, box.fontSize].every(Number.isFinite) ||
      x2 <= x1 ||
      y2 <= y1 ||
      box.fontSize <= 0
    ) {
      throw new Error('Invalid text box geometry.');
    }
    widgets[0]!.setRectangle({ x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
    field.setFontSize(box.fontSize);
    if (box.multiline) {
      field.enableMultiline();
    } else {
      field.disableMultiline();
    }
    if (box.ruled) {
      if (!box.multiline || !validRuledLayout(box.ruled, box.rect)) {
        throw new Error('Invalid ruled answer layout.');
      }
      field.acroField.dict.set(
        PDFName.of('PFSRuled'),
        pdf.context.obj([box.ruled.spacing, box.ruled.rows]),
      );
    } else {
      field.acroField.dict.delete(PDFName.of('PFSRuled'));
    }
  }
  for (const [name, value] of changes.values) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const field = fields.text(name);
    const owned = ownedText(field);
    const originalDa = inheritedAppearance(pdf, field);
    const widgetDefaults = field.acroField
      .getWidgets()
      .map((widget) => widget.getDefaultAppearance());
    const baseFont = originalFont(pdf, field);
    const family =
      changes.formats.get(name)?.fontFamily ??
      (field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() === '/serif' ||
      baseFont?.startsWith('Times')
        ? 'serif'
        : field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() === '/mono' ||
            baseFont?.startsWith('Courier')
          ? 'mono'
          : 'sans');
    let font: PDFFont;
    if (
      !owned &&
      !changes.formats.has(name) &&
      Object.values(StandardFonts).includes(baseFont as StandardFonts)
    ) {
      font = await pdf.embedFont(baseFont as StandardFonts);
      const supported = new Set(font.getCharacterSet());
      if (
        [...value].some(
          (character) =>
            ![9, 10, 13].includes(character.codePointAt(0)!) &&
            !supported.has(character.codePointAt(0)!),
        )
      ) {
        font = await getFont(family);
      }
    } else {
      font = await getFont(family);
    }
    const supported = new Set(font.getCharacterSet());
    for (const character of value) {
      const code = character.codePointAt(0)!;
      if (code !== 10 && code !== 13 && code !== 9 && !supported.has(code)) {
        throw new Error(
          isPrivateUse(code)
            ? `The text contains a special-font symbol (U+${code.toString(16).toUpperCase()}, often a bullet copied from Word or another PDF) that cannot be saved. Your text is kept here; replace that character with a normal one such as • or – before saving.`
            : `The PDF font cannot render U+${code.toString(16).toUpperCase()}. Your text is kept here; replace the unsupported character before saving.`,
        );
      }
    }
    if (!editableText(field)) {
      throw new Error(`Field ${name} is read only or unsupported.`);
    }
    const maximum = field.getMaxLength();
    if (maximum !== undefined && value.length > maximum) {
      throw new Error(`Field ${name} allows at most ${maximum} characters.`);
    }
    field.setText(value);
    const format = changes.formats.get(name);
    if (format && !validSpacing(format.letterSpacing, format.lineSpacing)) {
      throw new Error('Invalid text spacing.');
    }
    if (
      format &&
      !owned &&
      (format.letterSpacing !== undefined || format.lineSpacing !== undefined)
    ) {
      throw new Error('Spacing is supported only for added text boxes.');
    }
    if (owned && format) {
      for (const [key, value] of [
        ['PFSLetterSpacing', format.letterSpacing],
        ['PFSLineSpacing', format.lineSpacing],
      ] as const) {
        if (value !== undefined) {
          field.acroField.dict.set(PDFName.of(key), PDFNumber.of(value));
        }
      }
    }
    if (format?.alignment !== undefined) {
      const alignment = {
        left: TextAlignment.Left,
        center: TextAlignment.Center,
        right: TextAlignment.Right,
      }[format.alignment];
      if (alignment === undefined) {
        throw new Error('Invalid text alignment.');
      }
      field.setAlignment(alignment);
    }
    const color = format?.color ?? defaultColor(originalDa);
    const originalSize = /([\d.]+)\s+Tf/.exec(originalDa)?.[1];
    const size = format?.autoSize
      ? 0
      : (format?.fontSize ??
        changes.boxes.get(name)?.fontSize ??
        (originalSize !== undefined ? Number(originalSize) : 14));
    if (!Number.isFinite(size) || size < 0 || size > 200 || !validColor(color)) {
      throw new Error('Invalid text formatting.');
    }
    const da = `${setFillingRgbColor(...color).toString()}\n${setFontAndSize(font.name, size).toString()}`;
    field.acroField.setDefaultAppearance(da);
    field.acroField.dict.set(PDFName.of('PFSFont'), PDFName.of(family));
    // Keep each authored widget's size/color overrides when only its value changes.
    const widgetDas = field.acroField.getWidgets().map((widget, index) => {
      const original = widgetDefaults[index] ?? originalDa;
      const widgetSize = /([\d.]+)\s+Tf/.exec(original)?.[1];
      const next =
        !owned && (!format || format.preserveWidgetSizes)
          ? `${setFillingRgbColor(...(format?.color ?? defaultColor(original))).toString()}\n${setFontAndSize(font.name, widgetSize !== undefined ? Number(widgetSize) : size).toString()}`
          : da;
      widget.setDefaultAppearance(next);
      return next;
    });
    field.acroField.dict.set(PDFName.of('PFSKind'), PDFName.of(owned ? 'Text' : 'Form'));
    // Capture stream refs now: PDF-LIB mutates the AP dictionary in place.
    for (const ref of referencedObjects(
      pdf,
      field.acroField
        .getWidgets()
        .flatMap((widget) => widget.dict.lookupMaybe(PDFName.of('AP'), PDFDict)?.values() ?? []),
    )) {
      replaced.add(ref);
    }
    field.updateAppearances(font, owned ? multilineAppearance : undefined);
    // PDF-LIB resolves auto-size (0) while drawing. Retain that form option for future edits.
    if (!owned && (!format || format.preserveWidgetSizes)) {
      field.acroField.setDefaultAppearance(da);
      field.acroField
        .getWidgets()
        .forEach((widget, index) => widget.setDefaultAppearance(widgetDas[index]!));
    }
  }
  if (changes.choices?.size) {
    await writeChoices(pdf, fields, changes.choices, () => getFont('sans'));
  }
  writeInk(pdf, changes.strokes, changes.deletedStrokes, replaced);
  if (changes.marks?.size || changes.deletedMarks?.size) {
    writeMarks(pdf, changes.marks ?? new Map<string, PdfMark>(), changes.deletedMarks ?? new Set());
  }
  if (changes.shapes?.size || changes.deletedShapes?.size) {
    writeShapes(
      pdf,
      changes.shapes ?? new Map<string, PdfShape>(),
      changes.deletedShapes ?? new Set(),
    );
  }
  if (changes.images?.size || changes.deletedImages?.size) {
    await writeImages(
      pdf,
      changes.images ?? new Map<string, PdfImage>(),
      changes.deletedImages ?? new Set(),
    );
  }
  await pdf.flush();
  // Embedded fonts may only resolve after flush; expand the captured refs then.
  pruneReplacedObjects(pdf, referencedObjects(pdf, [...replaced]));
  const bytes = await pdf.save(pdfSaveOptions(pdf));
  // Reopen and verify logical values, widget appearances, and page count before any vault write.
  const verified = await loadPdfDocument(bytes);
  const saved = fieldIndex(verified.getForm());
  if (verified.getPageCount() !== pdf.getPageCount()) {
    throw new Error('PDF page verification failed.');
  }
  const savedStrokes = verifyInk(verified, changes.strokes, changes.deletedStrokes);
  verifyChoices(saved, changes.choices ?? new Map<string, string>());
  verifyMarks(
    verified,
    changes.marks ?? new Map<string, PdfMark>(),
    changes.deletedMarks ?? new Set(),
  );
  verifyShapes(
    verified,
    changes.shapes ?? new Map<string, PdfShape>(),
    changes.deletedShapes ?? new Set(),
  );
  verifyImages(
    verified,
    changes.images ?? new Map<string, PdfImage>(),
    changes.deletedImages ?? new Set(),
  );
  for (const [name, value] of changes.values) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const field = saved.text(name);
    if ((field.getText() ?? '') !== value) {
      throw new Error(`PDF value verification failed for ${name}.`);
    }
    for (const widget of field.acroField.getWidgets()) {
      if (!(widget.getAppearances()?.normal instanceof PDFStream)) {
        throw new Error(`PDF appearance verification failed for ${name}.`);
      }
    }
  }
  for (const [name, format] of changes.formats) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const field = saved.text(name);
    const da = field.acroField.getDefaultAppearance() ?? '';
    if (
      field.acroField.dict.get(PDFName.of('PFSFont'))?.toString() !== '/' + format.fontFamily ||
      Math.abs(Number(/([\d.]+)\s+Tf/.exec(da)?.[1]) - (format.autoSize ? 0 : format.fontSize)) >
        0.001 ||
      defaultColor(da).some((value, i) => Math.abs(value - format.color[i]!) > 0.001)
    ) {
      throw new Error('PDF text formatting verification failed.');
    }
    for (const [key, value] of [
      ['PFSLetterSpacing', format.letterSpacing],
      ['PFSLineSpacing', format.lineSpacing],
    ] as const) {
      const stored = field.acroField.dict.lookupMaybe(PDFName.of(key), PDFNumber)?.asNumber();
      if (
        value !== undefined &&
        (stored === undefined || !Number.isFinite(stored) || Math.abs(stored - value) > 0.001)
      ) {
        throw new Error('PDF text spacing verification failed.');
      }
    }
  }
  for (const [name, format] of changes.formats) {
    if (
      format.alignment !== undefined &&
      saved.text(name).getAlignment() !==
        {
          left: TextAlignment.Left,
          center: TextAlignment.Center,
          right: TextAlignment.Right,
        }[format.alignment]
    ) {
      throw new Error('PDF alignment verification failed.');
    }
  }
  for (const name of changes.deleted) {
    if (saved.maybe(name)) {
      throw new Error(`PDF deletion verification failed for ${name}.`);
    }
  }
  for (const [name, box] of changes.boxes) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const field = saved.text(name);
    const widget = field.acroField.getWidgets()[0]!;
    const { x, y, width, height } = widget.getRectangle();
    if (
      [x, y, x + width, y + height].some(
        (value, index) => Math.abs(value - box.rect[index]!) > 0.001,
      ) ||
      field.isMultiline() !== box.multiline ||
      !(widget.getAppearances()?.normal instanceof PDFStream)
    ) {
      throw new Error(`PDF text box verification failed for ${name}.`);
    }
  }
  const layouts = new Map([...changes.added.values()].map((item) => [item.name, item.ruled]));
  for (const [name, box] of changes.boxes) {
    layouts.set(name, box.ruled);
  }
  for (const [name, expected] of layouts) {
    if (changes.deleted.has(name)) {
      continue;
    }
    const layout = saved.text(name).acroField.dict.lookupMaybe(PDFName.of('PFSRuled'), PDFArray);
    if (
      expected
        ? !layout ||
          Math.abs(layout.lookup(0, PDFNumber).asNumber() - expected.spacing) > 0.001 ||
          layout.lookup(1, PDFNumber).asNumber() !== expected.rows
        : !!layout
    ) {
      throw new Error(`PDF ruled layout verification failed for ${name}.`);
    }
  }
  return {
    bytes,
    persistedFieldNames: verified
      .getForm()
      .getFields()
      .filter((field): field is PDFTextField => field instanceof PDFTextField)
      .map((field) => field.getName()),
    strokeAnnotationIds: new Map(
      [...savedStrokes.values()].map((stroke) => [stroke.id, stroke.annotationId]),
    ),
  };
}

/** Serialize and verify the session seed plus its complete change set. */
export async function writeTextPdf(
  seed: Uint8Array,
  changes: TextChanges,
  fontBytes: PdfFonts,
): Promise<Uint8Array> {
  return (await writeTextPdfResult(seed, changes, fontBytes)).bytes;
}

function stripDisplayOverlays(pdf: PDFDocument): boolean {
  let stripped = false;
  // Text widgets are painted by the stable editable layer. Preserve other
  // controls and foreign annotations in the background, including checkboxes.
  const textWidgets = new Set(
    pdf
      .getForm()
      .getFields()
      .flatMap((field) =>
        field instanceof PDFTextField && editableText(field)
          ? field.acroField.getWidgets().map((widget) => widget.dict)
          : [],
      ),
  );
  // Editable choice controls are painted live by the editor layer as well.
  for (const widget of editableChoiceWidgets(pdf)) {
    textWidgets.add(widget);
  }
  for (const page of pdf.getPages()) {
    const annotations = page.node.Annots();
    if (!annotations) {
      continue;
    }
    for (let i = annotations.size() - 1; i >= 0; i--) {
      const dict = annotations.lookup(i);
      if (dict instanceof PDFDict && textWidgets.has(dict)) {
        annotations.remove(i);
        stripped = true;
        continue;
      }
      if (
        dict instanceof PDFDict &&
        ['/Marker', '/Scribble'].includes(dict.get(PDFName.of('PFSKind'))?.toString() ?? '') &&
        dict.get(PDFName.of('Subtype'))?.toString() === '/Ink' &&
        !((dict.lookupMaybe(PDFName.of('F'), PDFNumber)?.asNumber() ?? 0) & (1 | 2 | 32 | 256)) &&
        readInkId(dict)?.startsWith('pdf-form-studio-ink-')
      ) {
        annotations.remove(i);
        stripped = true;
      }
    }
  }
  if (stripMarks(pdf)) {
    stripped = true;
  }
  if (stripShapes(pdf)) {
    stripped = true;
  }
  if (stripImages(pdf)) {
    stripped = true;
  }
  return stripped;
}

/** Display copy only: keep foreign annotations and editable widgets; own ink is painted live. */
export async function renderTextPdf(seed: Uint8Array): Promise<Uint8Array> {
  const pdf = await loadWritable(seed);
  if (!stripDisplayOverlays(pdf)) {
    return seed.slice();
  }
  return pdf.save(displaySaveOptions());
}
function readInkId(dict: PDFDict): string | undefined {
  const value = dict.lookup(PDFName.of('NM'));
  return value instanceof PDFString || value instanceof PDFHexString
    ? value.decodeText()
    : undefined;
}
