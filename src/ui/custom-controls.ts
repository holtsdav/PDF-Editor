import { setTooltip } from 'obsidian';
import { cssColor, parseColor } from '../pdf/text-format';
import type { PdfColor } from '../pdf/text-format';
import { parseSize } from './custom-sizes';
export { LINE_WIDTH_RANGE, TEXT_SIZE_RANGE, parseSize } from './custom-sizes';

/**
 * A colour picker swatch after a palette. It shows a rainbow ring until a colour
 * outside the palette is chosen, then that colour. Choosing previews live (input) and
 * applies once (change), so a drag across the picker is one edit.
 */
export function customColorSwatch(
  parent: HTMLElement,
  options: {
    color: PdfColor;
    palette: readonly string[];
    pick(color: PdfColor): void;
    preview?(color: PdfColor): void;
    cls?: string;
  },
): HTMLInputElement {
  const current = cssColor(options.color);
  const custom = !options.palette.some((hex) => hex.toLowerCase() === current.toLowerCase());
  const input = parent.createEl('input', {
    cls: ['pfs-custom-color', ...(options.cls ? [options.cls] : [])],
    attr: {
      type: 'color',
      'aria-label': 'Custom color',
      'aria-pressed': String(custom),
    },
  });
  input.value = current;
  input.classList.toggle('is-custom', custom);
  setTooltip(input, 'Custom color');
  input.addEventListener('pointerdown', (event) => event.stopPropagation());
  input.addEventListener('input', () => options.preview?.(parseColor(input.value)));
  input.addEventListener('change', () => {
    input.classList.add('is-custom');
    input.setAttribute('aria-pressed', 'true');
    options.pick(parseColor(input.value));
  });
  return input;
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
 * A small "custom size" field after preset size buttons. It commits on Enter or when
 * focus leaves, rejects values outside the range and shows the current size when it is
 * not one of the presets.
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
    change(value: number): void;
  },
): HTMLInputElement {
  const wrap = parent.createDiv({ cls: 'pfs-custom-size' });
  const input = wrap.createEl('input', {
    attr: {
      type: 'text',
      inputmode: 'decimal',
      'aria-label': options.label,
      placeholder: `${options.range.min}–${options.range.max}`,
    },
  });
  wrap.createSpan({ cls: 'pfs-custom-size-unit', text: options.unit ?? 'pt' });
  const custom = !options.presets.includes(options.value);
  input.value = custom ? String(options.value) : '';
  wrap.classList.toggle('is-custom', custom);
  input.disabled = !!options.disabled;
  setTooltip(input, options.label);
  let committed = custom ? options.value : undefined;
  const commit = () => {
    if (!input.value.trim()) {
      wrap.classList.remove('is-invalid');
      return;
    }
    const value = parseSize(input.value, options.range);
    wrap.classList.toggle('is-invalid', value === undefined);
    // A preset choice clears is-custom, so the same custom size applies again after it.
    if (value !== undefined && (value !== committed || !wrap.classList.contains('is-custom'))) {
      committed = value;
      input.value = String(value);
      wrap.classList.add('is-custom');
      options.change(value);
    }
  };
  input.addEventListener('pointerdown', (event) => event.stopPropagation());
  input.addEventListener('keydown', (event) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      input.blur();
    }
  });
  input.addEventListener('change', commit);
  return input;
}
