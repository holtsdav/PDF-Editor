import type { DOMWindow } from 'jsdom';

type Info = { cls?: string | string[]; text?: string; attr?: Record<string, string | number> };

/** Obsidian's per-window DOM helpers (node.win, win.createEl …) for a jsdom window. */
export function installObsidianDom(win: DOMWindow): void {
  const apply = <T extends Element>(el: T, info: Info | string = {}): T => {
    const options = typeof info === 'string' ? { cls: info } : info;
    if (options.cls) {
      el.setAttribute('class', [options.cls].flat().join(' '));
    }
    if (options.text) {
      el.textContent = options.text;
    }
    for (const [key, value] of Object.entries(options.attr ?? {})) {
      el.setAttribute(key, String(value));
    }
    return el;
  };
  if (!Object.getOwnPropertyDescriptor(win.Node.prototype, 'win')) {
    Object.defineProperty(win.Node.prototype, 'win', {
      configurable: true,
      get(this: Node) {
        return ((this as Document).defaultView ?? this.ownerDocument?.defaultView) as unknown;
      },
    });
  }
  Object.assign(win, {
    createEl: (tag: string, info?: Info | string) => apply(win.document.createElement(tag), info),
    createDiv: (info?: Info | string) => apply(win.document.createElement('div'), info),
    createSpan: (info?: Info | string) => apply(win.document.createElement('span'), info),
    createSvg: (tag: string, info?: Info | string) =>
      apply(win.document.createElementNS('http://www.w3.org/2000/svg', tag), info),
    createFragment: () => win.document.createDocumentFragment(),
  });
}
