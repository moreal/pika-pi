import { splitProps, type JSX } from "solid-js";
import type { BadgeTone } from "./badge-model";

export type BadgeProps = JSX.HTMLAttributes<HTMLSpanElement> & {
  tone?: BadgeTone;
};

export function Badge(props: BadgeProps) {
  const [local, rest] = splitProps(props, ["tone", "class", "children"]);
  return <span {...rest} class={local.class ? `ui-badge ${local.class}` : "ui-badge"} data-tone={local.tone ?? "neutral"}>
    {local.children}
  </span>;
}
