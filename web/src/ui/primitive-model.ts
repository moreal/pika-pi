export const textRoles = ["screen", "section", "body", "label", "meta", "code"] as const;
export const textTones = ["primary", "secondary", "brand", "critical"] as const;
export const surfaceRoles = ["canvas", "base", "subtle", "floating"] as const;
export const skeletonShapes = ["text", "circle", "block"] as const;

export type TextRole = (typeof textRoles)[number];
export type TextTone = (typeof textTones)[number];
export type SurfaceRole = (typeof surfaceRoles)[number];
export type SkeletonShape = (typeof skeletonShapes)[number];

export function fieldIds(control: string) {
  return {
    control,
    label: `${control}-label`,
    description: `${control}-description`,
    error: `${control}-error`,
  };
}

export function actionState(state: { disabled?: boolean; busy?: boolean }) {
  const disabled = state.disabled === true;
  const busy = state.busy === true;
  return {
    nativeDisabled: disabled,
    ariaDisabled: disabled || busy,
    ariaBusy: busy,
    acceptsActivation: !disabled && !busy,
  };
}
