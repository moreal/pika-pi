import { splitProps, type JSX } from "solid-js";
import { actionClass, type ActionSize, type ActionVariant } from "./action-model";
import { actionState } from "./primitive-model";

type ActionOptions = {
  variant?: ActionVariant;
  size?: ActionSize;
  wide?: boolean;
  class?: string;
};

export type ActionButtonProps = Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "disabled" | "onClick"> & ActionOptions & {
  disabled?: boolean;
  busy?: boolean;
  busyLabel?: string;
  onClick?: JSX.EventHandler<HTMLButtonElement, MouseEvent>;
};

export function ActionButton(props: ActionButtonProps) {
  const [local, rest] = splitProps(props, [
    "variant", "size", "wide", "class", "disabled", "busy", "busyLabel", "children", "type", "onClick",
  ]);
  const state = () => actionState({ disabled: local.disabled, busy: local.busy });
  return <button {...rest}
    type={local.type ?? "button"}
    class={actionClass(local.class)}
    data-variant={local.variant ?? "secondary"}
    data-size={local.size ?? "medium"}
    data-wide={local.wide || undefined}
    data-busy={local.busy || undefined}
    disabled={state().nativeDisabled}
    aria-disabled={state().ariaDisabled || undefined}
    aria-busy={state().ariaBusy || undefined}
    onClick={(event) => {
      if (!state().acceptsActivation) {
        event.preventDefault();
        return;
      }
      local.onClick?.(event);
    }}>
    {local.busy && local.busyLabel ? local.busyLabel : local.children}
  </button>;
}

export type ActionLinkProps = Omit<JSX.AnchorHTMLAttributes<HTMLAnchorElement>, "class"> & ActionOptions;

export function ActionLink(props: ActionLinkProps) {
  const [local, rest] = splitProps(props, ["variant", "size", "wide", "class", "children"]);
  return <a {...rest}
    class={actionClass(local.class)}
    data-variant={local.variant ?? "secondary"}
    data-size={local.size ?? "medium"}
    data-wide={local.wide || undefined}>
    {local.children}
  </a>;
}
