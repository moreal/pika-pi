import { splitProps, type JSX } from "solid-js";
import type { SkeletonShape } from "./primitive-model";

export type SkeletonProps = Omit<JSX.HTMLAttributes<HTMLSpanElement>, "class"> & {
  shape?: SkeletonShape;
  lines?: number;
  class?: string;
};

export function Skeleton(props: SkeletonProps) {
  const [local, rest] = splitProps(props, ["shape", "lines", "class"]);
  return <span {...rest} class={local.class ? `ui-skeleton ${local.class}` : "ui-skeleton"}
    data-shape={local.shape ?? "text"} data-lines={local.lines ?? 1}
    aria-hidden="true" />;
}
