import { setTooltip } from 'obsidian';
import { cssColor, parseColor } from '../pdf/text-format';
import type { PdfColor } from '../pdf/text-format';
import { SLIDER_STEPS, formatSize, parseSize, sizeToSlider, sliderToSize } from './custom-sizes';
export {
  LINE_WIDTH_RANGE,
  SLIDER_STEPS,
  TEXT_SIZE_RANGE,
  formatSize,
  parseSize,
  sizeToSlider,
  sliderToSize,
} from './custom-sizes';

export interface CustomColorControl {
  element: HTMLElement;
  input: HTMLInputElement;
  setColor(color: PdfColor, active?: boolean): void;
  setDisabled(disabled: boolean): void;
}

export interface CustomSizeControl {
  element: HTMLElement;
  slider: HTMLInputElement;
  setValue(value: number): void;
  setDisabled(disabled: boolean): void;
  cancel(): boolean;
}

/**
 * A colour picker swatch after a palette. It shows a clean rainbow wheel until a colour
 * outside the palette is active, then shows that colour with a small rainbow badge and
 * the same selected ring style as preset swatches.
 */
export function customColorSwatch(
  parent: HTMLElement,
  options: {
    color: PdfColor;
    palette: readonly string[];
    active?: boolean;
    pick(color: PdfColor): void;
    preview?(color: PdfColor): void;
    cls?: string;
  },
): CustomColorControl {
  const wrap = parent.createEl('label', {
    cls: ['pfs-custom-color', ...(options.cls ? [options.cls] : [])],
  });
  wrap.createSpan({ cls: 'pfs-custom-color-disc', attr: { 'aria-hidden': 'true' } });
  wrap.createSpan({ cls: 'pfs-custom-color-badge', attr: { 'aria-hidden': 'true' } });
  const input = wrap.createEl('input', {
    cls: 'pfs-custom-color-input',
    attr: {
      type: 'color',
      'aria-label': 'Custom color',
    },
  });
  setTooltip(wrap, 'Custom color');
  const inPalette = (hex: string) =>
    options.palette.some((item) => item.toLowerCase() === hex.toLowerCase());
  const setColor = (color: PdfColor, active = true) => {
    const hex = cssColor(color);
    const custom = active && !inPalette(hex);
    input.value = hex;
    wrap.style.setProperty('--pfs-custom-color', hex);
    wrap.classList.toggle('is-custom', custom);
    input.setAttribute('aria-pressed', String(custom));
  };
  const setDisabled = (disabled: boolean) => {
    input.disabled = disabled;
    wrap.classList.toggle('is-disabled', disabled);
  };
  setColor(options.color, options.active ?? true);
  // Keep selection-bar or parent pointerdown/mousedown handlers from blocking the picker.
  wrap.addEventListener('pointerdown', (event) => event.stopPropagation());
  wrap.addEventListener('mousedown', (event) => event.stopPropagation());
  input.addEventListener('input', () => {
    const value = parseColor(input.value);
    setColor(value, true);
    options.preview?.(value);
  });
  input.addEventListener('change', () => {
    const value = parseColor(input.value);
    setColor(value, true);
    options.pick(value);
  });
  return { element: wrap, input, setColor, setDisabled };
}

/** Open the system colour picker on its own (from a menu item) and apply the choice. */
export function pickColor(doc: Document, color: PdfColor, pick: (color: PdfColor) => void): void {
  const input = doc.win.createEl('input', {
    cls: 'pfs-hidden-color-picker',
    attr: { type: 'color', 'aria-label': 'Custom color' },
  });
  input.value = cssColor(color);
  doc.body.append(input);
  const done = () => input.remove();
  input.addEventListener('change', () => {
    pick(parseColor(input.value));
    done();
  });
  input.addEventListener('blur', () => doc.win.setTimeout(done, 0));
  try {
    input.showPicker();
  } catch {
    input.click();
  }
}

/**
 * A slider with a numeric value label under preset size buttons.
 * Dragging previews live and commits once on release; double-clicking the number edits it
 * directly (Enter/blur commits, Escape cancels, invalid or out-of-range input reverts).
 */
export function customSizeInput(
  parent: HTMLElement,
  options: {
    value: number;
    presets: readonly number[];
    range: { min: number; max: number };
    label: string;
    unit?: string;
    disabled?: boolean;
    begin?(): boolean;
    preview?(value: number): void;
    finish?(cancel: boolean, value: number): void;
    change(value: number): void;
  },
): CustomSizeControl {
  const doc = parent.ownerDocument;
  const unit = options.unit ?? 'pt';
  const wrap = parent.createDiv({ cls: 'pfs-custom-size' });
  const slider = wrap.createEl('input', {
    cls: 'pfs-size-slider',
    attr: {
      type: 'range',
      min: '0',
      max: String(SLIDER_STEPS),
      step: '1',
      'aria-label': options.label,
      'aria-valuemin': String(options.range.min),
      'aria-valuemax': String(options.range.max),
    },
  });
  const valueWrap = wrap.createDiv({ cls: 'pfs-size-value-wrap' });
  const valueLabel = valueWrap.createSpan({ cls: 'pfs-size-value' });
  const editInput = valueWrap.createEl('input', {
    cls: 'pfs-size-edit',
    attr: {
      type: 'text',
      inputmode: 'decimal',
      spellcheck: 'false',
      'aria-label': `${options.label} value`,
    },
  });
  editInput.hidden = true;
  valueWrap.createSpan({
    cls: 'pfs-custom-size-unit',
    text: unit,
    attr: { 'aria-hidden': 'true' },
  });
  setTooltip(valueWrap, 'Double-click to edit');

  let current = options.value;
  let disabled = !!options.disabled;
  let dragging = false;
  let dragStart = current;
  let editing = false;
  let releaseTimer: number | undefined;

  const clearReleaseTimer = () => {
    if (releaseTimer !== undefined) {
      doc.defaultView?.clearTimeout(releaseTimer);
      releaseTimer = undefined;
    }
  };
  const sync = (value: number) => {
    current = value;
    const pos = sizeToSlider(value, options.range);
    slider.value = String(pos);
    slider.style.setProperty('--pfs-slider-pct', `${(pos / SLIDER_STEPS) * 100}%`);
    const formatted = formatSize(value);
    valueLabel.textContent = formatted;
    slider.setAttribute('aria-valuenow', formatted);
    slider.setAttribute('aria-valuetext', `${formatted} ${unit}`);
    const custom = !options.presets.some((preset) => Math.abs(preset - value) < 0.001);
    wrap.classList.toggle('is-custom', custom);
  };
  const setDisabled = (next: boolean) => {
    disabled = next;
    slider.disabled = next;
    editInput.disabled = next;
    wrap.classList.toggle('is-disabled', next);
    if (next && editing) {
      finishEdit(false);
    }
  };
  const cancel = (): boolean => {
    clearReleaseTimer();
    if (!dragging) {
      return false;
    }
    dragging = false;
    sync(dragStart);
    options.finish?.(true, dragStart);
    return true;
  };
  const finishEdit = (commit: boolean) => {
    if (!editing) {
      return;
    }
    editing = false;
    valueWrap.classList.remove('is-editing');
    editInput.hidden = true;
    valueLabel.hidden = false;
    if (!commit) {
      return;
    }
    const parsed = parseSize(editInput.value, options.range);
    if (parsed !== undefined) {
      sync(parsed);
      options.change(parsed);
    }
  };

  sync(current);
  setDisabled(disabled);

  slider.addEventListener('pointerdown', (event) => {
    event.stopPropagation();
    clearReleaseTimer();
  });
  slider.addEventListener('input', () => {
    clearReleaseTimer();
    const next = sliderToSize(Number(slider.value), options.range);
    if (!dragging) {
      if (options.begin && !options.begin()) {
        sync(current);
        return;
      }
      dragStart = current;
      dragging = true;
    }
    sync(next);
    options.preview?.(next);
  });
  slider.addEventListener('change', () => {
    clearReleaseTimer();
    const next = sliderToSize(Number(slider.value), options.range);
    sync(next);
    if (dragging) {
      dragging = false;
      if (options.finish) {
        options.finish(false, next);
      } else {
        options.change(next);
      }
    } else {
      options.change(next);
    }
  });
  slider.addEventListener('pointerup', () => {
    if (!dragging) {
      return;
    }
    // If a drag returned to its starting position, change may not fire; release the gesture cleanly.
    clearReleaseTimer();
    releaseTimer = doc.defaultView?.setTimeout(() => {
      releaseTimer = undefined;
      if (!dragging) {
        return;
      }
      const next = sliderToSize(Number(slider.value), options.range);
      dragging = false;
      if (options.finish) {
        options.finish(next === dragStart, next);
      } else if (next !== dragStart) {
        options.change(next);
      }
    }, 0);
  });
  slider.addEventListener('pointercancel', () => {
    cancel();
  });
  const stepSize = (direction: -1 | 1): number => {
    for (
      let pos = sizeToSlider(current, options.range);
      pos >= 0 && pos <= SLIDER_STEPS;
      pos += direction
    ) {
      const candidate = sliderToSize(pos, options.range);
      if (direction > 0 ? candidate > current : candidate < current) {
        return candidate;
      }
    }
    return direction > 0 ? options.range.max : options.range.min;
  };
  slider.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && dragging) {
      event.preventDefault();
      event.stopPropagation();
      cancel();
      return;
    }
    if (disabled) {
      return;
    }
    let next: number | undefined;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      next = stepSize(1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      next = stepSize(-1);
    } else if (event.key === 'Home') {
      next = options.range.min;
    } else if (event.key === 'End') {
      next = options.range.max;
    }
    if (next === undefined) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clearReleaseTimer();
    if (next === current) {
      return;
    }
    sync(next);
    if (dragging) {
      options.preview?.(next);
    } else {
      options.change(next);
    }
  });

  valueWrap.addEventListener('pointerdown', (event) => event.stopPropagation());
  valueWrap.addEventListener('dblclick', (event) => {
    if (disabled || editing) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    cancel();
    editing = true;
    valueWrap.classList.add('is-editing');
    valueLabel.hidden = true;
    editInput.hidden = false;
    editInput.value = formatSize(current);
    editInput.focus({ preventScroll: true });
    editInput.select();
  });
  editInput.addEventListener('pointerdown', (event) => event.stopPropagation());
  editInput.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      finishEdit(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      finishEdit(false);
    }
  });
  editInput.addEventListener('blur', () => {
    finishEdit(true);
  });

  return {
    element: wrap,
    slider,
    setValue: (value: number) => {
      cancel();
      sync(value);
    },
    setDisabled,
    cancel,
  };
}
