import { Component, loadPdfJs, setIcon, setTooltip } from 'obsidian';
import type { App, TFile } from 'obsidian';
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  PDFPageProxy,
  RenderTask,
  TextLayer,
} from 'pdfjs-dist';
import type { NativePage, NativePdf, EditorSurface, PageViewport } from '../compat/native-pdf';
import type { TextSession } from '../pdf/text-session';
import type { VaultSessions } from '../pdf/vault-sessions';
import { TextEditor } from './text-editor';
import type { EditorAction } from './text-editor';
import { measureTextWords } from './text-geometry';
import type { TextWord } from '../pdf/marker-text';
import { renamedPdfPath } from '../pdf/file-name';
import { decorativeFooterRules, excludeDecorativeFooters } from '../compat/pdf-artifacts';
import { detectAnswerLines } from '../pdf/answer-lines';
import { MAX_AUTO_DETECT_PAGES } from '../pdf/tool-preferences';
import { labelOverlay } from './overlay-label';
import { pdfPoint, pdfRectangle } from './pdf-geometry';
import { bindSurfaceInput } from './surface-input';
import type { Rect } from '../pdf/text-engine';
import type { TextField } from '../pdf/text-engine';

interface PageEntry {
  native: NativePage;
  page?: PDFPageProxy;
  pagePromise?: Promise<PDFPageProxy>;
  hasRealViewport?: boolean;
  viewBox?: Rect;
  baseRotation?: number;
  canvas: HTMLCanvasElement;
  text: HTMLElement;
  links: HTMLElement;
  version: number;
  painted: number;
  textReady?: number;
  textWords?: TextWord[];
  queued?: number;
  released?: boolean;
  rendering?: RenderTask;
  textTask?: TextLayer;
  suggestions?: HTMLElement;
  candidates?: Rect[];
}
interface LineScan {
  generation: number;
  targets: PageEntry[];
  task?: RenderTask;
}
type Library = typeof import('pdfjs-dist');
const FLOAT_EXIT_MS = 110;
const FLOAT_SCROLL_BUFFER = 6;

function normalizeRotation(angle: number): number {
  return ((angle % 360) + 360) % 360;
}

function createPageViewport(viewBox: Rect, scale: number, rotation: number): PageViewport {
  const [x0, y0, x1, y1] = viewBox;
  const norm = normalizeRotation(rotation);
  const w = x1 - x0;
  const h = y1 - y0;
  const swapped = norm === 90 || norm === 270;
  const width = (swapped ? h : w) * scale;
  const height = (swapped ? w : h) * scale;
  const toViewport = (px: number, py: number): [number, number] => {
    if (norm === 90) {
      return [(py - y0) * scale, (px - x0) * scale];
    }
    if (norm === 180) {
      return [(x1 - px) * scale, (py - y0) * scale];
    }
    if (norm === 270) {
      return [(y1 - py) * scale, (x1 - px) * scale];
    }
    return [(px - x0) * scale, (y1 - py) * scale];
  };
  return {
    scale,
    rotation: norm,
    width,
    height,
    convertToPdfPoint(x: number, y: number): number[] {
      if (norm === 90) {
        return [x0 + y / scale, y0 + x / scale];
      }
      if (norm === 180) {
        return [x1 - x / scale, y0 + y / scale];
      }
      if (norm === 270) {
        return [x1 - y / scale, y1 - x / scale];
      }
      return [x0 + x / scale, y1 - y / scale];
    },
    convertToViewportRectangle(rect: number[]): number[] {
      const [ax, ay] = toViewport(rect[0]!, rect[1]!);
      const [bx, by] = toViewport(rect[2]!, rect[3]!);
      return [ax, ay, bx, by];
    },
  };
}

function entryRotation(entry: PageEntry, extra: number): number {
  const base = entry.page ? entry.page.rotate : (entry.baseRotation ?? 0);
  return normalizeRotation(base + extra);
}

function entryViewport(entry: PageEntry, scale: number, rotation: number): PageViewport {
  if (entry.page) {
    return entry.page.getViewport({ scale, rotation });
  }
  return createPageViewport(entry.viewBox ?? [0, 0, 612, 792], scale, rotation);
}

/** Owns the visible page lifecycle. Native reloads never replace this surface. */
/** Stack width that allows anchored zooming beyond page edges, or undefined to centre pages. */
export function zoomPanWidth(contentWidth: number, viewWidth: number): number | undefined {
  return contentWidth > viewWidth ? contentWidth + 2 * viewWidth : undefined;
}

export class PdfSurface extends Component {
  /** The embed's inline height before the editor sized it. */
  private nativeEmbedHeight?: string;
  private native: NativePdf;
  private sessions: VaultSessions;
  private app: App;
  private root: HTMLElement;
  private navigation: HTMLElement;
  private tools: HTMLElement;
  private scroller: HTMLElement;
  private stack: HTMLElement;
  private message: HTMLElement;
  private pageInput: HTMLInputElement;
  private count: HTMLElement;
  private zoomButton: HTMLButtonElement;
  private lineButton: HTMLButtonElement;
  private lineScan?: LineScan;
  private dismissedLines = new Set<string>();
  private previous: HTMLButtonElement;
  private next: HTMLButtonElement;
  private editor?: TextEditor;
  private session?: TextSession;
  private library?: Library;
  private task?: PDFDocumentLoadingTask;
  private loadingTasks = new Set<PDFDocumentLoadingTask>();
  private pdf?: PDFDocumentProxy;
  private entries: PageEntry[] = [];
  private scannedEntries = new Set<PageEntry>();
  private epoch = -1;
  private generation = 0;
  private closed = false;
  private scale: number | 'width' = 'width';
  private panSpace = false;
  private rotation = 0;
  private frame?: number;
  private renderQueue = Promise.resolve();
  private pendingRenders = new Map<PageEntry, number>();
  private drainingRenders = false;
  private editableKey = '';
  private retainedSelection = false;
  private paintedEntries = new Set<PageEntry>();
  private activeRender?: PageEntry;
  private currentPage = 1;
  private search: HTMLInputElement;
  private searchRow: HTMLElement;
  private searchStatus: HTMLElement;
  private matchesFound: number[] = [];
  private matchIndex = -1;
  private searchGeneration = 0;
  private state?: ReturnType<TextEditor['captureState']>;
  private title: HTMLButtonElement;
  private titleInput: HTMLInputElement;
  private renaming = false;
  private floatingFrame?: number;
  private toolbarSpacer: HTMLElement;
  private floatingHost?: HTMLElement;
  /** The last pointer press was inside this viewer (keyboard page navigation target). */
  private pointerInside = false;
  private floatingExitTimer?: number;
  /** PDF.js endOfContent sentinels per rendered text layer: keeps drag-selection from jumping in whitespace. */
  private textLayerEnds = new Map<HTMLElement, HTMLElement>();
  private selectingPointerDown = false;
  private prevSelectionRange?: Range;

  constructor(
    app: App,
    native: NativePdf,
    sessions: VaultSessions,
    state?: ReturnType<TextEditor['captureState']>,
    private autoDetectOnOpen = true,
  ) {
    super();
    this.app = app;
    this.native = native;
    this.sessions = sessions;
    this.state = state;
    const releaseSession = sessions.retain(native.file);
    this.register(() => {
      void releaseSession();
    });
    const doc = native.element.ownerDocument;
    this.root = doc.win.createDiv();
    this.root.className = 'pfs-surface';
    const applyToolbarOffset = () => {
      this.root.style.setProperty(
        '--pfs-toolbar-top-offset',
        `${this.sessions.preferences.toolbarTopOffset}px`,
      );
      this.layout();
      this.queueFloatingToolbar();
    };
    applyToolbarOffset();
    this.register(sessions.subscribePreferences(applyToolbarOffset));
    if (native.embedHeight && native.embedHeight > 0) {
      this.setEmbedHeight(`${Math.max(240, native.embedHeight)}px`);
    }
    labelOverlay(this.root, `Edit ${native.file.name}`);
    this.navigation = this.root.createDiv({ cls: 'pfs-navigation' });
    const titleArea = this.navigation.createDiv({ cls: 'pfs-title-area' });
    this.title = titleArea.createEl('button', {
      cls: 'pfs-document-title',
      text: native.file.basename,
      attr: { 'aria-label': 'Rename PDF' },
    });
    setTooltip(this.title, 'Rename PDF');
    this.titleInput = titleArea.createEl('input', {
      cls: 'pfs-title-input',
      attr: { 'aria-label': 'PDF file name', spellcheck: 'false' },
    });
    this.titleInput.hidden = true;
    this.registerDomEvent(this.title, 'click', () => {
      this.title.hidden = true;
      this.titleInput.hidden = false;
      this.titleInput.value = this.file.basename;
      this.titleInput.focus();
      this.titleInput.select();
    });
    const cancelRename = () => {
      if (this.renaming) {
        return;
      }
      this.titleInput.hidden = true;
      this.title.hidden = false;
      this.titleInput.removeAttribute('aria-invalid');
    };
    this.registerDomEvent(this.titleInput, 'keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        void this.rename();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelRename();
        this.title.focus();
      }
    });
    this.registerDomEvent(this.titleInput, 'blur', cancelRename);
    this.registerEvent(
      app.vault.on('rename', (file) => {
        if (file === this.file) {
          this.updateTitle();
        }
      }),
    );
    this.previous = this.button(this.navigation, 'Previous page', 'chevron-up', () =>
      this.go(this.currentPage - 1),
    );
    this.pageInput = this.navigation.createEl('input', {
      type: 'number',
      cls: 'pfs-page-number',
      attr: { 'aria-label': 'Page', min: '1' },
    });
    this.pageInput.value = '1';
    this.registerDomEvent(this.pageInput, 'change', () => this.go(Number(this.pageInput.value)));
    this.registerDomEvent(this.pageInput, 'keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        this.go(Number(this.pageInput.value));
        this.scroller.focus();
      }
    });
    this.count = this.navigation.createSpan({ cls: 'pfs-page-count', text: '/ …' });
    this.next = this.button(this.navigation, 'Next page', 'chevron-down', () =>
      this.go(this.currentPage + 1),
    );
    this.navigation.createSpan({ cls: 'pfs-divider' });
    this.button(this.navigation, 'Zoom out', 'minus', () => this.zoom(-0.15));
    this.zoomButton = this.navigation.createEl('button', { cls: 'pfs-zoom', text: 'Fit width' });
    setTooltip(this.zoomButton, 'Fit width');
    this.registerDomEvent(this.zoomButton, 'click', () => {
      this.scale = 'width';
      this.layout();
    });
    this.button(this.navigation, 'Zoom in', 'plus', () => this.zoom(0.15));
    this.button(this.navigation, 'Rotate clockwise', 'rotate-cw', () => {
      this.rotation = (this.rotation + 90) % 360;
      this.layout();
    });
    this.button(this.navigation, 'Find in PDF', 'search', () => this.showSearch());
    this.tools = this.root.createDiv({ cls: 'pfs-tools-host' });
    this.toolbarSpacer = this.root.createDiv({ cls: 'pfs-toolbar-spacer' });
    this.toolbarSpacer.hidden = true;
    this.lineButton = this.button(
      doc.win.createDiv(),
      'Detect answer lines in PDF',
      'scan-line',
      () => {
        this.answerLineActions().run();
      },
    );
    this.lineButton.classList.remove('pfs-nav-button');
    this.lineButton.classList.add('pdf-form-studio-icon');
    this.searchRow = this.root.createDiv({ cls: 'pfs-search' });
    this.searchRow.hidden = true;
    this.search = this.searchRow.createEl('input', {
      type: 'search',
      attr: { placeholder: 'Find in PDF', 'aria-label': 'Find in PDF' },
    });
    this.searchStatus = this.searchRow.createSpan({ cls: 'pfs-search-status' });
    this.button(this.searchRow, 'Previous match', 'chevron-up', () => this.nextMatch(-1));
    this.button(this.searchRow, 'Next match', 'chevron-down', () => this.nextMatch(1));
    this.button(this.searchRow, 'Close search', 'x', () => {
      this.searchRow.hidden = true;
      this.search.value = '';
      this.searchGeneration++;
      this.highlight();
      this.scroller.focus();
      this.queueFloatingToolbar();
    });
    this.registerDomEvent(this.search, 'input', () => {
      void this.find().catch((error) => this.fail(error));
    });
    this.registerDomEvent(this.search, 'keydown', (event) => {
      event.stopPropagation();
      if (event.key === 'Enter') {
        event.preventDefault();
        this.nextMatch(event.shiftKey ? -1 : 1);
      }
      if (event.key === 'Escape') {
        this.searchRow.hidden = true;
        this.scroller.focus();
        this.queueFloatingToolbar();
      }
    });
    this.message = this.root.createDiv({
      cls: 'pfs-surface-message',
      text: 'Opening PDF…',
      attr: { role: 'status' },
    });
    this.scroller = this.root.createDiv({
      cls: 'pfs-pages',
      attr: { tabindex: '0', 'aria-label': 'PDF pages' },
    });
    labelOverlay(this.scroller, 'PDF pages');
    this.stack = this.scroller.createDiv({ cls: 'pfs-page-stack' });
    this.register(
      bindSurfaceInput(this.scroller, {
        zoom: (factor, x, y) => this.zoomAt(factor, x, y),
        interrupt: () => this.editor?.cancelInteractions(),
        verticalBounds: () => this.scrollBounds(),
      }),
    );
    // A previous hot-reloaded build can leave its own surface in this host.
    for (const child of [...native.element.children]) {
      if (child.classList.contains('pfs-surface')) {
        child.remove();
      }
    }
    native.element.append(this.root);
    // Hide native chrome synchronously, before session/PDF.js loading yields.
    native.element.classList.add('pfs-integrated');
    this.registerDomEvent(this.scroller, 'scroll', () => this.requestVisible(), { passive: true });
    this.registerDomEvent(doc, 'selectionchange', () => {
      this.syncTextLayerSelection();
      if (this.retainedSelection || this.selectedTextRange()) {
        this.requestVisible();
      }
    });
    this.registerDomEvent(doc, 'pointerdown', () => {
      this.selectingPointerDown = true;
    });
    this.registerDomEvent(doc, 'pointerup', () => {
      this.selectingPointerDown = false;
      this.resetAllTextSelections();
    });
    this.registerDomEvent(doc.defaultView!, 'blur', () => {
      this.selectingPointerDown = false;
      this.resetAllTextSelections();
    });
    this.registerDomEvent(doc, 'keyup', () => {
      if (!this.selectingPointerDown) {
        this.resetAllTextSelections();
      }
    });
    this.registerDomEvent(
      doc,
      'scroll',
      (event) => {
        // Internal PDF scrolling cannot move the document controls. Only their ancestors can.
        if (event.target instanceof doc.defaultView!.Node && event.target.contains(this.root)) {
          this.queueFloatingToolbar();
        }
      },
      true,
    );
    this.registerDomEvent(doc.defaultView!, 'resize', () => this.queueFloatingToolbar());
    this.registerDomEvent(
      doc.defaultView!,
      'keydown',
      (event) => {
        const target = event.target;
        if (
          !(target instanceof doc.defaultView!.Node) ||
          (!this.root.contains(target) && !this.floatingHost?.contains(target))
        ) {
          return;
        }
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
          event.preventDefault();
          event.stopPropagation();
          this.showSearch();
        }
      },
      true,
    );
    // Left/Right turn whole pages. Bubble phase: object nudging and typing handle the key first.
    this.registerDomEvent(
      doc,
      'pointerdown',
      (event) => {
        const target = event.target;
        this.pointerInside =
          target instanceof doc.defaultView!.Node &&
          (this.root.contains(target) || !!this.floatingHost?.contains(target));
      },
      true,
    );
    this.registerDomEvent(doc, 'keydown', (event) => {
      this.pageKey(event);
    });
    const resize = new doc.defaultView!.ResizeObserver(() => {
      this.layout();
      this.queueFloatingToolbar();
    });
    resize.observe(this.scroller);
    resize.observe(this.root);
    this.register(() => resize.disconnect());
    this.queueFloatingToolbar();
    void this.open().catch((error) => this.fail(error));
  }
  /** Whether this surface sits inside the given element (the active leaf). */
  isWithin(element: Element): boolean {
    return element.contains(this.root);
  }

  hasFocus(): boolean {
    return this.root.contains(this.root.ownerDocument.activeElement);
  }

  runAction(action: EditorAction, checking: boolean): boolean {
    return this.editor?.runAction(action, checking) ?? false;
  }

  get file(): TFile {
    return this.native.file;
  }
  private updateTitle(): void {
    this.title.textContent = this.file.basename;
    labelOverlay(this.root, `Edit ${this.file.name}`);
  }
  private async rename(): Promise<void> {
    if (this.renaming) {
      return;
    }
    try {
      const path = renamedPdfPath(this.file.path, this.titleInput.value);
      const existing = this.app.vault
        .getAllLoadedFiles()
        .find(
          (file) =>
            file.path.normalize('NFC').toLocaleLowerCase() ===
            path.normalize('NFC').toLocaleLowerCase(),
        );
      if (existing && existing !== this.file) {
        throw new Error('A file with that name already exists.');
      }
      this.renaming = true;
      this.titleInput.readOnly = true;
      await this.session?.save();
      if (path !== this.file.path) {
        await this.app.fileManager.renameFile(this.file, path);
      }
      this.updateTitle();
      this.titleInput.hidden = true;
      this.title.hidden = false;
      this.titleInput.removeAttribute('aria-invalid');
      this.message.textContent = '';
      this.message.classList.remove('is-error');
      this.title.focus();
    } catch (error) {
      this.titleInput.setAttribute('aria-invalid', 'true');
      this.message.textContent = error instanceof Error ? error.message : String(error);
      this.message.classList.add('is-error');
      this.titleInput.focus();
    } finally {
      this.renaming = false;
      this.titleInput.readOnly = false;
    }
  }
  matches(native: NativePdf): boolean {
    return this.file === native.file && this.native.element === native.element;
  }
  captureState(native?: NativePdf): ReturnType<TextEditor['captureState']> {
    return this.editor?.captureState(native);
  }
  refresh(): void {
    /* Session and ResizeObserver updates drive rendering, not discovery polls. */
  }
  private button(
    parent: HTMLElement,
    label: string,
    icon: string,
    action: () => void,
  ): HTMLButtonElement {
    const b = parent.createEl('button', {
      cls: 'clickable-icon pfs-nav-button',
      attr: { 'aria-label': label },
    });
    setIcon(b, icon);
    setTooltip(
      b,
      label,
      ['chevron-up', 'chevron-down', 'minus', 'plus', 'x'].includes(icon)
        ? { classes: ['pfs-overlay-tooltip'] }
        : {},
    );
    this.registerDomEvent(b, 'click', action);
    return b;
  }
  private fail(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.message.textContent = error instanceof Error ? error.message : String(error);
    this.message.classList.add('is-error');
    // Unsupported documents retain the native viewer, with a useful reason.
    if (!this.editor) {
      this.scroller.hidden = true;
      this.navigation.hidden = true;
      this.root.classList.add('pfs-fallback');
      this.native.element.classList.remove('pfs-integrated');
    }
  }
  private async open(): Promise<void> {
    const [session, raw] = await Promise.all([
      this.sessions.get(this.file),
      loadPdfJs() as Promise<unknown>,
    ]);
    if (this.closed) {
      return;
    }
    this.session = session;
    this.library = raw as Library;
    await this.loadDocument();
    if (this.closed) {
      return;
    }
    const surface: EditorSurface = {
      identity: this.native.identity,
      element: this.root,
      file: this.file,
      pages: () => this.entries.map((entry) => entry.native),
      editablePages: () => this.viewportEntries().map((entry) => entry.native),
      revealPage: (number) => this.go(number),
      toolbarHost: () => this.tools,
      answerLineButton: () => this.lineButton,
    };
    this.editor = this.addChild(new TextEditor(this.app, surface, this.sessions, this.state));
    this.register(session.subscribeRemovedField((field) => this.dismissRemovedAnswer(field)));
    this.register(
      session.subscribe(() => {
        this.refreshSuggestions();
        if (this.epoch !== session.renderEpoch) {
          void this.loadDocument().catch((error) => this.fail(error));
        }
      }),
    );
    this.layout();
    this.go(this.native.initialPage ?? 1);
    if (this.autoDetectOnOpen && this.sessions.preferences.autoDetectLines) {
      const limit = this.sessions.preferences.autoDetectPageLimit;
      if (this.entries.length > limit) {
        this.message.textContent = `Automatic answer-line detection skipped: ${this.entries.length} pages exceeds the ${limit}-page limit. Use the scan button beside the Text box tool to scan up to ${MAX_AUTO_DETECT_PAGES} pages at a time.`;
      } else {
        await this.detectLines();
      }
    }
  }
  /** Replace page shells only after loading succeeds, then release resources from the previous document. */
  private async loadDocument(): Promise<void> {
    this.cancelLineScan();
    this.clearSuggestions();
    const generation = ++this.generation;
    this.epoch = this.session!.renderEpoch;
    this.searchGeneration++;
    const bytes = await this.session!.renderBytes();
    if (this.closed || generation !== this.generation) {
      return;
    }
    const task = this.library!.getDocument({
      data: bytes,
      isEvalSupported: false,
      enableXfa: false,
      ownerDocument: this.root.ownerDocument,
    });
    this.loadingTasks.add(task);
    try {
      const pdf = await task.promise;
      if (this.closed || generation !== this.generation) {
        return;
      }
      const entries: PageEntry[] = [];
      const fragment = this.root.ownerDocument.win.createFragment();
      const snapshotPages = this.session!.snapshot.pages;
      const snapshotRotations = this.session!.snapshot.pageRotations;
      const canDefer = snapshotPages.length === pdf.numPages;
      const eagerPages = new Map<number, PDFPageProxy>();
      if (canDefer) {
        const initial = Math.max(
          1,
          Math.min(pdf.numPages, this.native.initialPage ?? this.currentPage),
        );
        const eagerNumbers = initial === 1 ? [1] : [1, initial];
        const loaded = await Promise.all(
          eagerNumbers.map(async (number) => [number, await pdf.getPage(number)] as const),
        );
        if (this.closed || generation !== this.generation) {
          return;
        }
        for (const [number, page] of loaded) {
          eagerPages.set(number, page);
        }
      }
      const createShell = (
        number: number,
        page: PDFPageProxy | undefined,
        viewBox?: Rect,
        baseRotation?: number,
      ): PageEntry => {
        const div = this.root.ownerDocument.win.createDiv();
        div.className = 'pfs-page';
        labelOverlay(div, `Page ${number}`);
        const canvas = div.createEl('canvas', {
          cls: 'pfs-page-canvas',
          attr: { 'aria-hidden': 'true' },
        });
        const text = div.createDiv({ cls: 'textLayer pfs-text-layer' });
        text.addEventListener('mousedown', (event) => {
          if (!event.defaultPrevented && this.textLayerEnds.has(text)) {
            text.classList.add('selecting');
          }
        });
        const links = div.createDiv({ cls: 'pfs-links' });
        const rotation = page ? page.rotate : normalizeRotation(baseRotation ?? 0);
        const viewport = page
          ? page.getViewport({ scale: 1 })
          : createPageViewport(viewBox ?? [0, 0, 612, 792], 1, rotation);
        const entry: PageEntry = {
          native: { div, viewport, number },
          page,
          hasRealViewport: !!page,
          viewBox,
          baseRotation: rotation,
          canvas,
          text,
          links,
          version: 0,
          painted: -1,
          released: true,
        };
        // Measure only when a snapped marker gesture starts, never during ordinary scrolling.
        entry.native.getTextWords = () =>
          this.closed || entry.released || entry.textReady !== entry.version
            ? []
            : (entry.textWords ??= measureTextWords(entry.text, entry.native));
        return entry;
      };
      if (canDefer) {
        // Populate all page shells immediately from snapshot metadata; individual PDF.js
        // pages load lazily on first paint, search, or line scan.
        for (let number = 1; number <= pdf.numPages; number++) {
          const entry = createShell(
            number,
            eagerPages.get(number),
            snapshotPages[number - 1],
            snapshotRotations?.[number - 1],
          );
          entries.push(entry);
          fragment.append(entry.native.div);
        }
      } else {
        for (let start = 1; start <= pdf.numPages; start += 16) {
          const end = Math.min(pdf.numPages, start + 15);
          const batch = await Promise.all(
            Array.from({ length: end - start + 1 }, (_, offset) => pdf.getPage(start + offset)),
          );
          if (this.closed || generation !== this.generation) {
            return;
          }
          batch.forEach((page, offset) => {
            const entry = createShell(start + offset, page);
            entries.push(entry);
            fragment.append(entry.native.div);
          });
          if (end < pdf.numPages) {
            this.message.textContent = `Preparing PDF pages ${end} of ${pdf.numPages}…`;
          }
        }
      }
      this.pendingRenders.clear();
      this.editableKey = '';
      for (const entry of this.entries) {
        this.releasePage(entry);
      }
      const oldTask = this.task;
      this.task = task;
      this.pdf = pdf;
      this.entries = entries;
      this.paintedEntries.clear();
      this.stack.replaceChildren(fragment);
      if (oldTask) {
        void oldTask.destroy().catch(() => {});
      }
      this.count.textContent = `/ ${pdf.numPages}`;
      this.pageInput.max = String(pdf.numPages);
      this.message.textContent = '';
      this.layout();
    } finally {
      this.loadingTasks.delete(task);
      if (this.task !== task) {
        await task.destroy().catch(() => {});
      }
    }
  }
  /** Rebuild page viewports while retaining the current page-relative vertical position. */
  private layout(): void {
    if (this.closed || !this.entries.length || this.scroller.clientWidth < 20) {
      return;
    }
    const old = this.entries[this.currentPage - 1];
    const fraction = old
      ? (this.scroller.scrollTop - old.native.div.offsetTop) / old.native.viewport.height
      : 0;
    const width = Math.max(120, this.scroller.clientWidth - 32);
    if (this.native.element.matches('.pdf-embed') && !this.native.embedHeight) {
      const first = this.entries[0]!;
      const page = entryViewport(first, 1, entryRotation(first, this.rotation));
      // Let the note scroll past a complete page. Zooming inside the preview
      // must not keep growing the note, and explicit #height remains respected.
      const pageHeight = page.height * Math.min(2, width / page.width);
      const chrome = this.root.offsetHeight - this.scroller.offsetHeight;
      const height = `${Math.ceil(pageHeight + 32 + chrome + 2)}px`;
      this.setEmbedHeight(height);
    }
    let changed = false;
    for (const entry of this.entries) {
      const rotation = entryRotation(entry, this.rotation);
      const base = entryViewport(entry, 1, rotation);
      const scale = this.scale === 'width' ? Math.min(2, width / base.width) : this.scale;
      const viewport = entryViewport(entry, scale, base.rotation);
      if (
        entry.version &&
        (!entry.page || entry.hasRealViewport) &&
        entry.native.viewport.width === viewport.width &&
        entry.native.viewport.height === viewport.height &&
        entry.native.viewport.rotation === viewport.rotation
      ) {
        continue;
      }
      changed = true;
      entry.version++;
      entry.textReady = undefined;
      entry.textWords = undefined;
      entry.rendering?.cancel();
      entry.textTask?.cancel();
      entry.native.viewport = viewport;
      entry.hasRealViewport = !!entry.page;
      Object.assign(entry.native.div.style, {
        width: `${viewport.width}px`,
        height: `${viewport.height}px`,
      });
      entry.native.div.style.setProperty('--scale-factor', String(scale));
      entry.native.div.style.setProperty('--total-scale-factor', String(scale));
    }
    const removedPanSpace = this.scale === 'width' && this.panSpace;
    if (this.scale === 'width') {
      this.panSpace = false;
    }
    // Sideways room for anchored zooming only while pages are wider than the view;
    // narrower pages stay centred instead of drifting into one side of the margin.
    const panWidth = this.panSpace
      ? zoomPanWidth(
          Math.max(...this.entries.map((entry) => entry.native.viewport.width + 32)),
          this.scroller.clientWidth,
        )
      : undefined;
    if (panWidth) {
      this.stack.style.minWidth = `${panWidth}px`;
    } else {
      this.stack.style.removeProperty('min-width');
    }
    if (this.panSpace) {
      // Room above and below lets a page shorter than the view keep the pointer anchor.
      this.stack.style.paddingTop =
        this.stack.style.paddingBottom = `${16 + this.scroller.clientHeight}px`;
    } else {
      this.stack.style.removeProperty('padding-top');
      this.stack.style.removeProperty('padding-bottom');
    }
    if (changed) {
      if (this.selectedTextRange()) {
        this.root.ownerDocument.getSelection()?.removeAllRanges();
      }
      this.editor?.refresh();
    }
    if (old && (changed || removedPanSpace)) {
      this.scroller.scrollTop = old.native.div.offsetTop + fraction * old.native.viewport.height;
    }
    this.zoomButton.textContent =
      this.scale === 'width' ? 'Fit width' : `${Math.round(this.scale * 100)}%`;
    this.refreshSuggestions();
    this.requestVisible();
    this.queueFloatingToolbar();
  }
  private queueFloatingToolbar(): void {
    if (this.floatingFrame !== undefined || this.closed) {
      return;
    }
    this.floatingFrame = this.root.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.floatingFrame = undefined;
      this.updateFloatingToolbar();
    });
  }
  private updateFloatingToolbar(): void {
    const win = this.root.ownerDocument.defaultView!;
    const restore = () => {
      if (this.floatingExitTimer !== undefined) {
        win.clearTimeout(this.floatingExitTimer);
      }
      this.floatingExitTimer = undefined;
      if (this.floatingHost) {
        this.root.insertBefore(this.navigation, this.toolbarSpacer);
        this.root.insertBefore(this.tools, this.toolbarSpacer);
        this.root.insertBefore(this.searchRow, this.message);
        this.floatingHost.remove();
        this.floatingHost = undefined;
      }
      this.root.classList.remove('is-floating-toolbar');
      this.toolbarSpacer.hidden = true;
    };
    if (!this.root.isConnected || !this.sessions.preferences.floatingToolbar) {
      restore();
      return;
    }
    const hide = () => {
      if (!this.floatingHost) {
        return;
      }
      if (win.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        restore();
        return;
      }
      this.floatingHost.classList.remove('is-visible');
      if (this.floatingExitTimer === undefined) {
        this.floatingExitTimer = win.setTimeout(() => {
          this.floatingExitTimer = undefined;
          if (!this.floatingHost?.classList.contains('is-visible')) {
            restore();
          }
        }, FLOAT_EXIT_MS);
      }
    };
    let clip = { top: 0, bottom: win.innerHeight, left: 0, right: win.innerWidth };
    // Dock to the pane's visible content, not an embed wrapper or a note
    // scroller whose top can sit well below the actual top of the pane.
    const pane = this.native.element.closest<HTMLElement>('.view-content');
    if (pane) {
      const bounds = pane.getBoundingClientRect();
      clip = {
        top: Math.max(clip.top, bounds.top),
        bottom: Math.min(clip.bottom, bounds.bottom),
        left: Math.max(clip.left, bounds.left),
        right: Math.min(clip.right, bounds.right),
      };
    } else {
      const noteScroller = this.native.element.closest<HTMLElement>(
        '.cm-scroller, .markdown-preview-view',
      );
      for (
        let parent = noteScroller ?? this.native.element.parentElement;
        parent;
        parent = parent.parentElement
      ) {
        const overflow = win.getComputedStyle(parent).overflowY;
        if (!/(auto|scroll|overlay)/.test(overflow) || parent.scrollHeight <= parent.clientHeight) {
          continue;
        }
        const bounds = parent.getBoundingClientRect();
        clip = {
          top: Math.max(clip.top, bounds.top),
          bottom: Math.min(clip.bottom, bounds.bottom),
          left: Math.max(clip.left, bounds.left),
          right: Math.min(clip.right, bounds.right),
        };
        break;
      }
    }
    const rect = this.root.getBoundingClientRect();
    const top = clip.top;
    const height =
      this.navigation.offsetHeight +
      this.tools.offsetHeight +
      (this.searchRow.hidden ? 0 : this.searchRow.offsetHeight);
    const offset = this.sessions.preferences.toolbarTopOffset;
    const left = Math.max(rect.left, clip.left);
    const right = Math.min(rect.right, clip.right);
    // Keep the document controls and editing tools together once their
    // natural position reaches the top of the note.
    // A small scroll buffer prevents a one-pixel reversal from repeatedly
    // starting and cancelling the fade at the note's top edge.
    const navThreshold =
      clip.top + (this.floatingHost ? FLOAT_SCROLL_BUFFER : -FLOAT_SCROLL_BUFFER);
    if (
      rect.top >= navThreshold ||
      rect.bottom <= top + offset + height ||
      clip.bottom <= top + offset + height ||
      right - left < 200 ||
      height < 20
    ) {
      hide();
      return;
    }
    this.toolbarSpacer.hidden = false;
    this.toolbarSpacer.style.height = `${height}px`;
    this.root.classList.add('is-floating-toolbar');
    if (this.floatingExitTimer !== undefined) {
      win.clearTimeout(this.floatingExitTimer);
      this.floatingExitTimer = undefined;
    }
    const entering = !this.floatingHost;
    if (!this.floatingHost) {
      this.floatingHost = this.root.ownerDocument.win.createDiv();
      this.floatingHost.className = 'pfs-floating-toolbar';
      this.floatingHost.append(this.navigation, this.tools, this.searchRow);
      this.root.ownerDocument.body.append(this.floatingHost);
    }
    Object.assign(this.floatingHost.style, {
      top: `${top}px`,
      left: `${left}px`,
      width: `${right - left}px`,
      paddingTop: `${offset}px`,
    });
    if (entering) {
      void this.floatingHost.offsetWidth;
    }
    this.floatingHost.classList.add('is-visible');
  }
  /** Zoom buttons: zoom about the centre of the view, so what is in the middle stays there. */
  private zoom(delta: number): void {
    const current =
      typeof this.scale === 'number'
        ? this.scale
        : (this.entries[this.currentPage - 1]?.native.viewport.scale ?? 1);
    const next = Math.max(0.35, Math.min(3, current + delta));
    const box = this.scroller.getBoundingClientRect();
    if (!box.width || !box.height || !current) {
      this.scale = next;
      this.layout();
      return;
    }
    this.zoomAt(next / current, box.left + box.width / 2, box.top + box.height / 2);
  }
  /** Zoom within the existing bounds and keep the pointer's PDF point fixed using scrollable margins. */
  private zoomAt(factor: number, x: number, y: number): void {
    if (this.closed || !Number.isFinite(factor) || factor <= 0 || !this.entries.length) {
      return;
    }
    const entry = this.entries.reduce((best, candidate) => {
      const distance = (item: PageEntry) => {
        const r = item.native.div.getBoundingClientRect();
        return Math.max(r.top - y, y - r.bottom, 0);
      };
      return distance(candidate) < distance(best) ? candidate : best;
    });
    const before = entry.native.div.getBoundingClientRect();
    if (!before.width || !before.height) {
      return;
    }
    const point = entry.native.viewport.convertToPdfPoint(
      ((x - before.left) * entry.native.viewport.width) / before.width,
      ((y - before.top) * entry.native.viewport.height) / before.height,
    );
    const scale = Math.max(0.35, Math.min(3, entry.native.viewport.scale * factor));
    if (scale === entry.native.viewport.scale) {
      return;
    }
    this.panSpace = true;
    this.scale = scale;
    this.layout();
    const after = entry.native.div.getBoundingClientRect();
    const viewport = entry.native.viewport;
    const projected = viewport.convertToViewportRectangle([
      point[0]!,
      point[1]!,
      point[0]!,
      point[1]!,
    ]);
    const hostScale = this.scroller.offsetWidth
      ? this.scroller.getBoundingClientRect().width / this.scroller.offsetWidth
      : 1;
    this.scroller.scrollLeft +=
      (after.left + (projected[0]! * after.width) / viewport.width - x) / hostScale;
    this.scroller.scrollTop +=
      (after.top + (projected[1]! * after.height) / viewport.height - y) / hostScale;
    this.requestVisible();
  }
  /** Exclude gesture anchor margins from the PDF range consumed by ordinary vertical wheel input. */
  private scrollBounds(): [number, number] | undefined {
    if (!this.panSpace || !this.entries.length) {
      return;
    }
    const first = this.entries[0]!.native.div.offsetTop - 16;
    const last = this.entries.at(-1)!;
    // Zoom's anchor margins must never trap ordinary wheel input in blank space.
    return [
      first,
      Math.max(
        first,
        last.native.div.offsetTop + last.native.viewport.height + 16 - this.scroller.clientHeight,
      ),
    ];
  }
  private requestVisible(): void {
    if (this.frame !== undefined || this.closed) {
      return;
    }
    this.frame = this.root.ownerDocument.defaultView!.requestAnimationFrame(() => {
      this.frame = undefined;
      this.paintVisible();
    });
  }
  /** Refresh the viewport queue and counter, retaining offscreen resources only for printed-text selection. */
  private paintVisible(): void {
    const width = this.scroller.clientWidth;
    const height = this.scroller.clientHeight;
    if (!width || !height) {
      return;
    }
    const top = this.scroller.scrollTop;
    const bottom = top + height;
    /** Return whether the page lies entirely outside the viewport and its 600-pixel prefetch margin. */
    const outside = (entry: PageEntry): boolean =>
      entry.native.div.offsetTop + entry.native.div.offsetHeight < top - 600 ||
      entry.native.div.offsetTop > bottom + 600;
    const selection = this.selectedTextRange();
    this.retainedSelection = false;
    /** Empty shells must not retain a bitmap merely because the selection crosses their page. */
    const selected = (entry: PageEntry): boolean =>
      !!selection && entry.text.hasChildNodes() && selection.intersectsNode(entry.text);
    if (this.activeRender && outside(this.activeRender) && !selected(this.activeRender)) {
      this.releasePage(this.activeRender);
    }
    for (const entry of this.paintedEntries) {
      if (outside(entry)) {
        if (selected(entry)) {
          this.retainedSelection = true;
        } else {
          this.releasePage(entry);
        }
      }
    }
    for (const [entry, version] of this.pendingRenders) {
      if (entry.queued === version) {
        entry.queued = undefined;
      }
    }
    this.pendingRenders.clear();
    const nearby = this.viewportEntries();
    const previousPage = this.currentPage;
    let visibleHeight = 0;
    const priority: { entry: PageEntry; visible: number; distance: number }[] = [];
    for (const entry of nearby) {
      const div = entry.native.div;
      const visible = Math.max(
        0,
        Math.min(div.offsetTop + div.offsetHeight, bottom) - Math.max(div.offsetTop, top),
      );
      if (
        visible > visibleHeight ||
        (visible > 0 && visible === visibleHeight && entry.native.number === this.currentPage)
      ) {
        visibleHeight = visible;
        this.currentPage = entry.native.number;
      }
      priority.push({
        entry,
        visible,
        distance: Math.abs(div.offsetTop + div.offsetHeight / 2 - (top + bottom) / 2),
      });
    }
    // Replace stale destinations, and always paint a visible page before the prefetch margin.
    for (const { entry } of priority.sort(
      (a, b) => b.visible - a.visible || a.distance - b.distance,
    )) {
      if (entry.painted === entry.version || entry.queued === entry.version) {
        continue;
      }
      const version = entry.version;
      entry.queued = version;
      this.pendingRenders.set(entry, version);
    }
    this.drainRenders();
    const editableKey = nearby.map((entry) => entry.native.number).join(',');
    if (editableKey !== this.editableKey) {
      this.editableKey = editableKey;
      this.editor?.refresh();
    }
    if (this.pageInput.ownerDocument.activeElement !== this.pageInput) {
      this.pageInput.value = String(this.currentPage);
    }
    this.previous.disabled = this.currentPage === 1;
    this.next.disabled = this.currentPage === this.entries.length;
    if (this.currentPage !== previousPage) {
      this.updateLineButton();
    }
  }
  /** Keep native copying across PDF pages intact, without retaining pages for note or input selections. */
  private selectedTextRange(): Range | undefined {
    const selection = this.root.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || !selection.rangeCount) {
      return;
    }
    /** Another viewer or a note owns its own selection and must not be cleared during this viewer's layout. */
    const inText = (node: Node | null) =>
      node &&
      this.root.contains(node) &&
      (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest('.pfs-text-layer');
    if (inText(selection.anchorNode) || inText(selection.focusNode)) {
      return selection.getRangeAt(0);
    }
    return undefined;
  }
  /** Reset one text layer's endOfContent sentinel to its resting position at the end of the layer. */
  private resetTextSelection(textLayer: HTMLElement, end: HTMLElement): void {
    if (end.parentNode !== textLayer || textLayer.lastChild !== end) {
      textLayer.append(end);
    }
    end.style.removeProperty('width');
    end.style.removeProperty('height');
    textLayer.classList.remove('selecting');
  }
  /** Reset all rendered text layers' endOfContent sentinels when a drag selection ends. */
  private resetAllTextSelections(): void {
    if (!this.textLayerEnds) {
      return;
    }
    for (const [textLayer, end] of this.textLayerEnds) {
      this.resetTextSelection(textLayer, end);
    }
    this.prevSelectionRange = undefined;
  }
  /**
   * Mirror PDF.js TextLayerBuilder's Chromium selection stabilizer: keep `.endOfContent`
   * adjacent to the moving selection boundary so dragging over empty space between
   * absolutely positioned text spans does not snap the selection to the end of the page.
   */
  private syncTextLayerSelection(): void {
    if (!this.textLayerEnds?.size) {
      return;
    }
    const doc = this.root.ownerDocument;
    const win = doc.defaultView;
    const selection = doc.getSelection();
    if (!win || !selection || selection.rangeCount === 0) {
      this.resetAllTextSelections();
      return;
    }
    const activeLayers = new Set<HTMLElement>();
    for (let i = 0; i < selection.rangeCount; i++) {
      const range = selection.getRangeAt(i);
      for (const textLayer of this.textLayerEnds.keys()) {
        if (!activeLayers.has(textLayer) && range.intersectsNode(textLayer)) {
          activeLayers.add(textLayer);
        }
      }
    }
    for (const [textLayer, end] of this.textLayerEnds) {
      if (activeLayers.has(textLayer)) {
        textLayer.classList.add('selecting');
      } else {
        this.resetTextSelection(textLayer, end);
      }
    }
    if (!activeLayers.size) {
      this.prevSelectionRange = undefined;
      return;
    }
    const range = selection.getRangeAt(0);
    let modifyStart = false;
    if (this.prevSelectionRange && win.Range) {
      try {
        modifyStart =
          range.compareBoundaryPoints(win.Range.END_TO_END, this.prevSelectionRange) === 0 ||
          range.compareBoundaryPoints(win.Range.START_TO_END, this.prevSelectionRange) === 0;
      } catch {
        modifyStart = false;
      }
    }
    let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
    if (anchor?.nodeType === 3) {
      anchor = anchor.parentNode;
    }
    const parentTextLayer =
      anchor instanceof win.Element
        ? anchor.closest<HTMLElement>('.pfs-text-layer')
        : anchor?.parentElement?.closest<HTMLElement>('.pfs-text-layer');
    const endDiv = parentTextLayer ? this.textLayerEnds.get(parentTextLayer) : undefined;
    if (!parentTextLayer || !endDiv) {
      this.prevSelectionRange = range.cloneRange();
      return;
    }
    if (!modifyStart && range.endOffset === 0) {
      let node: Node | null = anchor;
      do {
        while (node && node !== parentTextLayer && !node.previousSibling) {
          node = node.parentNode;
        }
        node = node && node !== parentTextLayer ? node.previousSibling : null;
      } while (node && !node.childNodes.length);
      if (node && parentTextLayer.contains(node)) {
        anchor = node;
      }
    }
    if (
      anchor &&
      anchor !== parentTextLayer &&
      anchor !== endDiv &&
      anchor.parentElement &&
      parentTextLayer.contains(anchor.parentElement)
    ) {
      endDiv.style.width = parentTextLayer.style.width || `${parentTextLayer.clientWidth}px`;
      endDiv.style.height = parentTextLayer.style.height || `${parentTextLayer.clientHeight}px`;
      anchor.parentElement.insertBefore(endDiv, modifyStart ? anchor : anchor.nextSibling);
    }
    this.prevSelectionRange = range.cloneRange();
  }
  /** Locate only page shells intersecting the viewport and its fixed prefetch margin. */
  private viewportEntries(): PageEntry[] {
    if (!this.scroller.clientWidth || !this.scroller.clientHeight) {
      return [];
    }
    const top = this.scroller.scrollTop - 600;
    const bottom = this.scroller.scrollTop + this.scroller.clientHeight + 600;
    let low = 0;
    let high = this.entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const div = this.entries[middle]!.native.div;
      if (div.offsetTop + div.offsetHeight < top) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const nearby: PageEntry[] = [];
    for (
      let index = low;
      index < this.entries.length && this.entries[index]!.native.div.offsetTop <= bottom;
      index++
    ) {
      nearby.push(this.entries[index]!);
    }
    return nearby;
  }
  /** Drain a replaceable viewport queue; rapid scrolling never accumulates a chain of stale page jobs. */
  private drainRenders(): void {
    if (this.drainingRenders || !this.pendingRenders.size || this.closed) {
      return;
    }
    this.drainingRenders = true;
    this.renderQueue = this.renderQueue
      .catch(() => {})
      .then(async () => {
        while (!this.closed && this.pendingRenders.size) {
          const [entry, version] = this.pendingRenders.entries().next().value!;
          this.pendingRenders.delete(entry);
          try {
            if (
              version !== entry.version ||
              !entry.native.div.isConnected ||
              !this.nearViewport(entry)
            ) {
              continue;
            }
            await this.paint(entry, version);
          } catch (error) {
            if (
              !this.closed &&
              version === entry.version &&
              !(error instanceof Error && error.name === 'RenderingCancelledException')
            ) {
              entry.painted = -1;
              this.fail(error);
            }
          } finally {
            if (entry.queued === version) {
              entry.queued = undefined;
            }
          }
        }
      })
      .finally(() => {
        this.drainingRenders = false;
        if (this.pendingRenders.size && !this.closed) {
          this.requestVisible();
        }
      });
  }
  /** Cancel stale work and release raster, text and page resources without removing document geometry. */
  private releasePage(entry: PageEntry): void {
    if (entry.released && !entry.rendering && !entry.textTask) {
      return;
    }
    entry.released = true;
    entry.version++;
    entry.textReady = undefined;
    entry.textWords = undefined;
    const rendering = entry.rendering;
    entry.rendering = undefined;
    rendering?.cancel();
    entry.textTask?.cancel();
    entry.textTask = undefined;
    entry.canvas.width = entry.canvas.height = 0;
    entry.painted = -1;
    this.textLayerEnds?.delete(entry.text);
    entry.text.classList.remove('selecting');
    entry.text.replaceChildren();
    entry.links.replaceChildren();
    this.paintedEntries.delete(entry);
    entry.page?.cleanup();
  }
  /** Load the PDF.js page proxy on demand and reconcile layout if its real viewport differs. */
  private async ensurePage(entry: PageEntry): Promise<PDFPageProxy | undefined> {
    if (entry.page) {
      return entry.page;
    }
    const pdf = this.pdf;
    const generation = this.generation;
    if (!pdf || this.closed) {
      return undefined;
    }
    const pending = (entry.pagePromise ??= pdf.getPage(entry.native.number));
    let page: PDFPageProxy;
    try {
      page = await pending;
    } finally {
      if (entry.pagePromise === pending) {
        entry.pagePromise = undefined;
      }
    }
    if (this.closed || this.pdf !== pdf || this.generation !== generation) {
      return undefined;
    }
    entry.page = page;
    const real = page.getViewport({
      scale: entry.native.viewport.scale,
      rotation: entryRotation(entry, this.rotation),
    });
    const estOrigin = entry.native.viewport.convertToPdfPoint(0, 0);
    const realOrigin = real.convertToPdfPoint(0, 0);
    if (
      Math.abs(real.width - entry.native.viewport.width) > 0.5 ||
      Math.abs(real.height - entry.native.viewport.height) > 0.5 ||
      real.rotation !== entry.native.viewport.rotation ||
      Math.abs((realOrigin[0] ?? 0) - (estOrigin[0] ?? 0)) > 0.5 ||
      Math.abs((realOrigin[1] ?? 0) - (estOrigin[1] ?? 0)) > 0.5
    ) {
      entry.hasRealViewport = false;
      this.layout();
    } else {
      entry.native.viewport = real;
      entry.hasRealViewport = true;
    }
    return page;
  }
  /** Apply the same fixed prefetch margin when admitting work and checking asynchronous render results. */
  private nearViewport(entry: PageEntry): boolean {
    const top = this.scroller.scrollTop;
    const div = entry.native.div;
    return (
      this.scroller.clientWidth > 0 &&
      this.scroller.clientHeight > 0 &&
      div.offsetTop + div.offsetHeight >= top - 600 &&
      div.offsetTop <= top + this.scroller.clientHeight + 600
    );
  }
  /** Swap a completed raster once, then render cancellable text and links without a second full-size bitmap copy. */
  private async paint(entry: PageEntry, version: number): Promise<void> {
    let page = entry.page;
    if (!page) {
      page = await this.ensurePage(entry);
      if (
        !page ||
        this.closed ||
        version !== entry.version ||
        !entry.native.div.isConnected ||
        !this.nearViewport(entry)
      ) {
        return;
      }
    }
    const doc = this.root.ownerDocument;
    const viewport = page.getViewport({
      scale: entry.native.viewport.scale,
      rotation: entry.native.viewport.rotation,
    });
    // Cap raster memory; geometry and PDF output retain full precision.
    const ratio = Math.min(
      doc.defaultView!.devicePixelRatio,
      2,
      Math.sqrt(10_000_000 / (viewport.width * viewport.height)),
    );
    const canvas = doc.win.createEl('canvas');
    canvas.className = 'pfs-page-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    let committed = false;
    this.activeRender = entry;
    try {
      const task = (entry.rendering = page.render({
        canvasContext: canvas.getContext('2d')!,
        viewport,
        annotationMode: 1,
        transform: [ratio, 0, 0, ratio, 0, 0],
      }));
      try {
        await task.promise;
      } finally {
        if (entry.rendering === task) {
          entry.rendering = undefined;
        }
      }
      if (
        this.closed ||
        version !== entry.version ||
        !entry.native.div.isConnected ||
        !this.nearViewport(entry)
      ) {
        return;
      }
      entry.canvas.replaceWith(canvas);
      entry.canvas.width = entry.canvas.height = 0;
      entry.canvas = canvas;
      committed = true;
      entry.released = false;
      this.paintedEntries.add(entry);
      entry.textReady = undefined;
      entry.textWords = undefined;
      this.textLayerEnds?.delete(entry.text);
      entry.text.classList.remove('selecting');
      entry.text.replaceChildren();
      entry.textTask = new this.library!.TextLayer({
        container: entry.text,
        viewport,
        textContentSource: page.streamTextContent(),
      });
      await entry.textTask.render();
      if (
        this.closed ||
        version !== entry.version ||
        (!this.nearViewport(entry) && !this.selectedTextRange()?.intersectsNode(entry.text))
      ) {
        return;
      }
      const endOfContent = doc.win.createDiv({ cls: 'endOfContent' });
      entry.text.append(endOfContent);
      (this.textLayerEnds ??= new Map()).set(entry.text, endOfContent);
      entry.textReady = version;
      this.highlight(entry);
      entry.links.replaceChildren();
      const annotations = await page.getAnnotations();
      if (
        this.closed ||
        version !== entry.version ||
        (!this.nearViewport(entry) && !this.selectedTextRange()?.intersectsNode(entry.text))
      ) {
        return;
      }
      for (const annotation of annotations as {
        subtype: string;
        rect: number[];
        url?: string;
        dest?: string | unknown[];
      }[]) {
        if (annotation.subtype !== 'Link') {
          continue;
        }
        let p: Rect;
        try {
          p = pdfRectangle(viewport.convertToViewportRectangle(annotation.rect));
        } catch {
          continue;
        } // A damaged link must not prevent the rest of the page from rendering.
        const link = entry.links.createEl('a', {
          cls: 'pfs-pdf-link',
          attr: { 'aria-label': annotation.url ?? 'Go to linked page', tabindex: '0' },
        });
        Object.assign(link.style, {
          left: `${Math.min(p[0], p[2])}px`,
          top: `${Math.min(p[1], p[3])}px`,
          width: `${Math.abs(p[2] - p[0])}px`,
          height: `${Math.abs(p[3] - p[1])}px`,
        });
        if (annotation.url && /^(https?:|mailto:)/i.test(annotation.url)) {
          link.href = annotation.url;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        } else if (annotation.dest) {
          link.href = '#';
          link.onclick = (event) => {
            event.preventDefault();
            void this.destination(annotation.dest!).catch((error) => this.fail(error));
          };
        }
      }
      entry.painted = version;
    } finally {
      if (!committed) {
        canvas.width = canvas.height = 0;
      }
      if (this.activeRender === entry) {
        this.activeRender = undefined;
      }
      if (!this.closed && !this.nearViewport(entry)) {
        page.cleanup();
      }
    }
  }
  private clearSuggestions(targets: PageEntry[] = this.entries): void {
    for (const entry of targets) {
      entry.suggestions?.remove();
      entry.suggestions = undefined;
      entry.candidates = undefined;
      this.scannedEntries.delete(entry);
    }
    this.refreshSuggestions();
    this.updateLineButton();
  }
  private overlapsField(page: number, rect: Rect): boolean {
    return !!this.session?.snapshot.fields.some((field) =>
      field.widgets.some(
        (widget) =>
          widget.page === page &&
          rect[0] < widget.rect[2] &&
          rect[2] > widget.rect[0] &&
          rect[1] < widget.rect[3] &&
          rect[3] > widget.rect[1],
      ),
    );
  }
  private lineKey(page: number, rect: Rect): string {
    return `${page}:${JSON.stringify(rect)}`;
  }
  private dismissRemovedAnswer(field: TextField): void {
    for (const entry of this.scannedEntries) {
      for (const rect of entry.candidates ?? []) {
        if (
          field.widgets.some(
            (widget) =>
              widget.page === entry.native.number &&
              rect[0] < widget.rect[2] &&
              rect[2] > widget.rect[0] &&
              rect[1] < widget.rect[3] &&
              rect[3] > widget.rect[1],
          )
        ) {
          this.dismissedLines.add(this.lineKey(entry.native.number, rect));
        }
      }
    }
  }
  private refreshSuggestions(page?: PageEntry): void {
    this.editor?.setAnswerLines(
      [...this.scannedEntries].flatMap((entry) =>
        (entry.candidates ?? [])
          .filter((rect) => !this.dismissedLines.has(this.lineKey(entry.native.number, rect)))
          .map((rect) => ({ page: entry.native.number, rect })),
      ),
    );
    for (const entry of page ? [page] : this.scannedEntries) {
      if (!entry.suggestions || !entry.candidates) {
        continue;
      }
      const buttons = new Map(
        [...entry.suggestions.querySelectorAll<HTMLButtonElement>('button')].map((button) => [
          button.dataset.rect!,
          button,
        ]),
      );
      for (const rect of entry.candidates) {
        if (
          this.overlapsField(entry.native.number, rect) ||
          this.dismissedLines.has(this.lineKey(entry.native.number, rect))
        ) {
          continue;
        }
        const p = entry.native.viewport.convertToViewportRectangle(rect);
        const v = entry.native.viewport;
        const key = JSON.stringify(rect);
        const button =
          buttons.get(key) ??
          entry.suggestions.createEl('button', { cls: 'pfs-answer-suggestion' });
        labelOverlay(button, 'Fill detected answer line');
        button.dataset.rect = key;
        buttons.delete(key);
        Object.assign(button.style, {
          left: `${(Math.min(p[0]!, p[2]!) / v.width) * 100}%`,
          top: `${(Math.min(p[1]!, p[3]!) / v.height) * 100}%`,
          width: `${(Math.abs(p[2]! - p[0]!) / v.width) * 100}%`,
          height: `${(Math.abs(p[3]! - p[1]!) / v.height) * 100}%`,
        });
        button.disabled = !!this.session?.replacing || this.session?.status === 'conflict';
        button.onclick = () => {
          if (!this.overlapsField(entry.native.number, rect)) {
            this.editor?.addSuggestedField(entry.native.number, rect);
          }
          this.refreshSuggestions();
        };
      }
      for (const button of buttons.values()) {
        button.remove();
      }
    }
  }
  private cancelLineScan(): void {
    const scan = this.lineScan;
    this.lineScan = undefined;
    scan?.task?.cancel();
    this.updateLineButton();
  }
  private answerLineActions(): { title: string; run(): void } {
    const start = this.entries.length <= MAX_AUTO_DETECT_PAGES ? 0 : this.currentPage - 1;
    const end = Math.min(this.entries.length, start + MAX_AUTO_DETECT_PAGES);
    const targets = this.entries.slice(start, end);
    const hideRange =
      targets.length > 0 && targets.every((entry) => entry.candidates !== undefined);
    const title = this.lineScan
      ? 'Cancel answer-line scan'
      : hideRange
        ? 'Clear line scan on these pages'
        : start === 0 && end === this.entries.length
          ? 'Detect answer lines in PDF'
          : `Detect answer lines on pages ${start + 1}–${end}`;
    return {
      title,
      run: () => {
        void this.detectLines(targets).catch((error) => this.fail(error));
      },
    };
  }
  private updateLineButton(): void {
    if (!this.lineButton) {
      return;
    }
    const title = this.answerLineActions().title;
    setTooltip(this.lineButton, title);
    this.lineButton.setAttribute('aria-label', title);
    this.lineButton.setAttribute('aria-busy', this.lineScan ? 'true' : 'false');
    this.lineButton.setAttribute(
      'aria-pressed',
      this.lineScan || this.scannedEntries.size > 0 ? 'true' : 'false',
    );
  }
  private scanCurrent(scan: LineScan): boolean {
    return !this.closed && this.lineScan === scan && scan.generation === this.generation;
  }
  private async detectPageLines(entry: PageEntry, scan: LineScan): Promise<Rect[]> {
    const page = entry.page ?? (await this.ensurePage(entry));
    if (!page || !this.scanCurrent(scan)) {
      return [];
    }
    // Only one bounded raster exists at a time, including for offscreen pages.
    // Canonical geometry keeps suggestions independent of zoom and quarter turns.
    const base = page.getViewport({ scale: 1, rotation: 0 });
    const scale = Math.min(1.5, Math.sqrt(1_900_000 / (base.width * base.height)));
    const viewport = page.getViewport({ scale, rotation: 0 });
    const canvas = this.root.ownerDocument.win.createEl('canvas');
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    try {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) {
        throw new Error('Cannot render the PDF for answer-line detection.');
      }
      const task = (scan.task = page.render({
        canvasContext: context,
        viewport,
        annotationMode: 0,
      }));
      await task.promise;
      if (!this.scanCurrent(scan)) {
        return [];
      }
      let lines = detectAnswerLines(
        context.getImageData(0, 0, canvas.width, canvas.height),
        base.width,
        base.height,
      );
      if (this.library && page.getOperatorList) {
        try {
          const operators = await page.getOperatorList({ annotationMode: 0 });
          if (!this.scanCurrent(scan)) {
            return [];
          }
          lines = excludeDecorativeFooters(
            lines,
            decorativeFooterRules(operators, this.library.OPS, base),
          );
        } catch {
          // Decorative metadata is optional. Never sacrifice line recognition
          // when a viewer version or damaged operator list cannot provide it.
          if (!this.scanCurrent(scan)) {
            return [];
          }
        }
      }
      return lines.map(({ rect }) => {
        const a = pdfPoint(base.convertToPdfPoint(rect[0], rect[1]));
        const b = pdfPoint(base.convertToPdfPoint(rect[2], rect[3]));
        return [
          Math.min(a[0], b[0]),
          Math.min(a[1], b[1]),
          Math.max(a[0], b[0]),
          Math.max(a[1], b[1]),
        ] as Rect;
      });
    } finally {
      scan.task = undefined;
      canvas.width = 0;
      canvas.height = 0;
    }
  }
  private async detectLines(targets: PageEntry[] = this.entries): Promise<void> {
    if (this.lineScan) {
      const active = this.lineScan.targets;
      this.cancelLineScan();
      this.clearSuggestions(active);
      this.message.textContent = '';
      return;
    }
    if (!this.pdf || !this.editor || !targets.length || this.closed) {
      return;
    }
    if (targets.length > MAX_AUTO_DETECT_PAGES) {
      throw new Error(`Answer-line scans are limited to ${MAX_AUTO_DETECT_PAGES} pages at a time.`);
    }
    if (targets.every((entry) => entry.candidates !== undefined)) {
      this.clearSuggestions(targets);
      this.message.textContent = '';
      return;
    }
    this.clearSuggestions(targets);
    const targetPages = new Set(targets.map((entry) => entry.native.number));
    for (const key of this.dismissedLines) {
      if (targetPages.has(Number(key.slice(0, key.indexOf(':'))))) {
        this.dismissedLines.delete(key);
      }
    }
    const scan = (this.lineScan = { generation: this.generation, targets });
    this.updateLineButton();
    this.message.classList.remove('is-error');
    try {
      for (let i = 0; i < targets.length; i++) {
        if (!this.scanCurrent(scan)) {
          return;
        }
        const entry = targets[i]!;
        this.message.textContent = `Scanning PDF page ${entry.native.number} of ${this.entries.length} for answer lines…`;
        const candidates = await this.detectPageLines(entry, scan);
        if (!this.scanCurrent(scan)) {
          return;
        }
        entry.candidates = candidates;
        this.scannedEntries.add(entry);
        entry.suggestions = entry.native.div.createDiv({ cls: 'pfs-answer-suggestions' });
        this.refreshSuggestions(entry);
        // Yield between pages so navigation and the scan button remain usable.
        if (i + 1 < targets.length) {
          await new Promise<void>((resolve) =>
            this.root.ownerDocument.defaultView!.setTimeout(resolve, 0),
          );
        }
      }
      this.message.textContent = '';
    } catch (error) {
      if (this.scanCurrent(scan)) {
        this.clearSuggestions(targets);
        throw error;
      }
    } finally {
      // A cancelled older run must not reset the controls of a newer scan.
      if (this.lineScan === scan) {
        this.cancelLineScan();
      }
    }
  }
  private async destination(value: string | unknown[]): Promise<void> {
    const dest: unknown[] | null =
      typeof value === 'string'
        ? ((await this.pdf!.getDestination(value)) as unknown[] | null)
        : value;
    if (!dest?.length) {
      return;
    }
    const ref = dest[0];
    const number =
      typeof ref === 'number'
        ? ref
        : await this.pdf!.getPageIndex(ref as { num: number; gen: number });
    this.go(number + 1);
  }
  /**
   * Left/Right arrow keys move one whole page. Keys used for typing, for menus and sliders,
   * or already handled (moving a selected box or drawing) are left alone, as are modified
   * keys such as Alt+Left (back). An embedded PDF reacts only after a click inside it.
   */
  pageKey(event: KeyboardEvent): boolean {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') ||
      !this.entries.length
    ) {
      return false;
    }
    const doc = this.root.ownerDocument;
    const target = event.target;
    const element = target instanceof doc.defaultView!.Element ? target : undefined;
    const inside =
      !!element && (this.root.contains(element) || !!this.floatingHost?.contains(element));
    const unfocused = target === doc.body || target === doc.documentElement;
    const embedded = !!this.native.element.closest('.pdf-embed');
    const activeLeaf = !embedded && !!this.root.closest('.workspace-leaf.mod-active');
    if (!inside && !(unfocused && (this.pointerInside || activeLeaf))) {
      return false;
    }
    if (
      element?.closest(
        'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="slider"], [role="menu"], [role="dialog"]',
      )
    ) {
      return false;
    }
    event.preventDefault();
    this.go(this.currentPage + (event.key === 'ArrowRight' ? 1 : -1));
    return true;
  }

  /** Scroll to a page (used by the highlights sidebar). */
  goToPage(number: number): void {
    this.go(number);
  }

  private go(number: number): void {
    const index = Math.max(1, Math.min(this.entries.length, Math.round(number) || 1));
    const entry = this.entries[index - 1];
    if (entry) {
      this.currentPage = index;
      this.updateLineButton();
      this.scroller.scrollTop = entry.native.div.offsetTop;
      this.requestVisible();
    }
  }
  private showSearch(): void {
    this.searchRow.hidden = false;
    this.search.focus();
    this.search.select();
    this.queueFloatingToolbar();
  }
  private async find(): Promise<void> {
    const generation = ++this.searchGeneration;
    const query = this.search.value.trim().toLocaleLowerCase();
    this.matchesFound = [];
    this.matchIndex = -1;
    this.searchStatus.textContent = query ? 'Searching…' : '';
    this.highlight();
    if (!query) {
      return;
    }
    const matches: number[] = [];
    for (const entry of this.entries) {
      const page = entry.page ?? (await this.ensurePage(entry));
      if (!page || this.closed || generation !== this.searchGeneration) {
        return;
      }
      const content = await page.getTextContent();
      if (this.closed || generation !== this.searchGeneration) {
        return;
      }
      if (!this.nearViewport(entry)) {
        page.cleanup();
      }
      if (
        content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .toLocaleLowerCase()
          .includes(query)
      ) {
        matches.push(entry.native.number);
      }
    }
    this.matchesFound = matches;
    this.searchStatus.textContent = matches.length
      ? `${matches.length} matching page${matches.length === 1 ? '' : 's'}`
      : 'No matches';
    this.nextMatch(1);
  }
  private nextMatch(delta: number): void {
    if (!this.matchesFound.length) {
      return;
    }
    this.matchIndex =
      (this.matchIndex + delta + this.matchesFound.length) % this.matchesFound.length;
    this.go(this.matchesFound[this.matchIndex]!);
  }
  /** Refresh search styling on rendered text without querying every empty page shell. */
  private highlight(only?: PageEntry): void {
    const query = this.search.value.trim().toLocaleLowerCase();
    for (const entry of only ? [only] : this.paintedEntries) {
      for (const span of entry.text.querySelectorAll('span')) {
        span.classList.toggle(
          'pfs-search-hit',
          !!query && (span.textContent ?? '').toLocaleLowerCase().includes(query),
        );
      }
    }
  }
  /** Cancel pending work and release retained page resources before restoring the native host. */
  onunload(): void {
    this.cancelLineScan();
    this.clearSuggestions();
    this.closed = true;
    this.generation++;
    this.searchGeneration++;
    if (this.frame !== undefined) {
      this.root.ownerDocument.defaultView!.cancelAnimationFrame(this.frame);
    }
    if (this.floatingFrame !== undefined) {
      this.root.ownerDocument.defaultView!.cancelAnimationFrame(this.floatingFrame);
    }
    if (this.floatingExitTimer !== undefined) {
      this.root.ownerDocument.defaultView!.clearTimeout(this.floatingExitTimer);
    }
    this.floatingHost?.remove();
    this.floatingHost = undefined;
    if (this.editor) {
      this.removeChild(this.editor);
    }
    for (const entry of this.entries) {
      this.releasePage(entry);
    }
    if (this.task) {
      void this.task.destroy().catch(() => {});
    }
    for (const task of this.loadingTasks) {
      void task.destroy().catch(() => {});
    }
    this.loadingTasks.clear();
    this.paintedEntries.clear();
    this.textLayerEnds?.clear();
    this.prevSelectionRange = undefined;
    this.activeRender = undefined;
    this.pendingRenders.clear();
    this.root.remove();
    this.native.element.classList.remove('pfs-integrated');
    this.native.element.style.removeProperty('--pfs-embed-height');
    if (this.nativeEmbedHeight !== undefined) {
      this.native.element.style.setProperty('height', this.nativeEmbedHeight);
    }
  }

  /**
   * Size an embed to the editor. Set inline (as Obsidian sizes embeds) so no stylesheet
   * !important is needed; the embed's own inline height comes back when the editor closes.
   */
  private setEmbedHeight(height: string): void {
    const style = this.native.element.style;
    if (style.getPropertyValue('--pfs-embed-height') === height) {
      return;
    }
    this.nativeEmbedHeight ??= style.getPropertyValue('height');
    style.setProperty('--pfs-embed-height', height);
    style.setProperty('height', height);
  }
}
