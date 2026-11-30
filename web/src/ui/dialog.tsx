import { Dialog as KobalteDialog } from "@kobalte/core/dialog";
import { splitProps, type ComponentProps } from "solid-js";

type DialogRootProps = ComponentProps<typeof KobalteDialog>;
type DialogTriggerProps = ComponentProps<typeof KobalteDialog.Trigger>;
type DialogContentProps = ComponentProps<typeof KobalteDialog.Content>;
type DialogTitleProps = ComponentProps<typeof KobalteDialog.Title>;
type DialogDescriptionProps = ComponentProps<typeof KobalteDialog.Description>;
type DialogCloseProps = ComponentProps<typeof KobalteDialog.CloseButton>;

function DialogRoot(props: DialogRootProps) {
  return <KobalteDialog {...props} />;
}

function DialogTrigger(props: DialogTriggerProps) {
  return <KobalteDialog.Trigger {...props} />;
}

function DialogContent(props: DialogContentProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return <KobalteDialog.Portal>
    <KobalteDialog.Overlay class="ui-dialog-overlay" />
    <KobalteDialog.Content {...rest}
      class={local.class ? `ui-dialog-content ${local.class}` : "ui-dialog-content"}>
      {local.children}
    </KobalteDialog.Content>
  </KobalteDialog.Portal>;
}

function DialogTitle(props: DialogTitleProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteDialog.Title {...rest}
    class={local.class ? `ui-dialog-title ${local.class}` : "ui-dialog-title"} />;
}

function DialogDescription(props: DialogDescriptionProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteDialog.Description {...rest}
    class={local.class ? `ui-dialog-description ${local.class}` : "ui-dialog-description"} />;
}

function DialogClose(props: DialogCloseProps) {
  const [local, rest] = splitProps(props, ["class", "children", "aria-label"]);
  const label = () => local["aria-label"] ?? (typeof local.children === "string" ? local.children : undefined);
  return <KobalteDialog.CloseButton {...rest} aria-label={label()}
    class={local.class ? `ui-dialog-close ${local.class}` : "ui-dialog-close"}>{local.children}</KobalteDialog.CloseButton>;
}

export const Dialog = Object.assign(DialogRoot, {
  Trigger: DialogTrigger,
  Content: DialogContent,
  Title: DialogTitle,
  Description: DialogDescription,
  Close: DialogClose,
});
