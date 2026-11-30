import type { ComponentProps } from "solid-js";
import { ResultDiff } from "../result-diff";

export type DiffProps = ComponentProps<typeof ResultDiff>;

export function Diff(props: DiffProps) {
  return <section class="pattern-diff" aria-label="Code changes">
    <ResultDiff {...props} />
  </section>;
}
