import { splitProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { TextRole, TextTone } from "./primitive-model";

type TextElement = "span" | "p" | "div" | "strong" | "code" | "h1" | "h2" | "h3" | "h4";

const defaultElement: Readonly<Record<TextRole, TextElement>> = {
  screen: "h1",
  section: "h2",
  body: "p",
  label: "span",
  meta: "span",
  code: "code",
};

export type TextProps = Omit<JSX.HTMLAttributes<HTMLElement>, "class" | "role"> & {
  as?: TextElement;
  role?: TextRole;
  tone?: TextTone;
  class?: string;
};

export function Text(props: TextProps) {
  const [local, rest] = splitProps(props, ["as", "role", "tone", "class", "children"]);
  const role = () => local.role ?? "body";
  return <Dynamic {...rest} component={local.as ?? defaultElement[role()]}
    class={local.class ? `ui-text ${local.class}` : "ui-text"}
    data-role={role()} data-tone={local.tone ?? "primary"}>
    {local.children}
  </Dynamic>;
}
