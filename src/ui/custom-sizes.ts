/** Custom sizes: text in points, lines (ink, shapes) in points. */
export const TEXT_SIZE_RANGE = { min: 1, max: 200 } as const;
export const LINE_WIDTH_RANGE = { min: 0.5, max: 50 } as const;

/** Parse a point size typed with a dot or comma; undefined when out of range. */
export function parseSize(value: string, range: { min: number; max: number }): number | undefined {
  const text = value.trim().replace(',', '.');
  if (!/^\d+(?:\.\d+)?$|^\.\d+$/.test(text)) {
    return undefined;
  }
  const number = Math.round(Number(text) * 100) / 100;
  return number >= range.min && number <= range.max ? number : undefined;
}
