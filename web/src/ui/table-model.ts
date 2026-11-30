export const tableDensities: readonly ["middle", "high"] = ["middle", "high"];

export type TableDensity = (typeof tableDensities)[number];

export interface TableColumn {
  readonly label: string;
  readonly align: "start" | "end";
}

export function textColumn(label: string): TableColumn {
  return { label, align: "start" };
}

export function numericColumn(label: string): TableColumn {
  return { label, align: "end" };
}
