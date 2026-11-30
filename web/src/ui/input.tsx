import { TextField } from "@kobalte/core/text-field";
import { splitProps, type ComponentProps } from "solid-js";

type InputProps = ComponentProps<typeof TextField.Input>;
type TextAreaProps = ComponentProps<typeof TextField.TextArea>;

export function Input(props: InputProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField.Input {...rest} class={local.class ? `ui-input ${local.class}` : "ui-input"} />;
}

export function TextArea(props: TextAreaProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField.TextArea {...rest} class={local.class ? `ui-input ${local.class}` : "ui-input"} />;
}
