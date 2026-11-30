import { For, Show, type JSX } from "solid-js";
import { Status } from "./status";
import { numericColumn, textColumn, type TableColumn, type TableDensity } from "./table-model";

export { numericColumn, textColumn };

export type TableState =
  | { kind: "ready" }
  | { kind: "loading"; label?: string }
  | { kind: "empty"; label: string }
  | { kind: "error"; label: string };

function tableStateLabel(state: TableState): string {
  switch (state.kind) {
    case "ready": return "";
    case "loading": return state.label ?? "Loading records…";
    case "empty":
    case "error": return state.label;
  }
}

export function DataTable(props: {
  label: string;
  columns: readonly TableColumn[];
  density?: TableDensity;
  scroll?: "bounded" | "page";
  children?: JSX.Element;
  state?: TableState;
}) {
  const scroll = () => props.scroll ?? "bounded";
  return <div class="data-table-region" data-scroll={scroll()} role="region" aria-label={props.label} tabIndex={0}>
    <table class="data-table" data-density={props.density ?? "middle"}>
      <caption class="visually-hidden">{props.label}</caption>
      <thead><tr><For each={props.columns}>{(column) =>
        <th scope="col" classList={{ numeric: column.align === "end" }}>{column.label}</th>
      }</For></tr></thead>
      <tbody>
        <Show when={(props.state ?? { kind: "ready" as const }).kind === "ready"} fallback={
          <tr><td class="ui-table-state" colSpan={props.columns.length}
            role={props.state?.kind === "error" ? "alert" : props.state?.kind === "loading" ? "status" : undefined}>
            {tableStateLabel(props.state ?? { kind: "ready" })}
          </td></tr>
        }>{props.children}</Show>
      </tbody>
    </table>
  </div>;
}

export const StatusLabel = Status;
