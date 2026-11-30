import { splitProps, type JSX } from "solid-js";
import { ActionButton, type ActionButtonProps } from "./action";

export type IconButtonProps = Omit<ActionButtonProps, "children" | "wide" | "busyLabel" | "aria-label"> & {
  label: string;
  children: JSX.Element;
};

export function IconButton(props: IconButtonProps) {
  const [local, rest] = splitProps(props, ["label", "class", "children"]);
  return <ActionButton {...rest} aria-label={local.label}
    class={local.class ? `ui-icon-button ${local.class}` : "ui-icon-button"}>
    {local.children}
  </ActionButton>;
}
