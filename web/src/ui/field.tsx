import { TextField } from "@kobalte/core/text-field";
import { splitProps, type ComponentProps } from "solid-js";

type FieldRootProps = ComponentProps<typeof TextField>;
type FieldLabelProps = ComponentProps<typeof TextField.Label>;
type FieldDescriptionProps = ComponentProps<typeof TextField.Description>;
type FieldErrorProps = ComponentProps<typeof TextField.ErrorMessage>;

function FieldRoot(props: FieldRootProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField {...rest} class={local.class ? `ui-field ${local.class}` : "ui-field"} />;
}

function FieldLabel(props: FieldLabelProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField.Label {...rest} class={local.class ? `ui-field-label ${local.class}` : "ui-field-label"} />;
}

function FieldDescription(props: FieldDescriptionProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField.Description {...rest}
    class={local.class ? `ui-field-description ${local.class}` : "ui-field-description"} />;
}

function FieldError(props: FieldErrorProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <TextField.ErrorMessage {...rest}
    class={local.class ? `ui-field-error ${local.class}` : "ui-field-error"} />;
}

export const Field = Object.assign(FieldRoot, {
  Label: FieldLabel,
  Description: FieldDescription,
  Error: FieldError,
});
