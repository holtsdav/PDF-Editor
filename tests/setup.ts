// Plugin code uses window timers (Obsidian pop-out windows); Node tests provide one window.
const host = globalThis as unknown as {
  window?: unknown;
  requestAnimationFrame?: (callback: () => void) => unknown;
  cancelAnimationFrame?: (handle: ReturnType<typeof setTimeout>) => void;
};
host.window ??= globalThis;
// PDF.js schedules rendering with animation frames once a window exists.
host.requestAnimationFrame ??= (callback) => setTimeout(callback, 0);
host.cancelAnimationFrame ??= (handle) => clearTimeout(handle);
