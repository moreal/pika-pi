export const actionVariants = ["primary", "secondary", "tertiary", "danger"] as const;
export const actionSizes = ["medium", "large"] as const;

export type ActionVariant = typeof actionVariants[number];
export type ActionSize = typeof actionSizes[number];

export function actionClass(className?: string): string {
  return className ? `ui-action ${className}` : "ui-action";
}
