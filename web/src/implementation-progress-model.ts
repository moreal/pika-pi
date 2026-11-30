export type ProgressOrder = "chronological" | "newest-first";

export function visibleProgress<Event>(events: readonly Event[], limit: number, order: ProgressOrder): Event[] {
  const visible = events.slice(-Math.max(0, limit));
  return order === "chronological" ? visible : visible.reverse();
}
