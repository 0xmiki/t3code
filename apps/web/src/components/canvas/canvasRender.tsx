import type { RenderElement } from "@t3tools/canvas/html";
import type { CanvasNode } from "@t3tools/contracts";
import { renderNode } from "@t3tools/canvas/html";
import { createElement, memo, type ReactNode } from "react";

/** SVG attributes to React prop names (`stroke-width` → `strokeWidth`); data-* stay as they are. */
function reactProps(element: RenderElement, key: number | undefined) {
  const props: Record<string, unknown> = { key };
  for (const [name, value] of Object.entries(element.attrs ?? {})) {
    const prop =
      name === "xml:space"
        ? "xmlSpace"
        : name.startsWith("data-")
          ? name
          : name.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
    props[prop] = value;
  }
  if (element.style) props.style = element.style;
  return props;
}

function toReact(element: RenderElement | string, key?: number): ReactNode {
  if (typeof element === "string") return element;
  const children = (element.children ?? []).map((child, index) => toReact(child, index));
  return createElement(element.tag, reactProps(element, key), ...children);
}

/** One top-level node; untouched subtrees keep their identity, so panning skips them. */
export const CanvasNodeView = memo(function CanvasNodeView(props: {
  readonly node: CanvasNode;
  readonly editingId: string | null;
}) {
  return toReact(
    renderNode(props.node, { parentLayout: null, editingId: props.editingId ?? undefined }),
  );
});
