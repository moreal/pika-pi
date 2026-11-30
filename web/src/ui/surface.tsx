import { splitProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { SurfaceRole } from "./primitive-model";

type SurfaceElement = "div" | "section" | "article" | "aside";

export type SurfaceProps = Omit<JSX.HTMLAttributes<HTMLElement>, "class"> & {
  as?: SurfaceElement;
  variant?: SurfaceRole;
  padding?: "none" | "compact" | "regular" | "spacious";
  bordered?: boolean;
  class?: string;
};

export function Surface(props: SurfaceProps) {
  const [local, rest] = splitProps(props, ["as", "variant", "padding", "bordered", "class", "children"]);
  return <Dynamic {...rest} component={local.as ?? "div"}
    class={local.class ? `ui-surface ${local.class}` : "ui-surface"}
    data-role={local.variant ?? "base"}
    data-padding={local.padding ?? "regular"}
    data-bordered={local.bordered || undefined}>
    {local.children}
  </Dynamic>;
}
