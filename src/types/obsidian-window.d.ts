// Obsidian installs its DOM helpers on every window, including pop-outs, but types them
// only as globals. Declare them on Window so elements can be made in their own window.
export {};
declare global {
  interface Window {
    createEl: typeof createEl;
    createDiv: typeof createDiv;
    createSpan: typeof createSpan;
    createSvg: typeof createSvg;
    createFragment: typeof createFragment;
  }
}
