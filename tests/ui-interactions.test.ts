import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as pause } from 'node:timers/promises';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { PDFDocument, degrees } from 'pdf-lib';
import { TextSession } from '../src/pdf/text-session.ts';
import { readTextPdf } from '../src/pdf/text-engine.ts';
import { loadToolPreferences } from '../src/pdf/tool-preferences.ts';
import type { TextEditor as Editor } from '../src/ui/text-editor.ts';
import type { EditorSurface } from '../src/compat/native-pdf.ts';
import type { VaultSessions } from '../src/pdf/vault-sessions.ts';
import type { App } from 'obsidian';
import { authoredForms, prefixBlank } from './fixtures/authored-forms.ts';
import { orphanForms } from './fixtures/orphan-forms.ts';
import { png } from './fixtures/pictures.ts';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { bindSurfaceInput } from '../src/ui/surface-input.ts';
import { installObsidianDom } from './fixtures/obsidian-dom.ts';

// Exercise the actual editor and pointer handlers; only the host API/layout is mocked.
const built = await build({
  entryPoints: ['src/ui/text-editor.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'test-host',
      setup(builder) {
        builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'host', namespace: 'test' }));
        builder.onResolve({ filter: /^electron$/ }, () => ({
          path: 'electron',
          namespace: 'test',
        }));
        builder.onResolve({ filter: /\/pdf-font$/ }, () => ({ path: 'font', namespace: 'test' }));
        builder.onLoad({ filter: /.*/, namespace: 'test' }, (args) => ({
          contents:
            args.path === 'font'
              ? 'export const usePdfFont = () => () => {};'
              : args.path === 'electron'
                ? 'export const clipboard = { writeBuffer(format, buffer) { globalThis.lastClipboardBuffer = { format, buffer }; } };'
                : `
    export class Component {
      cleanups = []; children = [];
      register(fn) { this.cleanups.push(fn); }
      registerDomEvent(el, name, fn, options) { el.addEventListener(name, fn, options); this.register(() => el.removeEventListener(name, fn, options)); }
      addChild(child) { this.children.push(child); return child; }
      removeChild(child) { child.unload(); this.children = this.children.filter(c => c !== child); }
      unload() { this.onunload?.(); for (const child of this.children) child.unload(); for (const fn of this.cleanups.splice(0).reverse()) fn(); }
    }
    export class Scope { constructor(parent) { this.parent = parent; this.handlers = []; } register(modifiers, key, func) { const handler = { modifiers, key, func }; this.handlers.push(handler); return handler; } }
    export class Menu {
      items = [];
      hide() { this.hidden?.(); }
      onHide(fn) { this.hidden = fn; return this; }
      addSeparator() { return this; }
      addItem(build) {
        const item = { title: '', disabled: false, checked: undefined, click: () => {} };
        const api = {
          setTitle(t) { item.title = t; return api; },
          setIcon() { return api; },
          setSection(section) { item.section = section; return api; },
          setWarning(warning) { item.warning = warning; return api; },
          setIsLabel(isLabel) { item.isLabel = isLabel; return api; },
          setDisabled(d) { item.disabled = d; return api; },
          setChecked(c) { item.checked = c; return api; },
          onClick(fn) { item.click = fn; return api; },
        };
        build(api);
        this.items.push(item);
        return this;
      }
      showAtMouseEvent() { globalThis.lastMenu = this; }
      showAtPosition() { globalThis.lastMenu = this; }
    }
    export class Modal extends Component {}
    export class ItemView extends Component {}
    export const normalizePath = (path) => path;
    export class FileSystemAdapter {
      constructor(base = '/vault') { this.base = base; }
      getBasePath() { return this.base; }
      getFullPath(path) { return this.base + '/' + path; }
    }
    globalThis.testFileSystemAdapter = FileSystemAdapter;
    export class Notice { constructor(text) { if (globalThis.onNotice) { globalThis.onNotice(text); return; } throw new Error(text); } }
    export const Platform = { isMacOS: false, isWin: false };
    export function setTooltip(el, text, options = {}) { el.setAttribute('aria-label', text); el.setAttribute('data-tooltip-classes', (options.classes ?? []).join(' ')); }
    export function setIcon(el) { el.append(el.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg')); }
    export const loadPdfJs = () => { throw new Error('Not used by editor fixture'); };
    export class TFile {}
    export class App {}
  `,
        }));
      },
    },
  ],
});
// A local file URL keeps package resolution anchored in this repository.
const { mkdir, writeFile } = await import('node:fs/promises');
await mkdir(new URL('../tmp/ui-tests/', import.meta.url), { recursive: true });
const moduleUrl = new URL('../tmp/ui-tests/editor.mjs', import.meta.url);
await writeFile(moduleUrl, built.outputFiles[0]!.text);
const { TextEditor } = (await import(moduleUrl.href)) as { TextEditor: typeof Editor };
const copyHost = await build({
  entryPoints: ['src/compat/copy-pdf.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  plugins: [
    {
      name: 'copy-test-host',
      setup(builder) {
        builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: 'host', namespace: 'copy' }));
        builder.onResolve({ filter: /^electron$/ }, () => ({
          path: 'electron',
          namespace: 'copy',
        }));
        builder.onLoad({ filter: /.*/, namespace: 'copy' }, (args) => ({
          contents:
            args.path === 'electron'
              ? 'export const clipboard = { writeBuffer(format, buffer) { globalThis.lastClipboardBuffer = { format, buffer }; } };'
              : `
                export class FileSystemAdapter {
                  constructor(base = '/vault') { this.base = base; }
                  getFullPath(path) { return this.base + '/' + path; }
                }
                export const Platform = { isMacOS: true, isWin: false };
              `,
        }));
      },
    },
  ],
});
const copyUrl = new URL('../tmp/ui-tests/copy-pdf.mjs', import.meta.url);
await writeFile(copyUrl, copyHost.outputFiles[0]!.text);
const { fileClipboardPayload } = (await import(copyUrl.href)) as {
  fileClipboardPayload(
    fullPath: string,
    platform?: 'darwin' | 'win32' | 'linux',
  ): { format: string; buffer: Buffer };
};
const font = new Uint8Array(
  await readFile(new URL('../assets/fonts/NotoSans-Regular.ttf', import.meta.url)),
);

interface MockScope {
  handlers: { key: string; modifiers: string[]; func(event: KeyboardEvent): unknown }[];
}
/** Mount the real editor on an anonymous session, mocking only host APIs, clipboard and page layout. */
async function fixture(
  pageCount = 1,
  withKeymap = false,
  rotation = 0,
  seed?: Uint8Array,
  shared?: TextSession,
  visible?: number[],
  hostFirst = false,
  initialFocus: { windowFocused?: boolean; pdfFocused?: boolean } = {},
) {
  const pdf = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    pdf.addPage([600, 800]).setRotation(degrees(rotation));
  }
  let bytes = await pdf.save();
  if (seed) {
    bytes = seed.slice();
  }
  let writes = 0;
  const session =
    shared ??
    (await TextSession.open(
      {
        read: async () => bytes,
        write: async (value) => {
          bytes = value;
          writes++;
        },
        backup: async () => 'original.pdf',
      },
      font,
    ));
  const dom = new JSDOM(
    `<body><div id="editor"><div id="tools"></div>${Array.from({ length: pageCount }, (_, i) => `<div id="${i ? 'page' + (i + 1) : 'page'}"></div>`).join('')}</div><button id="outside">Outside</button></body>`,
    { pretendToBeVisual: true },
  );
  installObsidianDom(dom.window);
  const doc = dom.window.document;
  let windowFocused = initialFocus.windowFocused ?? true;
  Object.defineProperty(doc, 'hasFocus', { value: () => windowFocused });
  dom.window.addEventListener('focus', () => {
    windowFocused = true;
  });
  dom.window.addEventListener('blur', () => {
    windowFocused = false;
  });
  Object.assign(dom.window.Node.prototype, {
    instanceOf(this: Node, type: typeof Node) {
      return this instanceof type;
    },
  });
  let clipboardText = '';
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        clipboardText = text;
      },
      readText: async () => clipboardText,
    },
  });
  const create = function (
    this: HTMLElement,
    tag: string,
    options: { cls?: string; text?: string; attr?: Record<string, string> } = {},
  ) {
    const el = doc.createElement(tag);
    if (options.cls) {
      el.className = options.cls;
    }
    if (options.text) {
      el.textContent = options.text;
    }
    for (const [key, value] of Object.entries(options.attr ?? {})) {
      el.setAttribute(key, value);
    }
    this.append(el);
    return el;
  };
  Object.assign(dom.window.HTMLElement.prototype, {
    createEl: create,
    createDiv(this: HTMLElement, options: object) {
      return create.call(this, 'div', options);
    },
    createSpan(this: HTMLElement, options: object) {
      return create.call(this, 'span', options);
    },
    scrollIntoView() {},
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 600,
      bottom: 800,
      width: 600,
      height: 800,
    }),
    setPointerCapture(this: HTMLElement, id: number) {
      this.dataset.capture = String(id);
    },
    hasPointerCapture(this: HTMLElement, id: number) {
      return this.dataset.capture === String(id);
    },
    releasePointerCapture(this: HTMLElement) {
      delete this.dataset.capture;
    },
  });
  const scanButton = doc.createElement('button');
  scanButton.setAttribute('aria-label', 'Detect answer lines in PDF');
  const viewports = Array.from({ length: pageCount }, () => ({
    width: 600,
    height: 800,
    scale: 1,
    rotation,
    convertToPdfPoint: (x: number, y: number) => [x, 800 - y],
    convertToViewportRectangle: (r: number[]) => [r[0]!, 800 - r[1]!, r[2]!, 800 - r[3]!],
  }));
  const native = {
    identity: {},
    element: doc.querySelector('#editor')!,
    file: { path: 'folder/sample & copy.pdf' },
    toolbarHost: () => doc.querySelector('#tools')!,
    answerLineButton: () => scanButton,
    pages: () =>
      Array.from({ length: pageCount }, (_, i) => ({
        div: doc.querySelector(i ? '#page' + (i + 1) : '#page')!,
        number: i + 1,
        viewport: viewports[i],
      })),
  } as unknown as EditorSurface;
  if (visible) {
    Object.assign(native, {
      editablePages: () => native.pages().filter((page) => visible.includes(page.number)),
      revealPage: (number: number) => visible.splice(0, visible.length, number),
    });
  }
  const sessions = {
    get: async () => session,
    preferences: loadToolPreferences({ holdShapes: true }),
    updatePreferences: async () => {},
  } as unknown as VaultSessions;
  const scopes: MockScope[] = [];
  const app = withKeymap
    ? {
        scope: {},
        keymap: {
          pushScope(scope: MockScope) {
            scopes.push(scope);
          },
          popScope(scope: MockScope) {
            const index = scopes.lastIndexOf(scope);
            if (index >= 0) {
              scopes.splice(index, 1);
            }
          },
        },
      }
    : {};
  let noteUndos = 0;
  if (hostFirst) {
    dom.window.addEventListener(
      'keydown',
      (event) => {
        if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'z') {
          return;
        }
        const handler = scopes
          .at(-1)
          ?.handlers.find(
            (handler) =>
              handler.key === 'z' && handler.modifiers.includes('Shift') === event.shiftKey,
          );
        // A matched public Scope handler stops parent lookup even when it permits
        // native input undo. The host capture listener predates the PDF editor.
        if (handler) {
          if (handler.func(event) === false) {
            event.preventDefault();
            event.stopPropagation();
          }
        } else {
          noteUndos++;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      true,
    );
  }
  if (initialFocus.pdfFocused) {
    const page = native.pages()[0]!.div;
    page.tabIndex = 0;
    page.focus();
  }
  const editor = new TextEditor(app as unknown as App, native, sessions);
  await pause(0);
  const pointer = (target: Element, name: string, x = 0, y = 0, shiftKey = false) => {
    const event = new dom.window.MouseEvent(name, {
      bubbles: true,
      clientX: x,
      clientY: y,
      button: 0,
      shiftKey,
      cancelable: true,
    });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    target.dispatchEvent(event);
    return event;
  };
  const key = (key: string, options: KeyboardEventInit = {}) =>
    new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options });
  const tool = (label: string) => {
    const button = doc.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)!;
    pointer(button, 'pointerdown');
    button.focus();
    button.click();
  };
  const dispose = () => {
    (editor as Editor & { unload(): void }).unload();
    dom.window.close();
  };
  return {
    doc,
    session,
    editor,
    sessions,
    scopes,
    pointer,
    key,
    tool,
    dispose,
    native,
    viewports,
    bytes: () => bytes,
    writes: () => writes,
    noteUndos: () => noteUndos,
    clipboard: {
      get text() {
        return clipboardText;
      },
      set text(value: string) {
        clipboardText = value;
      },
    },
  };
}

test('a 450-page PDF bounds editing layers while retaining an offscreen caret and save/reopen state', async (context) => {
  const visible = [1, 2, 3];
  const started = performance.now();
  const f = await fixture(450, false, 0, undefined, undefined, visible);
  try {
    context.diagnostic(
      JSON.stringify({
        pages: 450,
        mountedLayers: f.doc.querySelectorAll('.pdf-form-studio-layer').length,
        nodes: f.doc.querySelectorAll('*').length,
        mountMilliseconds: Math.round(performance.now() - started),
      }),
    );
    assert.equal(f.doc.querySelectorAll('.pdf-form-studio-layer').length, 3);
    const field = f.session.add(1, [80, 500, 340, 540], 14, true);
    f.session.setValue(field.name, 'Unicode café');
    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    input.focus();
    input.setSelectionRange(2, 6);
    visible.splice(0, visible.length, 448, 449, 450);
    f.editor.refresh();
    assert.equal(f.doc.querySelectorAll('.pdf-form-studio-layer').length, 4);
    assert.equal(f.doc.activeElement, input);
    assert(input.isConnected);
    assert.equal(input.selectionStart, 2);
    assert.equal(input.selectionEnd, 6);
    f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await pause(0);
    f.editor.refresh();
    assert.equal(f.doc.querySelectorAll('.pdf-form-studio-layer').length, 3);
    assert.equal(input.isConnected, false);
    await f.session.saveWhenIdle();
    assert.equal(
      (await readTextPdf(f.bytes())).fields.find((item) => item.name === field.name)!.value,
      'Unicode café',
    );
    visible.splice(0, visible.length, 1);
    f.editor.refresh();
    assert.equal(
      f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!.value,
      'Unicode café',
    );
    f.editor.addSuggestedField(449, [80, 600, 340, 620], true);
    assert.equal(
      (f.doc.activeElement as HTMLElement).dataset.pdfField,
      f.session.snapshot.fields.at(-1)!.name,
    );
  } finally {
    f.dispose();
  }
});

test('virtualized pages retain active placement and pen capture until cancelled, without adding history', async () => {
  for (const tool of ['Text box', 'Pen']) {
    const visible = [1];
    const f = await fixture(450, false, 0, undefined, undefined, visible);
    try {
      f.tool(tool);
      const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
      f.pointer(layer, 'pointerdown', 80, 180);
      f.pointer(layer, 'pointermove', 240, 280);
      visible.splice(0, visible.length, 450);
      f.editor.refresh();
      assert(layer.isConnected);
      assert.equal(f.doc.querySelectorAll('.pdf-form-studio-layer').length, 2);
      f.editor.cancelInteractions();
      f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
      await pause(0);
      f.editor.refresh();
      assert.equal(layer.isConnected, false);
      assert.equal(f.doc.querySelectorAll('.pdf-form-studio-layer').length, 1);
      assert.equal(f.session.snapshot.fields.length, 0);
      assert.equal(f.session.snapshot.strokes.length, 0);
      assert.equal(f.session.canUndoStroke, false);
    } finally {
      f.dispose();
    }
  }
});

test('unfocused spacing values scrub with captured pointers, retain the PDF caret and commit one history action', async () => {
  for (const [label, distance, expected] of [
    ['Letter spacing (PDF points)', 60, 1.2],
    ['Line spacing (multiplier)', 100, 1.7],
  ] as const) {
    const f = await fixture();
    try {
      const field = f.session.add(1, [80, 400, 340, 620], 14, true);
      f.session.setValue(field.name, 'Unicode café\nSecond line');
      await f.session.save();
      const answer = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
      answer.focus();
      answer.setSelectionRange(2, 8);
      f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
      const value = f.doc.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      f.pointer(value, 'pointerdown', 100);
      assert(value.hasPointerCapture(1));
      f.pointer(value, 'pointermove', 100 + distance);
      assert.equal(f.doc.activeElement, answer);
      assert.equal(answer.selectionStart, 2);
      assert.equal(answer.selectionEnd, 8);
      assert.equal(field.letterSpacing, undefined);
      assert.equal(field.lineSpacing, undefined);
      f.pointer(value, 'pointerup', 100 + distance);
      assert.equal(value.hasPointerCapture(1), false);
      const property = label.startsWith('Letter') ? 'letterSpacing' : 'lineSpacing';
      assert.equal(field[property], expected);
      f.session.undoStroke();
      assert.equal(
        f.session.snapshot.fields.find((item) => item.name === field.name)![property],
        undefined,
      );
      f.session.redoStroke();
      assert.equal(
        f.session.snapshot.fields.find((item) => item.name === field.name)![property],
        expected,
      );
      await f.session.saveWhenIdle();
      assert.equal(
        (await readTextPdf(f.bytes())).fields.find((item) => item.name === field.name)![property],
        expected,
      );
      if (label.startsWith('Letter')) {
        // Text size slider previews live, commits once on release, and double-click edits directly.
        const currentSize = () =>
          f.session.snapshot.fields.find((item) => item.name === field.name)!.fontSize;
        const slider = f.doc.querySelector<HTMLInputElement>(
          '.pfs-tool-popover input[aria-label="Custom text size"]',
        )!;
        const wrap = f.doc.querySelector<HTMLElement>('.pfs-text-sizes .pfs-size-value-wrap')!;
        const valueText = () => f.doc.querySelector('.pfs-text-sizes .pfs-size-value')!.textContent;
        assert.equal(valueText(), '14');
        slider.value = '700';
        slider.dispatchEvent(new f.doc.defaultView!.Event('input'));
        assert.equal(currentSize(), 14, 'live slider preview does not commit mid-drag');
        assert.notEqual(valueText(), '14');
        slider.value = '600';
        slider.dispatchEvent(new f.doc.defaultView!.Event('input'));
        slider.dispatchEvent(new f.doc.defaultView!.Event('change'));
        assert.equal(currentSize(), Number(valueText()));
        f.session.undoStroke();
        assert.equal(currentSize(), 14, 'one undo reverts the entire slider drag');
        assert.equal(valueText(), '14', 'undo syncs the slider label');
        // Double-click numeric edit: Escape cancels, invalid reverts, Enter commits, preset syncs slider.
        wrap.dispatchEvent(new f.doc.defaultView!.MouseEvent('dblclick', { bubbles: true }));
        const edit = wrap.querySelector<HTMLInputElement>('.pfs-size-edit')!;
        assert.equal(edit.hidden, false);
        edit.value = '30';
        edit.dispatchEvent(f.key('Escape'));
        assert.equal(edit.hidden, true);
        assert.equal(valueText(), '14');
        wrap.dispatchEvent(new f.doc.defaultView!.MouseEvent('dblclick', { bubbles: true }));
        edit.value = '999';
        edit.dispatchEvent(f.key('Enter'));
        assert.equal(valueText(), '14', 'out-of-range reverts');
        wrap.dispatchEvent(new f.doc.defaultView!.MouseEvent('dblclick', { bubbles: true }));
        edit.value = '21.5';
        edit.dispatchEvent(f.key('Enter'));
        assert.equal(valueText(), '21.5');
        assert.equal(currentSize(), 21.5);
        f.doc.querySelector<HTMLButtonElement>('[aria-label="14 point text"]')!.click();
        assert.equal(valueText(), '14');
      }
    } finally {
      f.dispose();
    }
  }
});

test('value clicks enter editing and interrupted focused-value scrubs restore spacing and release capture', async () => {
  for (const interruption of [
    'Escape',
    'pointercancel',
    'lostpointercapture',
    'blur',
    'dispose',
    'reload',
  ]) {
    const f = await fixture();
    try {
      const field = f.session.add(1, [80, 400, 340, 620], 14, true);
      f.session.setValue(field.name, 'Kept');
      await f.session.save();
      const answer = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
      answer.focus();
      f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
      const value = f.doc.querySelector<HTMLInputElement>(
        '[aria-label="Line spacing (multiplier)"]',
      )!;
      f.pointer(value, 'pointerdown', 100);
      f.pointer(value, 'pointermove', 102);
      f.pointer(value, 'pointerup', 102);
      assert.equal(f.doc.activeElement, value);
      assert.equal(f.session.dirty, false);
      value.setSelectionRange(0, 2);
      assert.equal(f.pointer(value, 'pointerdown', 100).defaultPrevented, true);
      f.pointer(value, 'pointermove', 200);
      assert.equal(value.hasPointerCapture(1), true);
      assert.equal(f.doc.activeElement, value);
      if (interruption === 'Escape') {
        value.dispatchEvent(f.key('Escape'));
      } else if (interruption === 'blur') {
        f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
      } else if (interruption === 'dispose') {
        f.doc.querySelector<HTMLButtonElement>('[aria-label="Close tool settings"]')!.click();
      } else if (interruption === 'reload') {
        await f.session.reload();
      } else {
        f.pointer(value, interruption);
      }
      assert.equal(value.hasPointerCapture(1), false, interruption);
      assert.equal(
        f.session.snapshot.fields.find((item) => item.name === field.name)!.lineSpacing,
        undefined,
        interruption,
      );
      assert.equal(f.session.dirty, false, interruption);
      await f.session.saveWhenIdle();
    } finally {
      f.dispose();
    }
  }
});

test('spacing resets restore defaults independently, clear validation errors and each undo once', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 400, 340, 620], 14, true);
    f.session.setValue(field.name, 'Two lines\nUnicode café');
    f.session.formatField(field.name, { letterSpacing: 2, lineSpacing: 1.75 });
    await f.session.save();
    const answer = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    answer.focus();
    answer.setSelectionRange(2, 8);
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    const value = f.doc.querySelector<HTMLInputElement>(
      '[aria-label="Letter spacing (PDF points)"]',
    )!;
    value.value = 'Infinity';
    value.dispatchEvent(new f.doc.defaultView!.Event('change'));
    assert.equal(value.getAttribute('aria-invalid'), 'true');
    const reset = f.doc.querySelector<HTMLButtonElement>(
      '[aria-label="Reset letter spacing to 0 pt"]',
    )!;
    f.pointer(reset, 'pointerdown');
    reset.click();
    assert.equal(field.letterSpacing, 0);
    assert.equal(field.lineSpacing, 1.75);
    assert.equal(value.getAttribute('aria-invalid'), 'false');
    assert.equal(f.doc.activeElement, answer);
    assert.equal(answer.selectionStart, 2);
    assert.equal(answer.selectionEnd, 8);
    f.session.undoStroke();
    assert.equal(
      f.session.snapshot.fields.find((item) => item.name === field.name)!.letterSpacing,
      2,
    );
    assert.equal(value.value, '2');
    f.session.redoStroke();
    f.doc.querySelector<HTMLButtonElement>('[aria-label="Reset line spacing to 1.2 ×"]')!.click();
    assert.equal(
      f.session.snapshot.fields.find((item) => item.name === field.name)!.lineSpacing,
      1.2,
    );
    f.session.undoStroke();
    assert.equal(
      f.session.snapshot.fields.find((item) => item.name === field.name)!.lineSpacing,
      1.75,
    );
    assert.equal(
      f.session.snapshot.fields.find((item) => item.name === field.name)!.letterSpacing,
      0,
    );
    f.session.redoStroke();
    await f.session.saveWhenIdle();
    const reopened = (await readTextPdf(f.bytes())).fields.find(
      (item) => item.name === field.name,
    )!;
    assert.equal(reopened.letterSpacing, 0);
    assert.equal(reopened.lineSpacing, 1.2);
    assert.equal(reopened.value, 'Two lines\nUnicode café');
    const task = getDocument({
      data: f.bytes().slice(),
      standardFontDataUrl: new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)
        .pathname,
    });
    try {
      const page = await (await task.promise).getPage(1);
      const operators = await page.getOperatorList();
      const matrices = operators.fnArray.flatMap((op, index) =>
        op === OPS.setTextMatrix ? [operators.argsArray[index]![0] as number[]] : [],
      );
      const baselines = [...new Set(matrices.map((matrix) => matrix[5]!))].sort((a, b) => b - a);
      assert.equal(baselines.length, 2);
      assert(Math.abs(baselines[0]! - baselines[1]! - 14 * 1.2) < 0.01);
      assert.equal(
        (await page.getAnnotations()).find((item) => item.fieldName === field.name)!.fieldValue,
        'Two lines\nUnicode café',
      );
    } finally {
      await task.destroy();
    }
  } finally {
    f.dispose();
  }
});

test('alignment controls expose the authored selection and resize can fit a single narrow glyph below 40pt', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 400, 340, 620], 14, true);
    f.session.setValue(field.name, 'iiii');
    f.session.formatField(field.name, { alignment: 'right' });
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    assert.equal(
      f.doc.querySelector('[aria-label="Align right"]')!.getAttribute('aria-pressed'),
      'true',
    );
    f.doc.querySelector<HTMLButtonElement>('[aria-label="Align center"]')!.click();
    assert.equal(field.alignment, 'center');
    f.doc.querySelector<HTMLButtonElement>('[aria-label="Close tool settings"]')!.click();
    const minimum = f.session.minimumTextBoxSize(field.name)[0];
    assert(minimum < 40);
    f.pointer(frame.querySelector('[data-resize="e"]')!, 'pointerdown', 340, 500);
    f.pointer(frame, 'pointermove', 80, 500);
    f.pointer(frame, 'pointerup', 80, 500);
    assert(Math.abs(field.widgets[0]!.rect[2] - field.widgets[0]!.rect[0] - minimum) < 0.01);
    assert.equal(field.value, 'iiii');
    await f.session.save();
    assert.equal(
      (await readTextPdf(f.bytes())).fields.find((item) => item.name === field.name)!.value,
      'iiii',
    );
  } finally {
    f.dispose();
  }
});

test('an open text popover keeps its captured document target and closes when keyboard focus moves outside', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 400, 340, 620], 14, true);
    f.session.setValue(field.name, 'Retained target');
    f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!.focus();
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    const center = f.doc.querySelector<HTMLButtonElement>('[aria-label="Align center"]')!;
    center.focus();
    // Native focus changes can release the selected-object proxy while a portal owns interaction.
    Object.assign(f.editor, { selected: undefined });
    center.click();
    assert.equal(field.alignment, 'center');
    f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    assert.equal(f.doc.querySelector('.pfs-tool-popover'), null);
  } finally {
    f.dispose();
  }
});

test('authored inputs retain geometry, styles, focus and values through zoom and every page rotation', async () => {
  const seed = await authoredForms();
  const f = await fixture(1, false, 0, seed);
  const task = getDocument({
    data: seed.slice(),
    standardFontDataUrl: new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)
      .pathname,
  });
  try {
    const page = await (await task.promise).getPage(1);
    const input = f.doc.querySelector<HTMLInputElement>('[data-pdf-field="Blank"]')!;
    const frame = input.parentElement!;
    const rect = [
      ...f.session.snapshot.fields.find((field) => field.name === 'Blank')!.widgets[0]!.rect,
    ];
    f.pointer(frame, 'pointerdown', 100, 200);
    input.value = 'Rotation answer';
    input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    input.setSelectionRange(3, 6);
    for (const rotation of [0, 90, 180, 270]) {
      for (const scale of [0.5, 2]) {
        const viewport = page.getViewport({ scale, rotation });
        f.viewports[0] = viewport;
        f.editor.refresh();
        assert.equal(input.style.fontSize, `${16 * scale}px`);
        assert.equal(frame.style.borderWidth, `${2 * scale}px`);
        assert.equal(frame.style.transform, `rotate(${rotation}deg)`);
        assert.equal(f.doc.activeElement, input);
        assert.equal(input.selectionStart, 3);
        assert.equal(input.selectionEnd, 6);
        const r = viewport.convertToViewportRectangle(rect);
        const left = Math.min(r[0]!, r[2]!);
        const right = Math.max(r[0]!, r[2]!);
        const top = Math.min(r[1]!, r[3]!);
        const bottom = Math.max(r[1]!, r[3]!);
        assert.equal(frame.style.left, `${rotation === 90 || rotation === 180 ? right : left}px`);
        assert.equal(frame.style.top, `${rotation === 180 || rotation === 270 ? bottom : top}px`);
      }
    }
    f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await f.session.saveWhenIdle();
    assert.deepEqual(
      (await readTextPdf(f.bytes())).fields.find((field) => field.name === 'Blank')!.widgets[0]!
        .rect,
      rect,
    );
  } finally {
    f.dispose();
    await task.destroy();
  }
});

test('two document windows share authored values and preserve blanks during focus handoff, autosave and undo/redo', async () => {
  const seed = await authoredForms();
  const main = await fixture(1, true, 0, seed);
  const popout = await fixture(1, true, 0, seed, main.session);
  try {
    const a = main.doc.querySelector<HTMLInputElement>(`[data-pdf-field="${prefixBlank}"]`)!;
    const b = popout.doc.querySelector<HTMLInputElement>(`[data-pdf-field="${prefixBlank}"]`)!;
    main.pointer(a.parentElement!, 'pointerdown', 100, 200);
    a.value = 'Main answer';
    a.dispatchEvent(new main.doc.defaultView!.Event('input', { bubbles: true }));
    assert.equal(b.value, 'Main answer');
    popout.pointer(b.parentElement!, 'pointerdown', 100, 200);
    b.value = '';
    b.dispatchEvent(new popout.doc.defaultView!.Event('input', { bubbles: true }));
    main.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    popout.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await pause(0);
    assert.equal(main.session.pruneEmptyBoxes(), 0);
    await main.session.saveWhenIdle();
    assert.equal((await readTextPdf(main.bytes())).fields.length, 8);
    b.parentElement!.focus();
    b.value = 'Popout answer';
    b.dispatchEvent(new popout.doc.defaultView!.Event('input', { bubbles: true }));
    popout.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await main.session.saveWhenIdle();
    assert.equal(
      (await readTextPdf(main.bytes())).fields.find((field) => field.name === prefixBlank)!.value,
      'Popout answer',
    );
    main.session.undoStroke();
    assert.equal(a.value, '');
    assert.equal(b.value, '');
    await main.session.saveWhenIdle();
    main.session.redoStroke();
    assert.equal(a.value, 'Popout answer');
    assert.equal(b.value, 'Popout answer');
    await main.session.saveWhenIdle();
  } finally {
    popout.dispose();
    main.dispose();
  }
});

test('recovered orphan inputs mount visibly without autosaving and share edits through popout focus, rotation and zoom', async () => {
  const seed = await orphanForms();
  const main = await fixture(1, true, 0, seed);
  const popout = await fixture(1, true, 0, seed, main.session);
  const task = getDocument({
    data: seed.slice(),
    standardFontDataUrl: new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)
      .pathname,
  });
  try {
    await pause(1050);
    assert.equal(main.writes(), 0);
    assert.deepEqual(main.bytes(), seed);
    const a = main.doc.querySelector<HTMLTextAreaElement>('[data-pdf-field="Orphan multiline"]')!;
    const b = popout.doc.querySelector<HTMLTextAreaElement>('[data-pdf-field="Orphan multiline"]')!;
    assert.equal(a.tagName, 'TEXTAREA');
    assert.equal(a.parentElement!.style.borderWidth, '1px');
    assert.equal(a.parentElement!.style.backgroundColor, 'rgb(255, 255, 255)');
    main.pointer(a.parentElement!, 'pointerdown', 100, 200);
    assert.equal(main.doc.activeElement, a);
    a.value = 'Main row\nSecond row';
    a.dispatchEvent(new main.doc.defaultView!.Event('input', { bubbles: true }));
    assert.equal(b.value, a.value);
    const page = await (await task.promise).getPage(1);
    for (const rotation of [0, 90, 180, 270]) {
      for (const scale of [0.5, 2]) {
        main.viewports[0] = page.getViewport({ rotation, scale });
        main.editor.refresh();
        assert.equal(a.style.fontSize, `${12 * scale}px`);
        assert.equal(a.parentElement!.style.borderWidth, `${scale}px`);
        assert.equal(a.parentElement!.style.transform, `rotate(${rotation}deg)`);
        assert.equal(main.doc.activeElement, a);
      }
    }
    main.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await pause(0);
    await main.session.saveWhenIdle();
    await pause(1050); // Separate typing bursts for the session's normal text undo grouping.
    popout.pointer(b.parentElement!, 'pointerdown', 100, 200);
    b.value = '';
    b.dispatchEvent(new popout.doc.defaultView!.Event('input', { bubbles: true }));
    main.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    popout.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await pause(0);
    await main.session.saveWhenIdle();
    assert.equal(
      (await readTextPdf(main.bytes())).fields.find((field) => field.name === 'Orphan multiline')!
        .value,
      '',
    );
    main.session.undoStroke();
    assert.equal(a.value, 'Main row\nSecond row');
    assert.equal(b.value, a.value);
    await main.session.saveWhenIdle();
    main.session.redoStroke();
    assert.equal(a.value, '');
    await main.session.saveWhenIdle();
    assert.equal(main.session.snapshot.fields.length, 9);
    assert.equal(main.session.pruneEmptyBoxes(), 0);
  } finally {
    popout.dispose();
    main.dispose();
    await task.destroy();
  }
});
test('modifier-wheel zoom cancels text placement before changing its viewport and releases autosave', async () => {
  for (const modifier of ['ctrlKey', 'metaKey']) {
    const f = await fixture();
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    const stop = bindSurfaceInput(f.doc.querySelector<HTMLElement>('#page')!, {
      interrupt: () => f.editor.cancelInteractions(),
      zoom: () => {
        assert.equal(f.doc.querySelector('.pdf-form-studio-placement'), null);
        f.viewports[0]!.scale = 2;
        f.viewports[0]!.width = 1200;
        f.viewports[0]!.height = 1600;
        f.editor.refresh();
      },
    });
    try {
      f.tool('Text box');
      f.pointer(layer, 'pointerdown', 80, 180);
      f.pointer(layer, 'pointermove', 240, 280);
      assert(f.doc.querySelector('.pdf-form-studio-placement'));
      layer.dispatchEvent(
        new f.doc.defaultView!.WheelEvent('wheel', {
          bubbles: true,
          cancelable: true,
          deltaY: -20,
          [modifier]: true,
        }),
      );
      f.pointer(layer, 'pointerup', 240, 280);
      assert.equal(f.session.snapshot.fields.length, 0);
      assert.equal(f.session.canUndoStroke, false);
      const field = f.session.add(1, [80, 500, 340, 540], 14, true);
      f.session.setValue(field.name, 'Retained edit');
      await Promise.race([
        f.session.saveWhenIdle(),
        pause(1000).then(() => {
          throw new Error('Cancelled placement blocked autosave');
        }),
      ]);
      assert.equal(f.writes(), 1);
      assert.equal((await readTextPdf(f.bytes())).fields[0]!.value, 'Retained edit');
    } finally {
      stop();
      f.dispose();
    }
  }
});
test('click and drag Text placement each return to Select after one box', async () => {
  const f = await fixture();
  try {
    const layer = f.doc.querySelector('.pdf-form-studio-layer')!;
    for (const drag of [false, true]) {
      f.tool('Text box');
      f.pointer(layer, 'pointerdown', drag ? 340 : 80, drag ? 250 : 180);
      if (drag) {
        f.pointer(layer, 'pointermove', 500, 300);
      }
      f.pointer(layer, 'pointerup', drag ? 500 : 80, drag ? 300 : 180);
      assert.equal(
        f.doc
          .querySelector<HTMLButtonElement>('button[aria-label^="Select"]')!
          .getAttribute('aria-pressed'),
        'true',
      );
      assert.equal(
        f.doc
          .querySelector<HTMLButtonElement>('button[aria-label^="Text box"]')!
          .getAttribute('aria-pressed'),
        'false',
      );
      const input = f.doc.activeElement as HTMLTextAreaElement;
      assert.equal(input.tagName, 'TEXTAREA');
      input.value = drag ? 'Dragged' : 'Clicked';
      input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
      const count = f.session.snapshot.fields.length;
      f.pointer(layer, 'pointerdown', 550, 450);
      f.pointer(layer, 'pointerup', 550, 450);
      assert.equal(f.session.snapshot.fields.length, count);
    }
    assert.deepEqual(
      f.session.snapshot.fields.map((field) => field.value),
      ['Clicked', 'Dragged'],
    );
  } finally {
    f.dispose();
  }
});

test('blank-space marquee selects mixed objects, moves as one group, cancels and undoes atomically', async () => {
  const f = await fixture();
  try {
    // Shapes and pictures join groups too; a separate arrow and picture are added by Shift+click.
    const shape = f.session.addShape({
      page: 1,
      kind: 'rectangle',
      box: [200, 640, 260, 670],
      color: [1, 0, 0],
      width: 2,
    });
    const arrow = f.session.addShape({
      page: 1,
      kind: 'arrow',
      start: [400, 300],
      end: [500, 350],
      color: [0, 0, 1],
      width: 2,
    });
    const picture = f.session.addImage({ page: 1, box: [400, 100, 460, 130], bytes: png(4, 2) });
    f.editor.refresh();
    const text = f.session.add(1, [80, 580, 180, 610], 14, true);
    f.session.setValue(text.name, 'Group answer');
    const stroke = f.session.addStroke(
      1,
      'scribble',
      [
        [230, 580],
        [260, 620],
        [290, 580],
      ],
      2,
    );
    const page = f.doc.querySelector('#page')!;
    f.pointer(page, 'pointerdown', 60, 160);
    f.pointer(page, 'pointermove', 310, 240);
    f.pointer(page, 'pointerup', 310, 240);
    assert.equal(f.doc.querySelectorAll('.is-multi-selected').length, 3);
    for (const [selector, x, y] of [
      [`[data-shape-id="${arrow.id}"] .pfs-shape-hit`, 450, 475],
      [`[data-image-id="${picture.id}"]`, 430, 685],
    ] as const) {
      const down = f.pointer(f.doc.querySelector(selector)!, 'pointerdown', x, y, true);
      assert.equal(down.defaultPrevented, true);
    }
    assert.deepEqual(
      (f.editor as unknown as { selection: { objects: { kind: string }[] } }).selection.objects
        .map((item) => item.kind)
        .sort(),
      ['image', 'ink', 'shape', 'shape', 'text'],
    );
    // Back to the marquee group for the move below.
    f.pointer(page, 'pointerdown', 60, 160);
    f.pointer(page, 'pointermove', 310, 240);
    f.pointer(page, 'pointerup', 310, 240);
    const originalText = [...text.widgets[0]!.rect];
    const originalInk = structuredClone(stroke.points);
    const frame = f.doc.querySelector('.pdf-form-studio-box')!;
    f.pointer(frame, 'pointerdown', 100, 200);
    f.pointer(page, 'pointermove', 130, 220);
    assert.deepEqual(
      text.widgets[0]!.rect,
      originalText,
      'drag preview must not change persistent state',
    );
    f.pointer(page, 'pointercancel');
    assert.deepEqual(text.widgets[0]!.rect, originalText);
    f.pointer(frame, 'pointerdown', 100, 200);
    f.pointer(page, 'pointermove', 130, 220);
    f.pointer(page, 'pointerup', 130, 220);
    assert.deepEqual(text.widgets[0]!.rect, [110, 560, 210, 590]);
    assert.deepEqual(
      f.session.snapshot.strokes[0]!.points,
      originalInk.map(([x, y]) => [x + 30, y - 20]),
    );
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [230, 620, 290, 650]);
    assert.equal(f.session.snapshot.shapes![0]!.id, shape.id);
    f.doc.body.dispatchEvent(f.key('z', { metaKey: true }));
    assert.deepEqual(f.session.snapshot.fields[0]!.widgets[0]!.rect, originalText);
    assert.deepEqual(f.session.snapshot.strokes[0]!.points, originalInk);
    f.session.redoStroke();
    await f.session.save();
    const reopened = await readTextPdf(f.bytes());
    assert.equal(reopened.fields[0]!.value, 'Group answer');
    assert.equal(reopened.strokes.length, 1);
    assert.equal(reopened.shapes!.length, 2);
    f.doc.body.dispatchEvent(f.key('Delete'));
    assert.equal(f.session.snapshot.fields.length, 0);
    assert.equal(f.session.snapshot.strokes.length, 0);
    assert.deepEqual(
      f.session.snapshot.shapes!.map((item) => item.id),
      [arrow.id],
    );
    f.session.undoStroke();
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(f.session.snapshot.strokes.length, 1);
    assert.equal(f.session.snapshot.shapes!.length, 2);
    assert.equal(f.session.snapshot.images!.length, 1);
  } finally {
    f.dispose();
  }
});

test('another view starting an ink action cancels a pending group drag without changing its geometry', async () => {
  const f = await fixture();
  try {
    const text = f.session.add(1, [80, 580, 180, 610], 14, true);
    f.session.setValue(text.name, 'Keep position');
    const page = f.doc.querySelector('#page')!;
    f.pointer(page, 'pointerdown', 60, 160);
    f.pointer(page, 'pointermove', 220, 240);
    f.pointer(page, 'pointerup', 220, 240);
    f.pointer(f.doc.querySelector('.pdf-form-studio-box')!, 'pointerdown', 100, 200);
    f.pointer(page, 'pointermove', 160, 260);
    const owner = {};
    assert(f.session.beginInkAction(owner));
    f.session.addStroke(
      1,
      'scribble',
      [
        [400, 400],
        [450, 450],
      ],
      2,
      undefined,
      owner,
    );
    f.pointer(page, 'pointerup', 160, 260);
    f.session.finishInkAction(false, owner);
    assert.deepEqual(text.widgets[0]!.rect, [80, 580, 180, 610]);
    assert.equal(f.session.snapshot.strokes.length, 1);
    assert.match(
      (f.doc.querySelector('.pdf-form-studio-box') as HTMLElement).style.translate,
      /^0px(?: 0px)?$/,
    );
  } finally {
    f.dispose();
  }
});

test('detected answers use Select, reuse fields and never create boxes from subsequent blank-page clicks', async () => {
  const f = await fixture();
  try {
    const rect = [80, 600, 340, 620] as [number, number, number, number];
    f.tool('Pen');
    f.editor.setAnswerLines([{ page: 1, rect }]);
    f.editor.addSuggestedField(1, rect);
    const first = f.session.snapshot.fields[0]!;
    assert.equal(
      f.doc
        .querySelector<HTMLButtonElement>('button[aria-label^="Select"]')!
        .getAttribute('aria-pressed'),
      'true',
    );
    assert.equal(
      f.doc
        .querySelector<HTMLButtonElement>('button[aria-label^="Text box"]')!
        .getAttribute('aria-pressed'),
      'false',
    );
    f.editor.addSuggestedField(1, rect);
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(f.session.snapshot.fields[0]!.name, first.name);
    const input = f.doc.activeElement as HTMLTextAreaElement;
    input.value = 'Keep this answer';
    input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    const layer = f.doc.querySelector('.pdf-form-studio-layer')!;
    f.pointer(layer, 'pointerdown', 150, 250);
    f.pointer(layer, 'pointerup', 150, 250);
    assert.equal(f.session.snapshot.fields.length, 1);
    const frame = f.doc.querySelector('.pdf-form-studio-box')!;
    for (const element of [frame, frame.querySelector('[data-resize="se"]')!, input]) {
      assert.equal(
        element.hasAttribute('aria-label'),
        false,
        'PDF objects do not trigger Obsidian hover labels',
      );
      assert.equal(element.hasAttribute('title'), false);
      const label = f.doc.getElementById(element.getAttribute('aria-labelledby')!);
      assert.equal(label?.hidden, true, 'screen-reader names remain available');
    }
    f.pointer(frame, 'pointerdown', 100, 180);
    assert.equal(f.doc.activeElement, input);
    assert.equal(input.readOnly, false);
    f.editor.addSuggestedField(1, rect);
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(f.session.snapshot.fields[0]!.value, 'Keep this answer');
    f.editor.setAnswerLines([]);
    input.blur();
    f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
    await pause(0);
    f.pointer(frame, 'pointerdown', 100, 180);
    assert.equal(f.doc.activeElement, input);
    await f.session.save();
    const reopened = await readTextPdf(f.bytes());
    assert.equal(reopened.fields.length, 1);
    assert.equal(reopened.fields[0]!.value, 'Keep this answer');
  } finally {
    f.dispose();
  }
});
test('Tab and Shift+Tab navigate detected lines in page order without duplicates, including offscreen pages', async () => {
  const f = await fixture(2);
  try {
    const a = { page: 1, rect: [80, 600, 340, 620] as [number, number, number, number] };
    const b = { page: 1, rect: [80, 540, 340, 560] as [number, number, number, number] };
    const c = { page: 2, rect: [80, 600, 340, 620] as [number, number, number, number] };
    f.editor.setAnswerLines([c, b, a]);
    f.editor.addSuggestedField(a.page, a.rect);
    const enter = (value: string) => {
      const input = f.doc.activeElement as HTMLTextAreaElement;
      input.value = value;
      input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
      return input.dataset.pdfField;
    };
    const tab = (shiftKey = false) => {
      const event = f.key('Tab', { shiftKey });
      f.doc.activeElement!.dispatchEvent(event);
      return event;
    };
    let escaped = 0;
    f.doc.addEventListener('keydown', () => escaped++);
    const first = enter('First');
    assert.equal(tab().defaultPrevented, true);
    const second = enter('Second');
    assert.equal(tab().defaultPrevented, true);
    const third = enter('Third');
    assert.equal(f.doc.activeElement!.closest('#page2')?.id, 'page2');
    assert.equal(f.session.snapshot.fields.length, 3);
    assert.equal(escaped, 0);
    tab(true);
    assert.equal((f.doc.activeElement as HTMLElement).dataset.pdfField, second);
    tab(true);
    assert.equal((f.doc.activeElement as HTMLElement).dataset.pdfField, first);
    assert.equal(tab(true).defaultPrevented, false);
    tab();
    tab();
    assert.equal((f.doc.activeElement as HTMLElement).dataset.pdfField, third);
    assert.equal(tab().defaultPrevented, false);
    assert.equal(f.session.snapshot.fields.length, 3);
    await f.session.save();
    const reopened = await readTextPdf(f.bytes());
    assert.deepEqual(
      reopened.fields.map((field) => field.value),
      ['First', 'Second', 'Third'],
    );
    assert.equal(reopened.fields[2]!.widgets[0]!.page, 2);
  } finally {
    f.dispose();
  }
});

test('answer navigation skips locked fields and cannot mutate a replacing or conflicted session', async () => {
  const f = await fixture();
  try {
    const lines = [620, 560, 500].map((top) => ({
      page: 1,
      rect: [80, top - 20, 340, top] as [number, number, number, number],
    }));
    const locked = f.session.add(1, lines[1]!.rect, 14, false);
    locked.readOnly = true;
    f.editor.setAnswerLines(lines);
    f.editor.addSuggestedField(1, lines[0]!.rect);
    const tab = () => {
      const event = f.key('Tab');
      f.doc.activeElement!.dispatchEvent(event);
      return event;
    };
    assert.equal(tab().defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.deepEqual(f.session.snapshot.fields[1]!.widgets[0]!.rect, lines[2]!.rect);
    assert.equal(locked.value, '');
    f.session.status = 'conflict';
    f.editor.addSuggestedField(1, lines[0]!.rect);
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.equal(tab().defaultPrevented, false);
    f.session.status = 'unsaved';
  } finally {
    f.dispose();
  }
});

test('consecutive detected lines create one persistent ruled answer with normal typing and additional rows', async () => {
  const f = await fixture();
  try {
    const lines = [620, 596, 572, 480].map((y) => ({
      page: 1,
      rect: [80, y, 340, y + 18] as [number, number, number, number],
    }));
    f.editor.setAnswerLines(lines);
    f.editor.addSuggestedField(1, lines[1]!.rect);
    const field = f.session.snapshot.fields[0]!;
    const input = f.doc.activeElement as HTMLTextAreaElement;
    const rect = [...field.widgets[0]!.rect];
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.deepEqual(field.ruled, { spacing: 24, rows: 3 });
    assert.equal(input.style.lineHeight, '24px');
    assert.equal(field.multiline, true);
    input.value = 'First ruled answer\nSecond line\nThird line';
    input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    assert.deepEqual(field.widgets[0]!.rect, rect, 'the original rows are retained while they fit');
    f.editor.addSuggestedField(1, lines[2]!.rect);
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(f.doc.activeElement, input);
    const enter = f.key('Enter');
    input.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, false);
    await f.session.save();
    const saved = (await readTextPdf(f.bytes())).fields[0]!;
    assert.equal(saved.value, input.value);
    assert.deepEqual(saved.ruled, field.ruled);
    assert.deepEqual(saved.widgets[0]!.rect, rect);
    input.value += '\nFourth line without a printed rule';
    input.selectionStart = input.selectionEnd = input.value.length;
    input.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    assert.equal(f.doc.activeElement, input);
    assert.equal(input.selectionStart, input.value.length);
    assert.equal(field.ruled?.rows, 4);
    assert.deepEqual(field.widgets[0]!.rect, [80, 548, 340, 638]);
    await f.session.save();
    assert.equal((await readTextPdf(f.bytes())).fields[0]!.value, input.value);
    input.dispatchEvent(f.key('Tab'));
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.equal(
      (f.doc.activeElement as HTMLElement).dataset.pdfField,
      f.session.snapshot.fields[1]!.name,
    );
    f.doc.activeElement!.dispatchEvent(f.key('Tab', { shiftKey: true }));
    assert.equal(f.doc.activeElement, input);
  } finally {
    f.dispose();
  }
});
test('selected PDF elements copy, paste and duplicate without intercepting text editing', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Copy me');
    f.editor.refresh();
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    const values = new Map<string, string>();
    const clipboardData = {
      setData(type: string, value: string) {
        values.set(type, value);
      },
      getData(type: string) {
        return values.get(type) ?? '';
      },
    };
    const copy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: clipboardData });
    frame.dispatchEvent(copy);
    assert.equal(copy.defaultPrevented, true);
    const paste = new f.doc.defaultView!.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: clipboardData });
    frame.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.equal(f.session.snapshot.fields[1]!.value, 'Copy me');
    const duplicate = f.key('d', { metaKey: true });
    frame.dispatchEvent(duplicate);
    assert.equal(duplicate.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 3);
    const input = frame.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-pdf-field]')!;
    input.setSelectionRange(0, 4);
    const nativeCopy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(nativeCopy, 'clipboardData', { value: clipboardData });
    input.dispatchEvent(nativeCopy);
    assert.equal(nativeCopy.defaultPrevented, false);
  } finally {
    f.dispose();
  }
});
test('selected drawing shortcuts use a keyboard target in an embedded PDF', async () => {
  const f = await fixture(1, true);
  try {
    f.session.addStroke(
      1,
      'scribble',
      [
        [80, 500],
        [120, 520],
      ],
      2,
    );
    f.editor.refresh();
    const drawing = f.doc.querySelector<SVGGElement>('.pdf-form-studio-ink-control')!;
    f.pointer(drawing, 'pointerdown', 100, 290);
    f.pointer(f.doc.querySelector('.pdf-form-studio-layer')!, 'pointerup', 100, 290);
    const proxy = f.doc.activeElement as HTMLTextAreaElement;
    assert.equal(proxy.classList.contains('pdf-form-studio-shortcut-proxy'), true);
    assert.equal(proxy.getAttribute('aria-label'), 'Selected PDF drawing');
    assert.equal(f.scopes.length, 1);
    for (const key of ['c', 'v', 'd']) {
      const event = f.key(key, { metaKey: true });
      f.doc.activeElement!.dispatchEvent(event);
      assert.equal(
        event.defaultPrevented,
        true,
        `⌘${key.toUpperCase()} should be handled for a drawing`,
      );
      await pause(0);
    }
    assert.equal(f.session.snapshot.strokes.length, 3);
    const selected = f.session.snapshot.strokes.at(-1)!;
    const before = structuredClone(selected.points);
    const arrow = f.key('ArrowRight');
    f.doc.activeElement!.dispatchEvent(arrow);
    assert.equal(arrow.defaultPrevented, true);
    assert.notDeepEqual(
      f.session.snapshot.strokes.find((stroke) => stroke.id === selected.id)!.points,
      before,
    );
  } finally {
    f.dispose();
  }
});
test('deleting a selected drawing releases its keyboard interaction so autosave can finish', async () => {
  const f = await fixture();
  try {
    f.session.addStroke(
      1,
      'scribble',
      [
        [80, 500],
        [120, 520],
      ],
      2,
    );
    f.editor.refresh();
    const drawing = f.doc.querySelector<SVGGElement>('.pdf-form-studio-ink-control')!;
    f.pointer(drawing, 'pointerdown', 100, 290);
    f.pointer(f.doc.querySelector('.pdf-form-studio-layer')!, 'pointerup', 100, 290);
    const proxy = f.doc.activeElement as HTMLTextAreaElement;
    assert.equal(proxy.getAttribute('aria-label'), 'Selected PDF drawing');
    const remove = f.key('Delete');
    proxy.dispatchEvent(remove);
    assert.equal(remove.defaultPrevented, true);
    assert.equal(f.session.snapshot.strokes.length, 0);
    assert.notEqual(f.doc.activeElement, proxy);
    await Promise.race([
      f.session.saveWhenIdle(),
      pause(1000).then(() => {
        throw new Error('Autosave remained blocked by the drawing proxy.');
      }),
    ]);
    assert.equal(f.session.status, 'saved');
  } finally {
    f.dispose();
  }
});
test('PDF answer shortcuts work with a caret while highlighted text retains native editing', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Copy me');
    f.editor.refresh();
    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    input.focus();
    input.setSelectionRange(7, 7);
    const duplicate = f.key('d', { metaKey: true });
    input.dispatchEvent(duplicate);
    assert.equal(duplicate.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.equal(f.doc.activeElement?.classList.contains('pdf-form-studio-shortcut-proxy'), true);
    const held = f.key('d', { metaKey: true, repeat: true });
    f.doc.activeElement!.dispatchEvent(held);
    assert.equal(held.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 2);

    input.focus();
    input.setSelectionRange(7, 7);
    const values = new Map<string, string>();
    const clipboardData = {
      setData(type: string, value: string) {
        values.set(type, value);
      },
      getData(type: string) {
        return values.get(type) ?? '';
      },
    };
    const copy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', { value: clipboardData });
    input.dispatchEvent(copy);
    assert.equal(copy.defaultPrevented, true);
    const paste = new f.doc.defaultView!.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: clipboardData });
    input.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 3);

    input.focus();
    input.setSelectionRange(0, 4);
    const textCopy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(textCopy, 'clipboardData', { value: clipboardData });
    input.dispatchEvent(textCopy);
    assert.equal(textCopy.defaultPrevented, false);
    const textPaste = new f.doc.defaultView!.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(textPaste, 'clipboardData', { value: clipboardData });
    input.dispatchEvent(textPaste);
    assert.equal(textPaste.defaultPrevented, false);
  } finally {
    f.dispose();
  }
});
test('another PDF toolbar releases the first embed shortcut scope while its own popover retains it', async () => {
  const f = await fixture(1, true);
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'First PDF');
    f.editor.refresh();
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    assert.equal(f.scopes.length, 1);
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    assert(f.doc.querySelector('.pfs-tool-popover'));
    assert.equal(f.scopes.length, 1, 'opening this PDF toolbar popover keeps its selection');
    f.doc
      .querySelector<HTMLButtonElement>('.pfs-tool-popover [aria-label="Close tool settings"]')!
      .click();
    frame.focus();
    assert.equal(f.scopes.length, 1);

    const otherToolbar = f.doc.createElement('div');
    otherToolbar.className = 'pdf-form-studio-toolbar';
    const otherButton = f.doc.createElement('button');
    otherToolbar.append(otherButton);
    f.doc.body.append(otherToolbar);
    f.pointer(otherButton, 'pointerdown');
    assert.equal(
      f.scopes.length,
      0,
      'pointer input in another PDF toolbar releases the first scope',
    );
    frame.focus();
    assert.equal(f.scopes.length, 1);
    otherButton.focus();
    assert.equal(
      f.scopes.length,
      0,
      'keyboard focus in another PDF toolbar releases the first scope',
    );
    assert.equal(f.session.snapshot.fields.length, 1);
  } finally {
    f.dispose();
  }
});
test('a delayed PDF paste is canceled when another object is selected', async () => {
  const f = await fixture(1, true);
  try {
    const first = f.session.add(1, [80, 580, 240, 610], 12, true);
    const second = f.session.add(1, [80, 520, 240, 550], 12, true);
    f.session.setValue(first.name, 'First');
    f.session.setValue(second.name, 'Second');
    f.editor.refresh();
    let text = '';
    let finishRead: ((value: string) => void) | undefined;
    Object.defineProperty(f.doc.defaultView!.navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          text = value;
        },
        readText: () =>
          new Promise<string>((resolve) => {
            finishRead = resolve;
          }),
      },
    });
    const frames = f.doc.querySelectorAll<HTMLElement>('.pdf-form-studio-box');
    frames[0]!.focus();
    const shortcut = (key: string) =>
      f.doc.activeElement!.dispatchEvent(f.key(key, { metaKey: true }));
    shortcut('c');
    await pause(0);
    shortcut('v');
    await pause(0);
    assert(finishRead);
    frames[1]!.focus();
    finishRead(text);
    await pause(0);
    assert.equal(f.session.snapshot.fields.length, 2);
  } finally {
    f.dispose();
  }
});
test('menu copy keeps token provenance for keyboard paste with identical external text', async () => {
  const f = await fixture(1, true);
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Yes');
    f.editor.refresh();
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    const values = new Map<string, string>();
    const nativeCopy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(nativeCopy, 'clipboardData', {
      value: {
        setData(type: string, value: string) {
          values.set(type, value);
        },
      },
    });
    frame.dispatchEvent(nativeCopy);
    assert.equal(nativeCopy.defaultPrevented, true);
    assert.match(values.get('text/html')!, /data-pdf-editor-objects/);
    let items = [
      { types: ['text/html'], getType: async () => new Blob([values.get('text/html')!]) },
    ];
    Object.defineProperty(f.doc.defaultView!.navigator, 'clipboard', {
      configurable: true,
      value: {
        read: async () => items,
        readText: async () => 'Yes',
      },
    });
    const paste = () => f.doc.activeElement!.dispatchEvent(f.key('v', { metaKey: true }));
    paste();
    await pause(0);
    assert.equal(f.session.snapshot.fields.length, 2);
    assert.equal(
      f.session.snapshot.fields[1]!.widgets[0]!.rect[2] -
        f.session.snapshot.fields[1]!.widgets[0]!.rect[0],
      160,
    );
    items = [{ types: ['text/plain'], getType: async () => new Blob(['Yes']) }];
    paste();
    await pause(0);
    assert.equal(f.session.snapshot.fields.length, 3);
    assert.equal(f.session.snapshot.fields[2]!.value, 'Yes');
    assert.equal(
      f.session.snapshot.fields[2]!.widgets[0]!.rect[2] -
        f.session.snapshot.fields[2]!.widgets[0]!.rect[0],
      300,
    );
  } finally {
    f.dispose();
  }
});
test('menu paste waits for a copied drawing token instead of creating a fallback text box', async () => {
  const f = await fixture(1, true);
  try {
    const view = f.doc.defaultView!;
    class FakeClipboardItem {
      readonly types: string[];
      private readonly values: Record<string, Blob>;
      constructor(values: Record<string, Blob>) {
        this.values = values;
        this.types = Object.keys(values);
      }
      async getType(type: string) {
        return this.values[type]!;
      }
    }
    Object.defineProperty(view, 'ClipboardItem', { value: FakeClipboardItem });
    let plainText = 'Earlier clipboard content';
    let items: FakeClipboardItem[] = [];
    let completeWrite: (() => Promise<void>) | undefined;
    Object.defineProperty(view.navigator, 'clipboard', {
      configurable: true,
      value: {
        write: (value: FakeClipboardItem[]) =>
          new Promise<void>((resolve) => {
            completeWrite = async () => {
              items = value;
              plainText = await value[0]!.getType('text/plain').then((blob) => blob.text());
              resolve();
            };
          }),
        read: async () => items,
        writeText: async (value: string) => {
          plainText = value;
        },
        readText: async () => plainText,
      },
    });
    f.session.addStroke(
      1,
      'scribble',
      [
        [80, 500],
        [120, 520],
      ],
      2,
    );
    f.editor.refresh();
    const drawing = f.doc.querySelector<SVGGElement>('.pdf-form-studio-ink-control')!;
    f.pointer(drawing, 'pointerdown', 100, 290);
    f.pointer(f.doc.querySelector('.pdf-form-studio-layer')!, 'pointerup', 100, 290);
    const proxy = f.doc.activeElement as HTMLTextAreaElement;
    proxy.dispatchEvent(f.key('c', { metaKey: true }));
    assert(completeWrite);
    const paste = new view.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', {
      value: {
        getData(type: string) {
          return type === 'text/plain' ? plainText : '';
        },
      },
    });
    proxy.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    await completeWrite();
    await pause(0);
    assert.equal(plainText, 'PDF Editor elements');
    assert.equal(f.session.snapshot.strokes.length, 2);
    assert.equal(f.session.snapshot.fields.length, 0);
    items = [new FakeClipboardItem({ 'text/plain': new Blob([plainText]) })];
    const externalPaste = new view.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(externalPaste, 'clipboardData', {
      value: {
        getData(type: string) {
          return type === 'text/plain' ? plainText : '';
        },
      },
    });
    proxy.dispatchEvent(externalPaste);
    await pause(0);
    assert.equal(f.session.snapshot.strokes.length, 2);
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(f.session.snapshot.fields[0]!.value, 'PDF Editor elements');
  } finally {
    f.dispose();
  }
});
test('PDF element shortcuts still work when Obsidian has no Clipboard API', async () => {
  const f = await fixture(1, true);
  try {
    Object.defineProperty(f.doc.defaultView!.navigator, 'clipboard', { value: undefined });
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Internal copy');
    f.editor.refresh();
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    for (const letter of ['c', 'v']) {
      const event = f.key(letter, { metaKey: true });
      frame.dispatchEvent(event);
      assert(event.defaultPrevented);
    }
    await pause(0);
    assert.equal(f.session.snapshot.fields.length, 2);
  } finally {
    f.dispose();
  }
});
test('leaving Obsidian invalidates an internal PDF copy without Clipboard API', async () => {
  const f = await fixture(1, true);
  try {
    Object.defineProperty(f.doc.defaultView!.navigator, 'clipboard', { value: undefined });
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Old PDF copy');
    f.editor.refresh();
    f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!.focus();
    const shortcut = (key: string) =>
      f.doc.activeElement!.dispatchEvent(f.key(key, { metaKey: true }));
    shortcut('c');
    f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
    shortcut('v');
    await pause(0);
    assert.equal(f.session.snapshot.fields.length, 1);
  } finally {
    f.dispose();
  }
});
test('Save shortcut remains scoped to the PDF after its toolbar floats outside the editor', async () => {
  const f = await fixture();
  try {
    const host = f.doc.createElement('div');
    host.className = 'pfs-floating-toolbar';
    const navigation = host.appendChild(f.doc.createElement('button'));
    const search = host.appendChild(f.doc.createElement('input'));
    host.append(f.doc.querySelector('#tools')!);
    f.doc.body.append(host);
    let saves = 0;
    (f.editor as unknown as { save(): Promise<void> }).save = async () => {
      saves++;
    };
    for (const target of [navigation, search]) {
      const event = f.key('s', { metaKey: true });
      target.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
    }
    assert.equal(saves, 2);
    const outside = f.key('s', { metaKey: true });
    f.doc.querySelector('#outside')!.dispatchEvent(outside);
    assert.equal(outside.defaultPrevented, false);
  } finally {
    f.dispose();
  }
});

test('HTML object copies preserve whitespace safely without inline styles', async () => {
  const f = await fixture();
  try {
    const value = '\nFirst  line\n\n<b>literal & safe</b>\tend\n';
    const field = f.session.add(1, [80, 500, 300, 610], 12, true);
    f.session.setValue(field.name, value);
    f.editor.refresh();
    const frame = f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!;
    frame.focus();
    const values = new Map<string, string>();
    const copy = new f.doc.defaultView!.Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(copy, 'clipboardData', {
      value: {
        setData(type: string, text: string) {
          values.set(type, text);
        },
      },
    });
    frame.dispatchEvent(copy);
    assert.equal(copy.defaultPrevented, true);
    assert.equal(values.get('text/plain'), value);
    const parsed = new f.doc.defaultView!.DOMParser().parseFromString(
      values.get('text/html')!,
      'text/html',
    );
    assert(parsed.querySelector('pre > span[data-pdf-editor-objects]'));
    assert.equal(parsed.body.textContent, value);
    assert.equal(parsed.querySelector('[style], b, script'), null);
  } finally {
    f.dispose();
  }
});

test('host-first preview shortcuts undo unselected drawings once, retain redo after deletion and release the note', async () => {
  for (const modifier of ['metaKey', 'ctrlKey']) {
    const f = await fixture(1, true, 0, undefined, undefined, undefined, true);
    try {
      f.tool('Pen');
      const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
      for (const x of [80, 180]) {
        f.pointer(layer, 'pointerdown', x, 200);
        f.pointer(layer, 'pointermove', x + 30, 220);
        f.pointer(layer, 'pointerup', x + 30, 220);
      }
      assert.equal(f.session.snapshot.strokes.length, 2);
      assert.equal(f.doc.activeElement, layer);
      assert.equal(
        f.scopes.length,
        1,
        'a focused canvas owns the host scope without an object selection',
      );
      const shortcut = (options: KeyboardEventInit = {}) => {
        const event = f.key('z', { [modifier]: true, ...options });
        f.doc.activeElement!.dispatchEvent(event);
        return event;
      };
      assert.equal(shortcut().defaultPrevented, true);
      assert.equal(f.session.snapshot.strokes.length, 1);
      assert.equal(shortcut({ repeat: true }).defaultPrevented, true);
      assert.equal(f.session.snapshot.strokes.length, 1);
      shortcut();
      assert.equal(f.session.snapshot.strokes.length, 0);
      shortcut();
      assert.equal(f.noteUndos(), 0, 'empty PDF history cannot undo the note');
      shortcut({ shiftKey: true });
      assert.equal(f.session.snapshot.strokes.length, 1);
      assert.equal(f.noteUndos(), 0);
      const outside = f.doc.querySelector<HTMLButtonElement>('#outside')!;
      f.pointer(outside, 'pointerdown');
      outside.focus();
      assert.equal(f.scopes.length, 0);
      shortcut();
      assert.equal(f.noteUndos(), 1);
      layer.focus();
      assert.equal(f.scopes.length, 1);
      f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
      assert.equal(f.scopes.length, 0);
      f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('focus'));
      assert.equal(f.scopes.length, 1);
      await f.session.saveWhenIdle();
      assert.equal((await readTextPdf(f.bytes())).strokes.length, 1);
      const task = getDocument({ data: f.bytes().slice() });
      try {
        const saved = await task.promise;
        const annotations = await (await saved.getPage(1)).getAnnotations();
        assert.equal(
          annotations.filter((annotation) => annotation.subtype === 'Ink').length,
          1,
          'PDF.js independently sees the single redone drawing',
        );
      } finally {
        await task.destroy();
      }
    } finally {
      f.dispose();
    }
  }
});

test('an editor constructed after window handoff waits for owning-window focus before pushing its scope', async () => {
  for (const windowFocused of [false, true]) {
    const f = await fixture(1, true, 0, undefined, undefined, undefined, true, {
      windowFocused,
      pdfFocused: true,
    });
    try {
      assert.equal(
        f.doc.activeElement,
        f.native.pages()[0]!.div,
        'an inactive window can retain its PDF focus target during loading',
      );
      assert.equal(f.doc.hasFocus(), windowFocused);
      assert.equal(
        f.scopes.length,
        windowFocused ? 1 : 0,
        'session synchronization must respect actual initial window focus',
      );
      f.editor.refresh();
      assert.equal(f.scopes.length, windowFocused ? 1 : 0);
      for (let i = 0; i < 2; i++) {
        f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('focus'));
      }
      assert.equal(f.scopes.length, 1, 'returning to the owner pushes one scope');
      f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
      f.editor.refresh();
      assert.equal(
        f.scopes.length,
        0,
        'handoff releases the scope even after later synchronization',
      );
    } finally {
      f.dispose();
      assert.equal(f.scopes.length, 0);
    }
  }
});

test('host-first preview routing preserves typing undo and guards toolbar, composition and disposal', async () => {
  const f = await fixture(1, true, 0, undefined, undefined, undefined, true);
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Typing');
    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    input.focus();
    const shortcut = (target: Element, options: KeyboardEventInit = {}) => {
      const event = f.key('z', { metaKey: true, ...options });
      target.dispatchEvent(event);
      return event;
    };
    assert.equal(shortcut(input).defaultPrevented, false);
    assert.equal(f.noteUndos(), 0);
    assert.equal(field.value, 'Typing');
    const pen = f.doc.querySelector<HTMLButtonElement>('[aria-label^="Pen"]')!;
    pen.focus();
    assert.equal(shortcut(pen, { isComposing: true }).defaultPrevented, false);
    assert.equal(f.session.snapshot.fields.length, 1);
    assert.equal(shortcut(pen).defaultPrevented, true);
    assert.equal(f.session.snapshot.fields.length, 0);
    assert.equal(f.noteUndos(), 0);
    const toolbar = f.doc.querySelector<HTMLElement>('.pdf-form-studio-toolbar')!;
    f.doc.body.append(toolbar);
    pen.focus();
    shortcut(pen, { shiftKey: true });
    assert.equal(f.session.snapshot.fields.length, 1);
  } finally {
    f.dispose();
    assert.equal(f.scopes.length, 0);
  }
});

test('Live Preview note keyboard targets undo the selected PDF, and typing in the note releases ownership', async () => {
  const f = await fixture(1, true);
  try {
    const field = f.session.add(1, [80, 580, 240, 610], 12, true);
    f.session.setValue(field.name, 'Selected');
    f.session.moveObjects([{ kind: 'text', id: field.name }], [10, 0]);
    f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!.focus();
    const note = f.doc.createElement('div');
    note.contentEditable = 'true';
    note.tabIndex = 0;
    f.doc.body.append(note);
    const undo = f.key('z', { metaKey: true });
    note.dispatchEvent(undo);
    assert.equal(undo.defaultPrevented, true);
    assert.equal(f.session.snapshot.fields[0]!.widgets[0]!.rect[0], 80);
    note.focus();
    const own = f.key('z', { metaKey: true });
    note.dispatchEvent(own);
    assert.equal(own.defaultPrevented, false);
  } finally {
    f.dispose();
  }
});

test('undoing the focused drawing or text box retains PDF focus for a real subsequent redo', async () => {
  for (const kind of ['ink', 'text'] as const) {
    const f = await fixture(1, true);
    try {
      if (kind === 'ink') {
        f.session.addStroke(
          1,
          'scribble',
          [
            [80, 500],
            [120, 520],
          ],
          2,
        );
        f.editor.refresh();
        const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
        f.pointer(f.doc.querySelector('[data-pdf-stroke]')!, 'pointerdown', 100, 290);
        f.pointer(layer, 'pointerup', 100, 290);
      } else {
        const field = f.session.add(1, [80, 580, 240, 610], 12, true);
        f.session.setValue(field.name, 'Undo creation');
        f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!.focus();
      }
      const shortcut = (redo: boolean) => {
        const event = f.key('z', { metaKey: true, shiftKey: redo });
        f.doc.activeElement!.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true);
      };
      shortcut(false);
      assert.equal(f.session.snapshot[kind === 'ink' ? 'strokes' : 'fields'].length, 0);
      assert.equal(f.doc.activeElement!.classList.contains('pdf-form-studio-layer'), true);
      shortcut(true);
      assert.equal(f.session.snapshot[kind === 'ink' ? 'strokes' : 'fields'].length, 1);
    } finally {
      f.dispose();
    }
  }
});

test('selected ink resize previews cancel cleanly and a completed gesture is one undoable saved edit', async () => {
  const f = await fixture();
  try {
    const stroke = f.session.addStroke(
      1,
      'scribble',
      [
        [100, 500],
        [160, 550],
        [200, 500],
      ],
      2,
    );
    await f.session.save();
    const before = structuredClone(stroke);
    const group = f.doc.querySelector<SVGGElement>('[data-pdf-stroke]')!;
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    f.pointer(group, 'pointerdown', 150, 300);
    f.pointer(layer, 'pointerup', 150, 300);
    const handle = group.querySelector<SVGRectElement>('[data-ink-resize="se"]')!;
    assert(handle.classList.contains('is-selected'));
    f.pointer(handle, 'pointerdown', 201, 301);
    f.pointer(layer, 'pointermove', 250, 330);
    assert.deepEqual(
      f.session.snapshot.strokes[0]!.points,
      before.points,
      'preview never changes the document',
    );
    f.pointer(layer, 'pointercancel');
    assert.deepEqual(f.session.snapshot.strokes[0]!.points, before.points);
    f.pointer(handle, 'pointerdown', 201, 301);
    f.pointer(layer, 'pointermove', 250, 330);
    f.pointer(layer, 'pointerup', 250, 330);
    assert.notDeepEqual(f.session.snapshot.strokes[0]!.points, before.points);
    assert.equal(f.session.snapshot.strokes[0]!.width, before.width);
    assert.equal(f.session.snapshot.strokes[0]!.id, before.id);
    f.session.undoStroke();
    assert.deepEqual(f.session.snapshot.strokes[0]!.points, before.points);
    f.session.redoStroke();
    await f.session.save();
    assert.equal((await readTextPdf(f.bytes())).strokes[0]!.id, before.id);
  } finally {
    f.dispose();
  }
});

test('snap-to-text creates separate editable marks per row with one shared history entry and freehand fallback', async () => {
  const f = await fixture();
  try {
    let measurements = 0;
    const pages = f.native.pages();
    pages[0]!.getTextWords = () => {
      measurements++;
      return [
        { start: [50, 600], end: [150, 600], height: 14, order: 0 },
        { start: [50, 575], end: [150, 575], height: 14, order: 1 },
      ];
    };
    f.native.pages = () => pages;
    f.editor.refresh();
    f.tool('Highlighter');
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    f.doc.querySelector<HTMLButtonElement>('[aria-label="Snap to text"]')!.click();
    f.doc.querySelector<HTMLButtonElement>('[aria-label="Close tool settings"]')!.click();
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    f.pointer(layer, 'pointerdown', 60, 200);
    f.pointer(layer, 'pointermove', 140, 200);
    f.pointer(layer, 'pointermove', 140, 225);
    f.pointer(layer, 'pointerup', 60, 225);
    assert.equal(measurements, 1, 'geometry is captured once for a complete gesture');
    assert.equal(f.session.snapshot.strokes.length, 2);
    assert(f.session.snapshot.strokes.every((stroke) => stroke.points.length === 2));
    f.session.undoStroke();
    assert.equal(f.session.snapshot.strokes.length, 0);
    f.session.redoStroke();
    assert.equal(f.session.snapshot.strokes.length, 2);
    f.pointer(layer, 'pointerdown', 20, 500);
    f.pointer(layer, 'pointerup', 100, 500);
    assert.equal(f.session.snapshot.strokes.length, 3);
    assert.deepEqual(f.session.snapshot.strokes[2]!.points, [
      [20, 300],
      [100, 300],
    ]);
  } finally {
    f.dispose();
  }
});

test('resize interruptions preserve redo and release autosave without partial geometry', async () => {
  const f = await fixture();
  try {
    const stroke = f.session.addStroke(
      1,
      'scribble',
      [
        [100, 500],
        [200, 550],
      ],
      2,
    );
    await f.session.save();
    f.session.moveStroke(stroke.id, [10, 0]);
    f.session.undoStroke();
    assert(f.session.canRedoStroke);
    const points = structuredClone(f.session.snapshot.strokes[0]!.points);
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    const select = () => {
      const group = f.doc.querySelector<SVGGElement>('[data-pdf-stroke]')!;
      f.pointer(group, 'pointerdown', 150, 275);
      f.pointer(layer, 'pointerup', 150, 275);
      return group.querySelector<SVGRectElement>('[data-ink-resize="se"]')!;
    };
    for (const cancel of ['escape', 'blur', 'capture', 'focus', 'tool', 'viewport']) {
      const handle = select();
      f.pointer(handle, 'pointerdown', 202, 302);
      f.pointer(layer, 'pointermove', 250, 330);
      if (cancel === 'escape') {
        layer.dispatchEvent(f.key('Escape'));
      }
      if (cancel === 'blur') {
        f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
      }
      if (cancel === 'capture') {
        layer.releasePointerCapture(1);
        layer.dispatchEvent(new f.doc.defaultView!.Event('lostpointercapture'));
      }
      if (cancel === 'focus') {
        f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
      }
      if (cancel === 'tool') {
        f.tool('Text box');
      }
      if (cancel === 'viewport') {
        f.viewports[0]!.width += 1;
        f.pointer(layer, 'pointerup', 250, 330);
        f.viewports[0]!.width -= 1;
      }
      assert.deepEqual(f.session.snapshot.strokes[0]!.points, points, cancel);
      assert(f.session.canRedoStroke, cancel);
      f.doc.querySelector<HTMLButtonElement>('#outside')!.focus();
      f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('focus'));
      await f.session.saveWhenIdle();
      f.tool('Select');
    }
  } finally {
    f.dispose();
  }
});

test('snapped marker preview and saved PDF use the selected thickness as a minimum', async () => {
  for (const width of [8, 22]) {
    const f = await fixture();
    try {
      const pages = f.native.pages();
      pages[0]!.getTextWords = () => [
        { start: [50, 600], end: [150, 600], height: 18, order: 0 },
        { start: [50, 570], end: [150, 570], height: 18, order: 1 },
      ];
      f.native.pages = () => pages;
      f.editor.refresh();
      f.tool('Highlighter');
      f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
      if (width === 8) {
        // Thickness slider and double-click editor sync with presets and re-apply custom sizes.
        const wrap = f.doc.querySelector<HTMLElement>('.pfs-widths .pfs-size-value-wrap')!;
        const valueLabel = () => f.doc.querySelector('.pfs-widths .pfs-size-value')!.textContent;
        const value = () =>
          f.doc.querySelector('.pfs-properties-button .pfs-tool-value')!.textContent;
        const type = (text: string, key = 'Enter') => {
          wrap.dispatchEvent(new f.doc.defaultView!.MouseEvent('dblclick', { bubbles: true }));
          const edit = wrap.querySelector<HTMLInputElement>('.pfs-size-edit')!;
          edit.value = text;
          edit.dispatchEvent(f.key(key));
        };
        type('37');
        assert.equal(value(), '37 pt');
        assert.equal(valueLabel(), '37');
        f.doc.querySelector<HTMLButtonElement>('[aria-label="14 point line"]')!.click();
        assert.equal(value(), '14 pt');
        assert.equal(valueLabel(), '14');
        type('25', 'Escape');
        assert.equal(value(), '14 pt', 'Escape cancels direct edit');
        type('37');
        assert.equal(value(), '37 pt');
      }
      f.doc.querySelector<HTMLButtonElement>(`[aria-label="${width} point line"]`)!.click();
      f.doc.querySelector<HTMLButtonElement>('[aria-label="Snap to text"]')!.click();
      f.doc.querySelector<HTMLButtonElement>('[aria-label="Close tool settings"]')!.click();
      const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
      f.pointer(layer, 'pointerdown', 60, 200);
      f.pointer(layer, 'pointermove', 140, 200);
      f.pointer(layer, 'pointermove', 140, 230);
      await pause(30);
      const previews = [
        ...f.doc.querySelectorAll<SVGPathElement>('.pdf-form-studio-stroke-preview'),
      ].filter((path) => path.hasAttribute('d'));
      assert.equal(previews.length, 2);
      assert(
        previews.every((path) => Number(path.getAttribute('stroke-width')) === Math.max(18, width)),
      );
      f.pointer(layer, 'pointerup', 60, 230);
      await f.session.saveWhenIdle();
      const snapshot = await readTextPdf(f.bytes());
      assert.equal(snapshot.strokes.length, 2);
      assert(snapshot.strokes.every((stroke) => stroke.width === Math.max(18, width)));
      const task = getDocument({ data: f.bytes().slice() });
      try {
        const page = await (await task.promise).getPage(1);
        const annotations = await page.getAnnotations();
        const ink = annotations.filter((annotation) => annotation.subtype === 'Ink');
        assert.equal(ink.length, 2);
        assert(
          ink.every(
            (annotation) =>
              annotation.hasAppearance && annotation.borderStyle.width === Math.max(18, width),
          ),
        );
      } finally {
        await task.destroy();
      }
      f.session.undoStroke();
      assert.equal(f.session.snapshot.strokes.length, 0);
      f.session.redoStroke();
      assert.equal(f.session.snapshot.strokes.length, 2);
      f.pointer(layer, 'pointerdown', 20, 500);
      f.pointer(layer, 'pointerup', 100, 500);
      assert.equal(
        f.session.snapshot.strokes[2]!.width,
        width,
        'freehand fallback keeps the chosen thickness',
      );
    } finally {
      f.dispose();
    }
  }
});

test('pen strokes and IME composition hold the gesture guard to defer autosave until finished', async () => {
  const f = await fixture();
  try {
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    f.tool('Pen');
    f.pointer(layer, 'pointerdown', 60, 200);
    f.pointer(layer, 'pointermove', 160, 220);
    // Even if an edit exists while drawing is active, autosave stays deferred until pointerup.
    const box = f.session.add(1, [40, 500, 240, 540], 14, true);
    f.session.setValue(box.name, 'Pending beside stroke');
    f.session.scheduleAutosave(20, 10_000);
    await pause(50);
    assert.equal(f.writes(), 0);
    f.pointer(layer, 'pointerup', 160, 220);
    f.session.scheduleAutosave(20, 10_000);
    await pause(60);
    assert.equal(f.writes(), 1);

    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${box.name}"]`)!;
    input.focus();
    input.dispatchEvent(new f.doc.defaultView!.Event('compositionstart', { bubbles: true }));
    f.session.setValue(box.name, 'Composing');
    f.session.scheduleAutosave(20, 10_000);
    await pause(50);
    assert.equal(f.writes(), 1, 'IME composition must defer autosave until compositionend');
    input.value = 'Composed';
    input.dispatchEvent(new f.doc.defaultView!.Event('compositionend', { bubbles: true }));
    f.session.scheduleAutosave(20, 10_000);
    await pause(60);
    assert.equal(f.writes(), 2);
    assert.equal((await readTextPdf(f.bytes())).fields[0]!.value, 'Composed');

    // Whole-page teardown during active composition must release its gesture guard.
    input.dispatchEvent(new f.doc.defaultView!.Event('compositionstart', { bubbles: true }));
    const oldPage = f.doc.querySelector('#page')!;
    const replacement = f.doc.createElement('div');
    replacement.id = 'page';
    oldPage.replaceWith(replacement);
    f.editor.refresh();
    f.session.setValue(box.name, 'After page teardown');
    f.session.scheduleAutosave(20, 10_000);
    await pause(60);
    assert.equal(f.writes(), 3);
    assert.equal((await readTextPdf(f.bytes())).fields[0]!.value, 'After page teardown');
  } finally {
    f.dispose();
  }
});

test('checkboxes, radio buttons and dropdowns are clickable on the page and autosave', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const form = pdf.getForm();
  form.createCheckBox('agree').addToPage(page, { x: 40, y: 700, width: 16, height: 16 });
  const radio = form.createRadioGroup('size');
  radio.addOptionToPage('small', page, { x: 40, y: 650, width: 14, height: 14 });
  radio.addOptionToPage('large', page, { x: 90, y: 650, width: 14, height: 14 });
  const dropdown = form.createDropdown('country');
  dropdown.addOptions(['Germany', 'Austria']);
  dropdown.addToPage(page, { x: 40, y: 600, width: 160, height: 20 });
  const listBox = form.createOptionList('topic');
  listBox.addOptions(['Forms', 'Shapes']);
  listBox.addToPage(page, { x: 300, y: 560, width: 160, height: 60 });
  const locked = form.createCheckBox('locked');
  locked.addToPage(page, { x: 40, y: 550, width: 16, height: 16 });
  locked.enableReadOnly();
  const f = await fixture(1, false, 0, await pdf.save());
  try {
    const checkbox = f.doc.querySelector<HTMLButtonElement>('button.pfs-choice-checkbox')!;
    assert.ok(checkbox, 'editable checkbox is painted');
    assert.equal(
      f.doc.querySelectorAll('button.pfs-choice-checkbox').length,
      1,
      'read-only stays in background',
    );
    assert.equal(checkbox.getAttribute('aria-checked'), 'false');
    // Placed over the PDF widget rectangle, including pdf-lib's half-border padding.
    assert.deepEqual(
      [checkbox.style.left, checkbox.style.top, checkbox.style.width, checkbox.style.height],
      ['39.5px', '83.5px', '17px', '17px'],
    );
    checkbox.click();
    assert.equal(checkbox.getAttribute('aria-checked'), 'true');
    assert.equal(checkbox.textContent, '✔');
    checkbox.click();
    assert.equal(checkbox.getAttribute('aria-checked'), 'false');
    checkbox.click();

    const radios = [...f.doc.querySelectorAll<HTMLButtonElement>('button.pfs-choice-radio')];
    assert.equal(radios.length, 2);
    radios[1]!.click();
    assert.deepEqual(
      radios.map((button) => button.getAttribute('aria-checked')),
      ['false', 'true'],
    );
    radios[0]!.click();
    assert.deepEqual(
      radios.map((button) => button.getAttribute('aria-checked')),
      ['true', 'false'],
    );

    // A list box shows its options in place, with nothing chosen yet.
    const listSelect = f.doc.querySelector<HTMLSelectElement>(
      '.pfs-choice-list select.pfs-choice-select',
    )!;
    assert.deepEqual(
      [
        [...listSelect.options].map((option) => option.value),
        listSelect.size,
        listSelect.selectedIndex,
      ],
      [['Forms', 'Shapes'], 2, -1],
    );
    // The clear button returns a list box to no selection.
    const clear = f.doc.querySelector<HTMLButtonElement>('.pfs-choice-list .pfs-choice-clear')!;
    assert.equal(clear.hidden, true);
    listSelect.value = 'Shapes';
    listSelect.dispatchEvent(new f.doc.defaultView!.Event('change', { bubbles: true }));
    const topic = () => f.session.snapshot.choices!.find((field) => field.name === 'topic')!.value;
    assert.equal(topic(), 'Shapes');
    assert.equal(clear.hidden, false);
    clear.click();
    assert.equal(topic(), '');
    assert.equal(listSelect.selectedIndex, -1);
    const select = f.doc.querySelector<HTMLSelectElement>(
      '.pfs-choice-dropdown select.pfs-choice-select',
    )!;
    assert.deepEqual(
      [...select.options].map((option) => option.value),
      ['', 'Germany', 'Austria'],
    );
    select.value = 'Austria';
    select.dispatchEvent(new f.doc.defaultView!.Event('change', { bubbles: true }));
    assert.equal(
      f.session.snapshot.choices!.find((field) => field.name === 'country')!.value,
      'Austria',
    );

    // Undo reverts the last choice and the control follows.
    f.session.undoStroke();
    f.editor.refresh();
    assert.equal(select.value, '');

    select.value = 'Germany';
    select.dispatchEvent(new f.doc.defaultView!.Event('change', { bubbles: true }));
    await pause(1100);
    await f.session.save();
    assert.equal(f.session.status, 'saved');
    const saved = (await PDFDocument.load(f.bytes())).getForm();
    assert.equal(saved.getCheckBox('agree').isChecked(), true);
    assert.equal(saved.getRadioGroup('size').getSelected(), 'small');
    assert.deepEqual(saved.getDropdown('country').getSelected(), ['Germany']);
    assert.equal(saved.getCheckBox('locked').isChecked(), false);
  } finally {
    f.dispose();
  }
});

test('selected PDF text is highlighted, commented and saved; notes are placed with the note tool', async () => {
  const f = await fixture();
  try {
    const page = f.doc.querySelector<HTMLElement>('#page')!;
    const textLayer = f.doc.createElement('div');
    textLayer.className = 'textLayer pfs-text-layer';
    const span = f.doc.createElement('span');
    span.textContent = 'Important sentence';
    textLayer.append(span);
    page.prepend(textLayer);
    // jsdom has no layout: the selection covers one text line at y 100-114 (viewport px).
    const range = f.doc.createRange();
    range.selectNodeContents(span);
    Object.assign(f.doc.defaultView!.Range.prototype, {
      getClientRects: () => [
        { left: 50, right: 150, top: 100, bottom: 114, width: 100, height: 14 },
        { left: 150, right: 220, top: 100.5, bottom: 113.5, width: 70, height: 13 },
      ],
    });
    const selection = f.doc.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    f.pointer(span, 'pointerup');
    await pause(5);
    const bar = f.doc.querySelector<HTMLElement>('.pfs-selection-bar')!;
    assert.ok(bar, 'highlight bar appears next to the selection');
    const swatches = [...bar.querySelectorAll<HTMLButtonElement>('.pfs-mark-swatch')];
    assert.equal(swatches.length, 4);
    assert.equal(
      bar.querySelectorAll('.pfs-mark-swatch.is-active, .pfs-custom-color.is-custom').length,
      0,
      'unhighlighted selection marks no colour as active',
    );
    swatches[1]!.click(); // green
    // The text stays selected (with its bar) so another markup can follow.
    const activeBar = f.doc.querySelector<HTMLElement>('.pfs-selection-bar')!;
    assert.ok(activeBar);
    assert.deepEqual(
      [...activeBar.querySelectorAll<HTMLButtonElement>('.pfs-mark-swatch')].map((s) =>
        s.classList.contains('is-active'),
      ),
      [false, true, false, false],
      'only the highlighted text colour is marked active',
    );
    assert.equal(
      activeBar.querySelector('.pfs-custom-color')!.classList.contains('is-custom'),
      false,
    );
    // Custom highlight colour marks the custom swatch active, and unhighlighted text clears it.
    const customMark = activeBar.querySelector<HTMLInputElement>(
      '.pfs-custom-color input[type="color"]',
    )!;
    customMark.value = '#336699';
    customMark.dispatchEvent(new f.doc.defaultView!.Event('change'));
    const customBar = f.doc.querySelector<HTMLElement>('.pfs-selection-bar')!;
    assert.equal(customBar.querySelectorAll('.pfs-mark-swatch.is-active').length, 0);
    assert.equal(
      customBar.querySelector('.pfs-custom-color')!.classList.contains('is-custom'),
      true,
    );
    // Switch back to green for the rest of the scenario.
    customBar.querySelectorAll<HTMLButtonElement>('.pfs-mark-swatch')[1]!.click();
    assert.equal(selection.rangeCount, 1);
    selection.removeAllRanges();
    const marks = f.session.snapshot.marks!;
    assert.equal(marks.length, 1);
    // Two selection rectangles on one line become one PDF quad (y flipped).
    assert.deepEqual(marks[0]!.quads, [[50, 686, 220, 700]]);
    assert.deepEqual(marks[0]!.color, [0.45, 0.9, 0.45]);
    assert.equal(f.doc.querySelectorAll('.pfs-mark-quad').length, 1);

    // Clicking the highlighted text opens its comment box.
    const click = new f.doc.defaultView!.MouseEvent('click', {
      bubbles: true,
      clientX: 100,
      clientY: 107,
    });
    span.dispatchEvent(click);
    const popover = f.doc.querySelector<HTMLElement>('.pfs-mark-popover')!;
    assert.ok(popover, 'comment box opens');
    const textarea = popover.querySelector<HTMLTextAreaElement>('textarea')!;
    // After focus leaves (e.g. another window), clicking back into the comment must work.
    textarea.blur();
    assert.equal(f.pointer(textarea, 'pointerdown', 100, 130).defaultPrevented, false);
    assert.ok(f.doc.querySelector('.pfs-mark-popover'), 'comment box stays open');
    textarea.value = 'Prüfungsrelevant';
    textarea.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    popover.querySelector<HTMLButtonElement>('.pfs-mark-done')!.click();
    assert.equal(f.doc.querySelector('.pfs-mark-popover'), null);
    assert.ok(f.doc.querySelector('.pfs-mark-badge'), 'commented highlights show a badge');
    // Re-colouring the whole highlight keeps it, and its comment, in place.
    const commented = f.session.snapshot.marks![0]!.id;
    selection.removeAllRanges();
    selection.addRange(range);
    f.pointer(span, 'pointerup');
    await pause(5);
    f.doc.querySelectorAll<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-swatch')[2]!.click();
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => [mark.id, mark.comment, mark.color]),
      [[commented, 'Prüfungsrelevant', [0.45, 0.75, 1]]],
    );
    // A wider selection re-colours the highlight in place and marks the extra words too.
    selection.removeAllRanges();
    selection.addRange(range);
    Object.assign(f.doc.defaultView!.Range.prototype, {
      getClientRects: () => [
        { left: 50, right: 300, top: 100, bottom: 114, width: 250, height: 14 },
      ],
    });
    f.pointer(span, 'pointerup');
    await pause(5);
    f.doc.querySelectorAll<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-swatch')[1]!.click();
    const wider = f.session.snapshot.marks!;
    assert.deepEqual(
      wider.map((mark) => [mark.id === commented, mark.quads, mark.comment, mark.color]),
      [
        [true, [[50, 686, 220, 700]], 'Prüfungsrelevant', [0.45, 0.9, 0.45]],
        [false, [[220, 686, 300, 700]], '', [0.45, 0.9, 0.45]],
      ],
    );

    // Note tool: click places a note and opens its comment box.
    f.tool('Note');
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    assert.equal(layer.dataset.tool, 'note');
    f.pointer(layer, 'pointerdown', 400, 200);
    const notePopover = f.doc.querySelector<HTMLElement>('.pfs-mark-popover')!;
    assert.ok(notePopover);
    const noteText = notePopover.querySelector<HTMLTextAreaElement>('textarea')!;
    noteText.value = 'Frage klären';
    noteText.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    notePopover.querySelector<HTMLButtonElement>('.pfs-mark-done')!.click();
    assert.ok(f.doc.querySelector('.pfs-mark-note'));

    // A note closed without text is discarded.
    f.tool('Note');
    f.pointer(layer, 'pointerdown', 300, 300);
    f.doc.querySelector<HTMLButtonElement>('.pfs-mark-popover .pfs-mark-done')!.click();
    assert.equal(f.session.snapshot.marks!.length, 3);

    await f.session.save();
    const saved = await PDFDocument.load(f.bytes());
    const annotations = await (
      await (await getDocument({ data: f.bytes().slice() }).promise).getPage(1)
    ).getAnnotations();
    assert.deepEqual(
      annotations
        .filter((item) => item.subtype !== 'Popup')
        .map((item) => [item.subtype, item.contentsObj?.str]),
      [
        ['Highlight', 'Prüfungsrelevant'],
        ['Highlight', ''],
        ['Text', 'Frage klären'],
      ],
    );
    assert.equal(saved.getPageCount(), 1);

    // Overlapping highlights: re-colouring 50–200 keeps no old colour inside the selection.
    for (const mark of [...f.session.snapshot.marks!]) {
      f.session.deleteMark(mark.id);
    }
    const yellow: [number, number, number] = [1, 0.85, 0.1];
    const first = f.session.addMark({
      page: 1,
      kind: 'highlight',
      quads: [[50, 686, 150, 700]],
      color: yellow,
    });
    f.session.addMark({ page: 1, kind: 'highlight', quads: [[100, 686, 250, 700]], color: yellow });
    f.editor.refresh();
    Object.assign(f.doc.defaultView!.Range.prototype, {
      getClientRects: () => [
        { left: 50, right: 200, top: 100, bottom: 114, width: 150, height: 14 },
      ],
    });
    selection.removeAllRanges();
    selection.addRange(range);
    f.pointer(span, 'pointerup');
    await pause(5);
    f.doc.querySelectorAll<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-swatch')[2]!.click();
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => [mark.id === first.id, mark.quads, mark.color]),
      [
        [true, [[50, 686, 150, 700]], [0.45, 0.75, 1]],
        [false, [[200, 686, 250, 700]], yellow],
        [false, [[150, 686, 200, 700]], [0.45, 0.75, 1]],
      ],
    );
  } finally {
    f.dispose();
  }
});

test('toolbar list buttons and keys make bulleted and numbered lists and indent text boxes', async () => {
  const f = await fixture();
  try {
    const group = f.doc.querySelector<HTMLElement>('.pdf-form-studio-list-controls')!;
    assert.ok(group, 'list buttons live in the toolbar');
    assert.equal(group.hidden, true, 'hidden while no text box is selected');
    const field = f.session.add(1, [80, 500, 400, 640], 14, true);
    f.editor.refresh();
    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    // assert.equal narrows literal types; read the live value through a function.
    const text = (): string => input.value;
    input.focus();
    input.value = 'Milk\nEggs';
    input.dispatchEvent(new f.doc.defaultView!.Event('input'));
    assert.equal(group.hidden, false, 'shown while typing in a text box');

    // f.tool presses like a real click: pointerdown, focus moves to the button, then click.
    input.setSelectionRange(0, input.value.length);
    f.tool('Numbered list');
    assert.equal(text(), '1. Milk\n2. Eggs');
    assert.equal(f.doc.activeElement, input, 'typing continues in the text box');
    assert.equal(input.readOnly, false);

    // Enter at the end continues numbering.
    input.setSelectionRange(input.value.length, input.value.length);
    const enter = f.key('Enter');
    input.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.equal(text(), '1. Milk\n2. Eggs\n3. ');
    input.setRangeText('Bread', input.selectionStart, input.selectionEnd, 'end');
    input.dispatchEvent(new f.doc.defaultView!.Event('input'));

    // Tab nests the current item; the toolbar buttons change indentation too.
    input.dispatchEvent(f.key('Tab'));
    assert.equal(text(), '1. Milk\n2. Eggs\n    a. Bread');
    f.tool('Decrease indent');
    assert.equal(text(), '1. Milk\n2. Eggs\n3. Bread');
    f.tool('Increase indent');
    input.setSelectionRange(0, input.value.length);
    f.tool('Bulleted list');
    assert.equal(text(), '• Milk\n• Eggs\n    – Bread');
    assert.equal(f.session.snapshot.fields.find((item) => item.name === field.name)!.value, text());

    // A selected (not focused) box is still a target; without a caret all lines change.
    input.blur();
    f.tool('Bulleted list');
    assert.equal(text(), 'Milk\nEggs\n    Bread');

    // One undo step per list action.
    f.session.undoStroke();
    assert.equal(
      f.session.snapshot.fields.find((item) => item.name === field.name)!.value,
      '• Milk\n• Eggs\n    – Bread',
    );
    await f.session.save();
    const saved = (await PDFDocument.load(f.bytes())).getForm().getTextField(field.name);
    assert.equal(saved.getText(), '• Milk\n• Eggs\n    – Bread');

    // Clicking outside the box hides the buttons again.
    const outside = f.doc.querySelector<HTMLButtonElement>('#outside')!;
    f.pointer(outside, 'pointerdown');
    outside.focus();
    await pause(5);
    assert.equal(group.hidden, true);
  } finally {
    f.dispose();
  }
});

test('the toolbar highlight button highlights selected PDF text in the chosen colour', async () => {
  const f = await fixture();
  try {
    const page = f.doc.querySelector<HTMLElement>('#page')!;
    const textLayer = f.doc.createElement('div');
    textLayer.className = 'textLayer pfs-text-layer';
    const span = f.doc.createElement('span');
    span.textContent = 'Printed sentence';
    textLayer.append(span);
    page.prepend(textLayer);
    Object.assign(f.doc.defaultView!.Range.prototype, {
      getClientRects: () => [
        { left: 50, right: 200, top: 100, bottom: 114, width: 150, height: 14 },
      ],
    });
    const button = f.doc.querySelector<HTMLButtonElement>('.pfs-highlight-button')!;
    assert.ok(button, 'highlight button sits in the toolbar');
    assert.equal(button.disabled, true, 'disabled without a text selection');
    const select = () => {
      const range = f.doc.createRange();
      range.selectNodeContents(span);
      f.doc.getSelection()!.removeAllRanges();
      f.doc.getSelection()!.addRange(range);
    };
    // jsdom reports selection changes asynchronously; wait until the button is ready.
    const ready = async () => {
      for (let i = 0; i < 100 && button.disabled; i++) {
        await pause(5);
      }
      assert.equal(button.disabled, false);
    };
    select();
    await ready();
    // Pick blue from the colour menu: with text selected this highlights immediately.
    f.tool('Highlight color');
    // The menu is a document-level portal: inside the scrolling toolbar it would be clipped.
    const menu = f.doc.querySelector<HTMLElement>('.pfs-highlight-colors')!;
    assert.equal(menu.parentElement, f.doc.body);
    assert.equal(f.doc.querySelector('.pdf-form-studio-toolbar .pfs-highlight-colors'), null);
    const blue = f.doc.querySelectorAll<HTMLButtonElement>(
      '.pfs-highlight-colors .pfs-mark-swatch',
    )[2]!;
    f.pointer(blue, 'pointerdown');
    blue.click();
    assert.equal(f.doc.querySelector('.pfs-highlight-colors'), null);
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => mark.color),
      [[0.45, 0.75, 1]],
    );
    // Pressing the main button on that text again removes the highlight (toggle).
    const press = (element: HTMLElement) => {
      f.pointer(element, 'pointerdown');
      element.focus();
      element.click();
    };
    select();
    await ready();
    press(button);
    assert.equal(f.session.snapshot.marks!.length, 0);
    // The main button reuses the chosen colour on unhighlighted text.
    select();
    await ready();
    press(button);
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => mark.color),
      [[0.45, 0.75, 1]],
    );
    // Highlight + comment on highlighted text opens its comment box.
    select();
    await ready();
    press(f.doc.querySelector<HTMLButtonElement>('button[aria-label="Highlight and comment"]')!);
    assert.ok(f.doc.querySelector('.pfs-mark-popover textarea'));
    assert.equal(f.session.snapshot.marks!.length, 1);
    // Underline and strikethrough buttons add red lines; pressing again removes them.
    f.doc.querySelector<HTMLButtonElement>('.pfs-mark-done')?.click();
    for (const label of ['Underline selected text', 'Strike through selected text']) {
      select();
      await ready();
      press(f.doc.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!);
    }
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => [mark.kind, mark.color]),
      [
        ['highlight', [0.45, 0.75, 1]],
        ['underline', [0.85, 0.15, 0.15]],
        ['strikeout', [0.85, 0.15, 0.15]],
      ],
    );
    select();
    await ready();
    press(f.doc.querySelector<HTMLButtonElement>('button[aria-label="Underline selected text"]')!);
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => mark.kind),
      ['highlight', 'strikeout'],
    );
  } finally {
    f.dispose();
  }
});

test('pressing highlight again on highlighted text removes that highlight', async () => {
  const f = await fixture();
  try {
    const page = f.doc.querySelector<HTMLElement>('#page')!;
    const textLayer = f.doc.createElement('div');
    textLayer.className = 'textLayer pfs-text-layer';
    const span = f.doc.createElement('span');
    span.textContent = 'Printed sentence';
    textLayer.append(span);
    page.prepend(textLayer);
    let rects = [{ left: 50, right: 200, top: 100, bottom: 114, width: 150, height: 14 }];
    Object.assign(f.doc.defaultView!.Range.prototype, { getClientRects: () => rects });
    const button = f.doc.querySelector<HTMLButtonElement>('.pfs-highlight-button')!;
    const select = async () => {
      const range = f.doc.createRange();
      range.selectNodeContents(span);
      f.doc.getSelection()!.removeAllRanges();
      f.doc.getSelection()!.addRange(range);
      f.pointer(span, 'pointerup');
      for (let i = 0; i < 100 && button.disabled; i++) {
        await pause(5);
      }
      await pause(5);
    };
    const press = (element: HTMLElement) => {
      f.pointer(element, 'pointerdown');
      element.focus();
      element.click();
    };
    await select();
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    press(button);
    assert.equal(f.session.snapshot.marks!.length, 1);

    // Same text again: the button shows pressed, the bar offers removing, pressing removes.
    await select();
    assert.equal(button.getAttribute('aria-pressed'), 'true');
    assert.ok(f.doc.querySelector('.pfs-selection-bar .pfs-mark-remove-button'));
    press(button);
    assert.equal(f.session.snapshot.marks!.length, 0);

    // Partial removal keeps the rest; undo brings the removed part back.
    await select();
    press(button);
    rects = [{ left: 120, right: 200, top: 100, bottom: 114, width: 80, height: 14 }];
    await select();
    press(f.doc.querySelector<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-remove-button')!);
    assert.deepEqual(f.session.snapshot.marks![0]!.quads, [[50, 686, 120, 700]]);
    f.session.undoStroke();
    assert.deepEqual(f.session.snapshot.marks![0]!.quads, [[50, 686, 200, 700]]);

    // A different colour from the bar re-colours instead of removing.
    rects = [{ left: 50, right: 200, top: 100, bottom: 114, width: 150, height: 14 }];
    await select();
    press(f.doc.querySelectorAll<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-swatch')[1]!);
    assert.deepEqual(
      f.session.snapshot.marks!.map((mark) => mark.color),
      [[0.45, 0.9, 0.45]],
    );
    // "Highlight and comment" on highlighted text opens the existing comment.
    await select();
    press(f.doc.querySelector<HTMLButtonElement>('.pfs-selection-bar .pfs-mark-comment-button')!);
    assert.equal(f.session.snapshot.marks!.length, 1);
    assert.ok(f.doc.querySelector('.pfs-mark-popover'));
  } finally {
    f.dispose();
  }
});

test('shapes are drawn by dragging, then selected, moved, resized, restyled and deleted', async () => {
  const f = await fixture();
  try {
    const layer = f.doc.querySelector<HTMLElement>('.pdf-form-studio-layer')!;
    // Changing only colour (or style/thickness) and clicking outside keeps the shape tool active.
    f.tool('Shape options');
    const pick = (label: string) => {
      const element = f.doc.querySelector<HTMLButtonElement>(
        `.pfs-shape-menu [aria-label="${label}"]`,
      )!;
      assert.ok(element, label);
      f.pointer(element, 'pointerdown');
      element.click();
    };
    pick('Red');
    f.pointer(layer, 'pointerdown', 120, 120);
    f.pointer(layer, 'pointermove', 160, 160);
    f.pointer(layer, 'pointerup', 160, 160);
    assert.equal(f.doc.querySelector('.pfs-shape-menu'), null, 'menu closes on outside page click');
    assert.equal(layer.dataset.tool, 'shape', 'shape tool stays active after changing options');
    assert.equal(f.session.snapshot.shapes?.length ?? 0, 0, 'dismissing click does not draw');

    // Choose "Ellipse, filled, blue, 4 pt" in the shape menu.
    f.tool('Shape options');
    pick('Ellipse');
    pick('Filled');
    pick('Blue');
    pick('4 pt line');
    f.pointer(f.doc.body, 'pointerdown');
    assert.equal(f.doc.querySelector('.pfs-shape-menu'), null, 'menu closes on outside click');
    assert.equal(layer.dataset.tool, 'shape');

    // Drag from (100,100) to (200,160) in viewport pixels = PDF y flipped on a 800 pt page.
    f.pointer(layer, 'pointerdown', 100, 100);
    f.pointer(layer, 'pointermove', 200, 160);
    assert.ok(f.doc.querySelector('.pfs-shape.is-preview ellipse'), 'live preview while dragging');
    f.pointer(layer, 'pointerup', 200, 160);
    const [ellipse] = f.session.snapshot.shapes!;
    assert.deepEqual(
      [ellipse!.kind, ellipse!.box, ellipse!.fill, ellipse!.color, ellipse!.width],
      ['ellipse', [100, 640, 200, 700], [0.15, 0.4, 0.85], [0.15, 0.4, 0.85], 4],
    );
    // Like Word: the new shape is selected, with handles, and the select tool is back.
    assert.equal(layer.dataset.tool, 'select');
    assert.equal(f.doc.querySelectorAll('.pfs-shape-handle:not(.pfs-shape-rotate)').length, 4);

    // Drag the shape by 20/10 px.
    const hit = f.doc.querySelector('.pfs-shape-hit')!;
    // Pressing repaints the selection, so later events come from wherever the pointer is.
    f.pointer(hit, 'pointerdown', 150, 130);
    f.pointer(f.doc.body, 'pointermove', 170, 140);
    // Autosave waits while a shape is held, like a pen stroke.
    f.session.scheduleAutosave(20, 10_000);
    await pause(50);
    assert.equal(f.writes(), 0);
    f.pointer(f.doc.body, 'pointerup', 170, 140);
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [120, 630, 220, 690]);
    f.session.scheduleAutosave(20, 10_000);
    await pause(60);
    assert.equal(f.writes(), 1);
    // Leaving the window mid-drag cancels it instead of deferring autosave forever.
    f.pointer(f.doc.querySelector('.pfs-shape-hit')!, 'pointerdown', 170, 140);
    f.pointer(f.doc.body, 'pointermove', 180, 150);
    f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
    f.pointer(f.doc.body, 'pointerup', 180, 150);
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [120, 630, 220, 690]);
    // Escape cancels a drag too.
    f.pointer(f.doc.querySelector('.pfs-shape-hit')!, 'pointerdown', 170, 140);
    f.pointer(f.doc.body, 'pointermove', 190, 160);
    f.doc.body.dispatchEvent(f.key('Escape'));
    f.pointer(f.doc.body, 'pointerup', 190, 160);
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [120, 630, 220, 690]);
    f.pointer(f.doc.querySelector('.pfs-shape-hit')!, 'pointerdown', 170, 140);
    f.pointer(f.doc.body, 'pointerup', 170, 140);
    // Resize from the south-east handle.
    const se = f.doc.querySelector('.pfs-shape-handle[data-handle="se"]')!;
    f.pointer(se, 'pointerdown', 220, 170);
    f.pointer(f.doc.body, 'pointermove', 260, 200);
    f.pointer(f.doc.body, 'pointerup', 260, 200);
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [120, 600, 260, 690]);
    // Arrow keys nudge the selected shape instead of turning pages.
    const right = f.key('ArrowRight', { shiftKey: true });
    f.doc.body.dispatchEvent(right);
    assert.equal(right.defaultPrevented, true);
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [130, 600, 270, 690]);
    // Restyle the selected shape from the menu: outline only, red.
    f.tool('Shape options');
    pick('Outline only');
    pick('Red');
    assert.equal(f.session.snapshot.shapes![0]!.fill, undefined);
    assert.deepEqual(f.session.snapshot.shapes![0]!.color, [0.85, 0.15, 0.15]);
    // Any colour from the picker and any thickness in range (slider + double-click edit).
    const customWrap = f.doc.querySelector<HTMLElement>('.pfs-shape-menu .pfs-custom-color')!;
    const custom = customWrap.querySelector<HTMLInputElement>('input[type="color"]')!;
    custom.value = '#336699';
    custom.dispatchEvent(new f.doc.defaultView!.Event('change'));
    assert.deepEqual(f.session.snapshot.shapes![0]!.color, [0.2, 0.4, 0.6]);
    assert.equal(customWrap.classList.contains('is-custom'), true);
    const widthSlider = f.doc.querySelector<HTMLInputElement>(
      '.pfs-shape-menu input[aria-label="Custom thickness"]',
    )!;
    widthSlider.value = '800';
    widthSlider.dispatchEvent(new f.doc.defaultView!.Event('input'));
    assert.equal(
      f.session.snapshot.shapes![0]!.width,
      4,
      'slider drag previews without committing',
    );
    widthSlider.dispatchEvent(new f.doc.defaultView!.Event('change'));
    const slidWidth = f.session.snapshot.shapes![0]!.width;
    assert.ok(slidWidth > 4);
    f.session.undoStroke();
    assert.equal(f.session.snapshot.shapes![0]!.width, 4, 'slider drag commits one undoable edit');
    const thicknessWrap = f.doc.querySelector<HTMLElement>(
      '.pfs-shape-menu .pfs-widths .pfs-size-value-wrap',
    )!;
    const editThickness = (text: string) => {
      thicknessWrap.dispatchEvent(new f.doc.defaultView!.MouseEvent('dblclick', { bubbles: true }));
      const edit = thicknessWrap.querySelector<HTMLInputElement>('.pfs-size-edit')!;
      edit.value = text;
      edit.dispatchEvent(f.key('Enter'));
    };
    editThickness('60');
    assert.equal(f.session.snapshot.shapes![0]!.width, 4, 'out of range is rejected');
    editThickness('7,5');
    assert.equal(f.session.snapshot.shapes![0]!.width, 7.5);
    pick('4 pt line');
    pick('Red');
    f.pointer(f.doc.querySelector('.pfs-shape-hit')!, 'pointerdown', 130, 150);
    f.pointer(f.doc.body, 'pointerup', 130, 150);

    // An arrow, with Shift snapping to 45°.
    f.tool('Shape options');
    pick('Arrow');
    f.pointer(f.doc.body, 'pointerdown');
    f.pointer(layer, 'pointerdown', 300, 300);
    f.pointer(layer, 'pointermove', 400, 310, true);
    f.pointer(layer, 'pointerup', 400, 310, true);
    const arrow = f.session.snapshot.shapes![1]!;
    assert.equal(arrow.kind, 'arrow');
    assert.ok(Math.abs(arrow.end![1] - arrow.start![1]) < 0.001, 'snapped horizontal');
    assert.ok(f.doc.querySelector('.pfs-shape polygon'), 'arrow head painted');

    // Delete removes the selected shape; undo brings it back; the PDF keeps both.
    const del = f.key('Delete');
    f.doc.body.dispatchEvent(del);
    assert.equal(f.session.snapshot.shapes!.length, 1);
    f.session.undoStroke();
    assert.equal(f.session.snapshot.shapes!.length, 2);
    await f.session.save();
    const document = await getDocument({ data: f.bytes().slice() }).promise;
    const annotations = await (await document.getPage(1)).getAnnotations();
    assert.deepEqual(
      annotations.map((item) => item.subtype),
      ['Circle', 'Line'],
    );
    await document.destroy();
  } finally {
    f.dispose();
  }
});

test('a dash pasted from Word (U+F02D) is replaced in place and the text box saves', async () => {
  const f = await fixture();
  try {
    const field = f.session.add(1, [80, 500, 400, 640], 14, true);
    f.editor.refresh();
    const input = f.doc.querySelector<HTMLTextAreaElement>(`[data-pdf-field="${field.name}"]`)!;
    input.focus();
    input.value = ' Punkt eins\n Punkt zwei';
    input.setSelectionRange(5, 5);
    input.dispatchEvent(new f.doc.defaultView!.Event('input'));
    assert.equal(input.value, '– Punkt eins\n• Punkt zwei');
    assert.equal(input.selectionStart, 5, 'caret stays where it was');
    await f.session.save();
    assert.equal(f.session.status, 'saved');
    const saved = (await PDFDocument.load(f.bytes())).getForm().getTextField(field.name);
    assert.equal(saved.getText(), '– Punkt eins\n• Punkt zwei');
    // An unknown special-font symbol still stops the save, with a clear explanation.
    f.session.setValue(field.name, 'Symbol ');
    await assert.rejects(f.session.save(), /special-font symbol \(U\+F0FC/);
  } finally {
    f.dispose();
  }
});

test('a selected rectangle turns with its rotation handle, snapping with Shift', async () => {
  const f = await fixture();
  try {
    const shape = f.session.addShape({
      page: 1,
      kind: 'rectangle',
      box: [100, 640, 200, 700],
      color: [0.85, 0.15, 0.15],
      width: 2,
    });
    f.editor.refresh();
    // Select it, then drag the round handle above the top edge to the right of the centre.
    f.pointer(f.doc.querySelector('.pfs-shape-hit')!, 'pointerdown', 101, 130);
    f.pointer(f.doc.body, 'pointerup', 101, 130);
    const knob = f.doc.querySelector('.pfs-shape-rotate')!;
    assert.ok(knob, 'rotation handle shown');
    f.pointer(knob, 'pointerdown', 150, 76);
    f.pointer(f.doc.body, 'pointermove', 250, 131);
    assert.match(
      f.doc.querySelector('.pfs-shape')!.getAttribute('transform') ?? '',
      /rotate\(/,
      'live preview while turning',
    );
    f.pointer(f.doc.body, 'pointerup', 250, 131);
    // Pointer right of the centre on screen: turned a quarter clockwise, about -90° in PDF terms.
    const turned = f.session.snapshot.shapes![0]!.rotation!;
    assert.ok(Math.abs(turned + 90) < 1, String(turned));
    // Shift snaps to 15° steps.
    const again = f.doc.querySelector('.pfs-shape-rotate')!;
    f.pointer(again, 'pointerdown', 0, 0);
    f.pointer(f.doc.body, 'pointermove', 236, 175, true);
    f.pointer(f.doc.body, 'pointerup', 236, 175, true);
    assert.ok(Number.isInteger(f.session.snapshot.shapes![0]!.rotation! / 15), 'snapped to 15°');
    // The box itself is unchanged by turning, undo restores the angle, and it saves.
    assert.deepEqual(f.session.snapshot.shapes![0]!.box, [100, 640, 200, 700]);
    f.session.undoStroke();
    assert.ok(Math.abs(f.session.snapshot.shapes![0]!.rotation! + 90) < 1);
    await f.session.save();
    const saved = (await readTextPdf(f.bytes())).shapes!;
    assert.equal(saved[0]!.id, shape.id);
    assert.ok(Math.abs(saved[0]!.rotation! + 90) < 1);
  } finally {
    f.dispose();
  }
});

test('the right-click menu copies, pastes, turns, flips, locks and deletes shapes', async () => {
  const f = await fixture();
  const menu = (target: Element, x: number, y: number) => {
    target.dispatchEvent(
      new f.doc.defaultView!.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      }),
    );
    const items = (globalThis as { lastMenu?: { items: MenuItem[] } }).lastMenu!.items;
    return (title: string) => {
      const item = items.find((entry) => entry.title === title);
      assert.ok(item, `${title} in ${items.map((entry) => entry.title).join(', ')}`);
      return item;
    };
  };
  type MenuItem = { title: string; disabled: boolean; checked?: boolean; click: () => void };
  try {
    f.session.addShape({
      page: 1,
      kind: 'rectangle',
      box: [100, 640, 200, 700],
      color: [0.85, 0.15, 0.15],
      width: 2,
    });
    f.session.addShape({
      page: 1,
      kind: 'arrow',
      start: [300, 500],
      end: [400, 500],
      color: [0.15, 0.4, 0.85],
      width: 2,
    });
    f.editor.refresh();
    const [rect, arrow] = f.session.snapshot.shapes!;
    // Rotate right is a quarter turn clockwise (-90° in PDF terms); flipping mirrors it.
    let pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 101, 130);
    pick('Rotate right 90°').click();
    assert.equal(f.session.snapshot.shapes![0]!.rotation, -90);
    pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 150, 130);
    pick('Flip horizontally').click();
    assert.equal(f.session.snapshot.shapes![0]!.rotation, 90);
    // Lines turn and mirror their end points around the middle.
    pick = menu(f.doc.querySelector(`[data-shape-id="${arrow!.id}"] .pfs-shape-hit`)!, 350, 300);
    pick('Rotate left 90°').click();
    assert.deepEqual(f.session.snapshot.shapes![1]!.start, [350, 450]);
    assert.deepEqual(f.session.snapshot.shapes![1]!.end, [350, 550]);
    pick = menu(f.doc.querySelector(`[data-shape-id="${arrow!.id}"] .pfs-shape-hit`)!, 350, 300);
    pick('Flip vertically').click();
    assert.deepEqual(f.session.snapshot.shapes![1]!.start, [350, 550]);
    // Copy, then paste on the empty page where the click was: the top-left lands there.
    pick = menu(f.doc.querySelector(`[data-shape-id="${arrow!.id}"] .pfs-shape-hit`)!, 350, 300);
    pick('Copy').click();
    const layer = f.doc.querySelector<HTMLElement>('#page .pdf-form-studio-layer')!;
    pick = menu(layer, 50, 700);
    pick('Paste').click();
    const pasted = f.session.snapshot.shapes![2]!;
    assert.deepEqual(
      [pasted.start, pasted.end],
      [
        [50, 100],
        [50, 0],
      ],
    );
    // Locked shapes cannot be deleted or changed until unlocked; the lock is saved.
    pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 150, 130);
    pick('Lock').click();
    pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 150, 130);
    const lockedItems = (globalThis as { lastMenu?: { items: { title: string }[] } }).lastMenu!
      .items;
    assert.deepEqual(
      lockedItems.map((item) => item.title),
      ['Copy', 'Paste', 'Duplicate', 'Unlock'],
      'locked shapes only offer copying and unlocking',
    );
    assert.throws(() => f.session.deleteShape(rect!.id), /locked/);
    assert.equal(f.doc.querySelectorAll('.pfs-shape-handle').length, 0, 'no handles while locked');
    await f.session.save();
    const saved = (await readTextPdf(f.bytes())).shapes!;
    assert.equal(saved.length, 3);
    assert.equal(saved[0]!.locked, true);
    pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 150, 130);
    pick('Unlock').click();
    pick = menu(f.doc.querySelector(`[data-shape-id="${rect!.id}"] .pfs-shape-hit`)!, 150, 130);
    pick('Delete').click();
    assert.equal(f.session.snapshot.shapes!.length, 2);
    // On the empty page: add a note, then recolour it from its own menu.
    pick = menu(layer, 500, 100);
    pick('Note here').click();
    const note = f.session.snapshot.marks!.at(-1)!;
    assert.equal(note.kind, 'note');
    f.editor.refresh();
    pick = menu(f.doc.querySelector(`button[data-mark-id="${note.id}"]`)!, 500, 100);
    pick('Green').click();
    assert.deepEqual(f.session.snapshot.marks!.at(-1)!.color, [0.45, 0.9, 0.45]);
  } finally {
    f.dispose();
  }
});

test('the right-click menu copies a text box to the clicked spot and Ctrl+D duplicates shapes', async () => {
  const f = await fixture();
  const items = () =>
    (globalThis as { lastMenu?: { items: { title: string; click: () => void }[] } }).lastMenu!
      .items;
  const open = (target: Element, x: number, y: number) =>
    target.dispatchEvent(
      new f.doc.defaultView!.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: x,
        clientY: y,
      }),
    );
  try {
    const field = f.session.add(1, [80, 500, 340, 540], 14, true);
    f.session.setValue(field.name, 'Copy me');
    f.editor.refresh();
    open(f.doc.querySelector('.pdf-form-studio-box')!, 100, 280);
    assert.deepEqual(
      items().map((item) => item.title),
      [
        'Edit text',
        'Properties…',
        'Cut',
        'Copy',
        'Paste',
        'Duplicate',
        'Select all on page',
        'Delete',
      ],
    );
    items()
      .find((item) => item.title === 'Copy')!
      .click();
    open(f.doc.querySelector('#page .pdf-form-studio-layer')!, 200, 100);
    items()
      .find((item) => item.title === 'Paste')!
      .click();
    const copy = f.session.snapshot.fields.at(-1)!;
    assert.notEqual(copy.name, field.name);
    assert.equal(copy.value, 'Copy me');
    assert.deepEqual(copy.widgets[0]!.rect, [200, 660, 460, 700]);
    // Ctrl+D on a selected shape duplicates it, slightly offset, and selects the copy.
    const shape = f.session.addShape({
      page: 1,
      kind: 'ellipse',
      box: [100, 100, 160, 140],
      color: [0.1, 0.1, 0.1],
      width: 1,
    });
    f.editor.refresh();
    f.pointer(
      f.doc.querySelector(`[data-shape-id="${shape.id}"] .pfs-shape-hit`)!,
      'pointerdown',
      130,
      680,
    );
    f.pointer(f.doc.body, 'pointerup', 130, 680);
    f.doc.body.dispatchEvent(f.key('d', { ctrlKey: true }));
    const shapes = f.session.snapshot.shapes!;
    assert.equal(shapes.length, 2);
    assert.deepEqual(shapes[1]!.box, [112, 88, 172, 128]);
    // A cut shape goes to the shared object clipboard and pastes back from the page menu.
    f.doc.body.dispatchEvent(f.key('x', { ctrlKey: true }));
    assert.equal(f.session.snapshot.shapes!.length, 1);
    open(f.doc.querySelector('#page .pdf-form-studio-layer')!, 300, 300);
    items()
      .find((item) => item.title === 'Paste')!
      .click();
    assert.equal(f.session.snapshot.shapes!.length, 2);
  } finally {
    f.dispose();
  }
});

test('pasted pictures are placed, moved, resized, turned, locked and saved', async () => {
  const f = await fixture();
  try {
    const layer = f.doc.querySelector<HTMLElement>('#page .pdf-form-studio-layer')!;
    // A 200 × 100 px screenshot pasted onto the page becomes a 150 × 75 pt picture.
    const paste = new f.doc.defaultView!.Event('paste', { bubbles: true, cancelable: true });
    const file = new f.doc.defaultView!.File([png(200, 100)], 'shot.png', { type: 'image/png' });
    // A paste is dropped when focus moves before the picture has been read.
    const stale = new f.doc.defaultView!.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(stale, 'clipboardData', { value: { files: [file] } });
    layer.dispatchEvent(stale);
    const elsewhere = f.doc.body.appendChild(f.doc.createElement('input'));
    elsewhere.focus();
    await pause(20);
    assert.equal(f.session.snapshot.images?.length ?? 0, 0);
    elsewhere.remove();
    Object.defineProperty(paste, 'clipboardData', { value: { files: [file] } });
    layer.dispatchEvent(paste);
    assert.equal(paste.defaultPrevented, true);
    await pause(20);
    const [image] = f.session.snapshot.images!;
    assert.deepEqual(image!.box, [225, 362.5, 375, 437.5], 'centred on the page');
    assert.equal(f.doc.querySelectorAll('.pfs-image.is-selected .pfs-image-handle').length, 4);
    // Drag it; then the south-east handle resizes in proportion (Shift frees it).
    f.pointer(f.doc.querySelector('.pfs-image')!, 'pointerdown', 300, 400);
    f.pointer(f.doc.body, 'pointermove', 280, 380);
    f.pointer(f.doc.body, 'pointerup', 280, 380);
    assert.deepEqual(f.session.snapshot.images![0]!.box, [205, 382.5, 355, 457.5]);
    f.pointer(f.doc.querySelector('.pfs-image-handle.is-se')!, 'pointerdown', 355, 417.5);
    f.pointer(f.doc.body, 'pointerup', 505, 492.5);
    assert.deepEqual(f.session.snapshot.images![0]!.box, [205, 307.5, 505, 457.5]);
    // Ctrl+D duplicates; Delete removes the selected copy.
    f.doc.body.dispatchEvent(f.key('d', { ctrlKey: true }));
    assert.equal(f.session.snapshot.images!.length, 2);
    f.doc.body.dispatchEvent(f.key('Delete'));
    assert.equal(f.session.snapshot.images!.length, 1);
    // The right-click menu turns it a quarter clockwise about its centre, then locks it.
    const menu = (title: string) => {
      f.doc
        .querySelector('.pfs-image')!
        .dispatchEvent(
          new f.doc.defaultView!.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
      const items = (globalThis as { lastMenu?: { items: { title: string; click(): void }[] } })
        .lastMenu!.items;
      items.find((item) => item.title === title)!.click();
    };
    menu('Rotate right 90°');
    const turned = f.session.snapshot.images![0]!;
    assert.deepEqual([turned.box, turned.rotation], [[280, 232.5, 430, 532.5], 270]);
    assert.match(f.doc.querySelector<HTMLElement>('.pfs-image img')!.style.transform, /90deg/);
    menu('Lock');
    f.pointer(f.doc.querySelector('.pfs-image')!, 'pointerdown', 350, 400);
    f.pointer(f.doc.body, 'pointerup', 300, 300);
    assert.deepEqual(f.session.snapshot.images![0]!.box, turned.box, 'locked pictures stay put');
    await f.session.save();
    const saved = (await readTextPdf(f.bytes())).images!;
    assert.deepEqual([saved.length, saved[0]!.rotation, saved[0]!.locked], [1, 270, true]);
  } finally {
    f.dispose();
  }
});

test('the right-click menu deletes several selected drawings', async () => {
  const f = await fixture();
  try {
    for (const x of [230, 330]) {
      f.session.addStroke(
        1,
        'scribble',
        [
          [x, 580],
          [x + 30, 620],
          [x + 60, 580],
        ],
        2,
      );
    }
    f.editor.refresh();
    const page = f.doc.querySelector('#page')!;
    f.pointer(page, 'pointerdown', 210, 160);
    f.pointer(page, 'pointermove', 410, 240);
    f.pointer(page, 'pointerup', 410, 240);
    page.dispatchEvent(
      new f.doc.defaultView!.MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        clientX: 260,
        clientY: 180,
      }),
    );
    const items = (globalThis as { lastMenu?: { items: { title: string; click(): void }[] } })
      .lastMenu!.items;
    const remove = items.find((item) => item.title === 'Delete 2 objects');
    assert.ok(remove, items.map((item) => item.title).join(', '));
    // Clicking the menu item is a pointerdown outside the editor, which clears the selection.
    f.pointer(f.doc.body, 'pointerdown', 5, 5);
    remove.click();
    assert.equal(f.session.snapshot.strokes.length, 0);
  } finally {
    f.dispose();
  }
});

test('the group menu aligns and distributes objects and puts Delete last, as a warning', async () => {
  const f = await fixture();
  try {
    const boxes = [
      [60, 600, 160, 630],
      [250, 500, 330, 530],
      [420, 400, 560, 430],
    ].map((rect, i) => {
      const field = f.session.add(1, rect as [number, number, number, number], 12, true);
      f.session.setValue(field.name, `Box ${i}`);
      return field.name;
    });
    f.editor.refresh();
    const page = f.doc.querySelector('#page')!;
    f.pointer(page, 'pointerdown', 20, 120);
    f.pointer(page, 'pointermove', 590, 420);
    f.pointer(page, 'pointerup', 590, 420);
    const open = () => {
      f.doc
        .querySelector('.pdf-form-studio-box')!
        .dispatchEvent(
          new f.doc.defaultView!.MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
        );
      return (
        globalThis as {
          lastMenu?: { items: { title: string; warning?: boolean; click(): void }[] };
        }
      ).lastMenu!.items;
    };
    const items = open();
    assert.equal(items.at(-1)!.title, 'Delete 3 objects');
    assert.equal(items.at(-1)!.warning, true);
    items.find((item) => item.title === 'Align left')!.click();
    const left = () =>
      boxes.map(
        (name) =>
          f.session.snapshot.fields.find((field) => field.name === name)!.widgets[0]!.rect[0],
      );
    assert.deepEqual(left(), [60, 60, 60]);
    open()
      .find((item) => item.title === 'Align top')!
      .click();
    open()
      .find((item) => item.title === 'Distribute vertically')!
      .click();
    // All tops aligned, so distributing vertically keeps them; one undo per action.
    assert.deepEqual(
      boxes.map(
        (name) =>
          f.session.snapshot.fields.find((field) => field.name === name)!.widgets[0]!.rect[3],
      ),
      [630, 630, 630],
    );
    f.session.undoStroke();
    f.session.undoStroke();
    assert.deepEqual(left(), [60, 250, 420]);
  } finally {
    f.dispose();
  }
});

test('custom size sliders advance on arrow keys, skip hidden edits on Tab, and release shape gestures on blur', async () => {
  const f = await fixture();
  try {
    // Text popover: ArrowRight from 14 pt advances cleanly; Tab skips hidden .pfs-size-edit.
    const box = f.session.add(1, [80, 580, 240, 620], 14, true);
    f.session.setValue(box.name, 'Hello');
    f.editor.refresh();
    f.doc.querySelector<HTMLElement>('.pdf-form-studio-box')!.focus();
    f.doc.querySelector<HTMLButtonElement>('.pfs-properties-button')!.click();
    const popover = f.doc.querySelector<HTMLElement>('.pfs-tool-popover')!;
    const textSlider = popover.querySelector<HTMLInputElement>('.pfs-size-slider')!;
    const hiddenEdit = popover.querySelector<HTMLInputElement>('.pfs-size-edit')!;
    assert.equal(hiddenEdit.hidden, true);
    textSlider.focus();
    textSlider.dispatchEvent(f.key('ArrowRight'));
    assert.equal(f.session.snapshot.fields[0]!.fontSize, 14.5);
    textSlider.dispatchEvent(f.key('ArrowLeft'));
    assert.equal(f.session.snapshot.fields[0]!.fontSize, 14);
    textSlider.dispatchEvent(f.key('Tab'));
    assert.notEqual(f.doc.activeElement, textSlider, 'Tab must advance past the slider');
    assert.notEqual(f.doc.activeElement, hiddenEdit, 'Tab must skip the hidden edit input');
    popover.querySelector<HTMLButtonElement>('[aria-label="Close tool settings"]')!.click();

    // Shape menu thickness slider: ArrowRight from 2 pt advances cleanly, and blur releases an active drag gesture.
    const shape = f.session.addShape({
      page: 1,
      kind: 'rectangle',
      box: [200, 500, 320, 580],
      color: [0, 0, 0],
      width: 2,
    });
    f.editor.refresh();
    const shapeEl = f.doc.querySelector<HTMLElement>(
      `[data-shape-id="${shape.id}"] .pfs-shape-hit`,
    )!;
    f.pointer(shapeEl, 'pointerdown', 260, 260);
    f.pointer(f.doc.body, 'pointerup', 260, 260);
    f.tool('Shape options');
    const shapeMenu = f.doc.querySelector<HTMLElement>('.pfs-shape-menu')!;
    const widthSlider = shapeMenu.querySelector<HTMLInputElement>('.pfs-size-slider')!;
    widthSlider.focus();
    widthSlider.dispatchEvent(f.key('ArrowRight'));
    assert.equal(f.session.snapshot.shapes![0]!.width, 2.1);
    widthSlider.dispatchEvent(f.key('ArrowLeft'));
    assert.equal(f.session.snapshot.shapes![0]!.width, 2);

    // Start dragging the shape thickness slider, then interrupt via window blur without pointerup.
    widthSlider.value = '600';
    widthSlider.dispatchEvent(new f.doc.defaultView!.Event('input', { bubbles: true }));
    f.doc.defaultView!.dispatchEvent(new f.doc.defaultView!.Event('blur'));
    assert.equal(f.session.snapshot.shapes![0]!.width, 2);
    f.session.setValue(box.name, 'Autosave unlocked');
    await Promise.race([
      f.session.saveWhenIdle(),
      pause(1000).then(() => {
        throw new Error('Cancelled shape thickness drag blocked autosave');
      }),
    ]);
    assert.equal(f.session.status, 'saved');
  } finally {
    f.dispose();
  }
});

test('Copy PDF to clipboard button saves pending edits first and formats platform file buffers', async () => {
  const mac = fileClipboardPayload('/Users/test/A & B <1>.pdf', 'darwin');
  assert.equal(mac.format, 'NSFilenamesPboardType');
  assert.match(
    mac.buffer.toString('utf8'),
    /<string>\/Users\/test\/A &amp; B &lt;1&gt;\.pdf<\/string>/,
  );
  const win = fileClipboardPayload('C:\\Vault\\My File.pdf', 'win32');
  assert.equal(win.format, 'FileNameW');
  assert.equal(win.buffer.toString('utf16le'), 'C:\\Vault\\My File.pdf\0');
  const linux = fileClipboardPayload('/home/test/my file #1.pdf', 'linux');
  assert.equal(linux.format, 'text/uri-list');
  assert.equal(linux.buffer.toString('utf8'), 'file:///home/test/my%20file%20%231.pdf\r\n');

  const f = await fixture();
  const notices: string[] = [];
  const host = globalThis as {
    onNotice?: (text: string) => void;
    lastClipboardBuffer?: { format: string; buffer: Buffer };
  };
  host.onNotice = (text) => notices.push(text);
  host.lastClipboardBuffer = undefined;
  try {
    // Provide a FileSystemAdapter-compatible vault adapter on the editor's app instance.
    const app = (f.editor as unknown as { app: { vault?: unknown } }).app;
    const copyButton = f.doc.querySelector<HTMLButtonElement>(
      'button[aria-label="Copy PDF to clipboard"]',
    )!;
    assert.ok(copyButton, 'Copy PDF to clipboard button must be present in toolbar');
    const redoButton = f.doc.querySelector<HTMLButtonElement>('button[aria-label^="Redo"]')!;
    assert.equal(redoButton.nextElementSibling, copyButton, 'button sits right after Redo');

    // Attach a real stub adapter by reading it through the fixture's editor module via unsupported fallback first.
    app.vault = { adapter: {} };
    copyButton.click();
    await pause(10);
    assert.match(notices.at(-1) ?? '', /only supported on desktop/i);

    // Now test dirty save before copy with a FileSystemAdapter instance.
    const field = f.session.add(1, [60, 600, 240, 630], 14, true);
    f.session.setValue(field.name, 'Saved before copy');
    assert.equal(f.writes(), 0);
    // Expose FileSystemAdapter on the bundled host for instanceof check:
    const adapterCtor = (globalThis as { testFileSystemAdapter?: new (base: string) => unknown })
      .testFileSystemAdapter!;
    app.vault = { adapter: new adapterCtor('/vault') };
    copyButton.click();
    await pause(40);
    assert.equal(f.writes(), 1, 'dirty session must save before copying the PDF');
    const copied = (globalThis as { lastClipboardBuffer?: { format: string; buffer: Buffer } })
      .lastClipboardBuffer;
    assert.equal(copied?.format, 'text/uri-list');
    assert.equal(copied?.buffer.toString('utf8'), 'file:///vault/folder/sample%20&%20copy.pdf\r\n');
    assert.equal(notices.at(-1), 'Copied PDF to clipboard.');
  } finally {
    delete host.onNotice;
    delete host.lastClipboardBuffer;
    f.dispose();
  }
});
