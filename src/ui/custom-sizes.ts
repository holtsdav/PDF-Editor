/** Custom sizes: text in points, lines (ink, shapes) in points. */
export const TEXT_SIZE_RANGE = { min: 1, max: 200 } as const;
export const LINE_WIDTH_RANGE = { min: 0.5, max: 50 } as const;
export const SLIDER_STEPS = 1000;

/** Parse a point size typed with a dot or comma; undefined when out of range. */
export function parseSize(value: string, range: { min: number; max: number }): number | undefined {
  const text = value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(text)) {
    return undefined;
  }
  const number = Math.round(Number(text) * 100) / 100;
  return number >= range.min && number <= range.max ? number : undefined;
}

/** Map a size in `range` onto a logarithmic 0..SLIDER_STEPS position for small-value precision. */
export function sizeToSlider(value: number, range: { min: number; max: number }): number {
  const clamped = Math.max(range.min, Math.min(range.max, value));
  const t = Math.log(clamped / range.min) / Math.log(range.max / range.min);
  return Math.round(t * SLIDER_STEPS);
}

/** Inverse of `sizeToSlider`, rounded to clean increments for the scale. */
export function sliderToSize(position: number, range: { min: number; max: number }): number {
  const t = Math.max(0, Math.min(1, position / SLIDER_STEPS));
  const raw = range.min * Math.pow(range.max / range.min, t);
  const rounded =
    raw < 10 ? Math.round(raw * 10) / 10 : raw < 50 ? Math.round(raw * 2) / 2 : Math.round(raw);
  return Math.max(range.min, Math.min(range.max, rounded));
}

/** Compact decimal representation without trailing zeroes (e.g. 7.5, 14). */
export function formatSize(value: number): string {
  return String(Math.round(value * 100) / 100);
}
