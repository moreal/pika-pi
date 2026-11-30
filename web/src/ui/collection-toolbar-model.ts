const visibleFilterLimit = 3;

export function collectionFilterSummary(filters: readonly string[]) {
  return {
    buttonLabel: filters.length === 0 ? "Filters" : `Filters (${filters.length})`,
    visible: filters.slice(0, visibleFilterLimit),
    hidden: Math.max(0, filters.length - visibleFilterLimit),
  };
}
