export const FONT_STACKS = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif',
  serif: 'ui-serif, Georgia, Cambria, "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
} as const;

/** A node's `fontFamily` as a CSS font stack; named families fall back to sans. */
export function fontStack(family: string | undefined): string {
  if (family === undefined || family === "sans") return FONT_STACKS.sans;
  if (family === "serif" || family === "mono") return FONT_STACKS[family];
  return `"${family}", ${FONT_STACKS.sans}`;
}
