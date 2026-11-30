export type CompactValues<T> = Readonly<{
  visible: readonly T[];
  hidden: number;
}>;

export function compactValues<T>(values: readonly T[] | undefined, visibleLimit: number): CompactValues<T> {
  const source = values ?? [];
  const visible = source.slice(0, visibleLimit);
  return { visible, hidden: Math.max(0, source.length - visible.length) };
}

export function formatCount(count: number, locale?: string): string {
  return new Intl.NumberFormat(locale).format(count);
}

export function byteLimitMessage(label: string, value: string, maximumBytes: number): string {
  const bytes = new TextEncoder().encode(value).byteLength;
  return bytes <= maximumBytes ? "" : `${label} must be ${maximumBytes} UTF-8 bytes or fewer (currently ${bytes}).`;
}
