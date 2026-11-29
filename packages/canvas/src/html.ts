/**
 * One renderer for the editor (React turns the tree into elements) and for exports (the server
 * serializes it for headless Chrome), so what an agent inspects is what the user sees. Frames are
 * flexbox containers; lengths are written with units so both consumers read them the same way.
 */
import type { CanvasColor, CanvasFrame, CanvasNode, CanvasPaint } from "@t3tools/contracts";

import { CANVAS_DEFAULTS, isSketchNode } from "./document.ts";
import { fontStack } from "./fonts.ts";
import { type SketchNode, sketchBounds } from "./geometry.ts";
import { CANVAS_ICONS } from "./icons.ts";
import { sketchElements, sketchOverhang } from "./sketch.ts";

export interface RenderElement {
  readonly tag: string;
  /** CSS properties in camelCase, as React takes them. */
  readonly style?: Readonly<Record<string, string | number>>;
  /** HTML attributes, or SVG attributes in kebab-case as they appear in markup. */
  readonly attrs?: Readonly<Record<string, string | number | boolean>>;
  readonly children?: ReadonlyArray<RenderElement | string>;
}

export const NODE_ID_ATTRIBUTE = "data-node-id";

const px = (value: number) => `${Math.round(value * 100) / 100}px`;

const color = (value: CanvasColor): string => (value === "ink" ? "currentColor" : value);

export function paintCss(paint: CanvasPaint): string {
  if (typeof paint === "string") return color(paint);
  const stops = paint.stops.map(
    (stop) => `${color(stop.color)} ${Math.round(stop.at * 1000) / 10}%`,
  );
  return paint.type === "linear"
    ? `linear-gradient(${paint.angle ?? 180}deg, ${stops.join(", ")})`
    : `radial-gradient(circle, ${stops.join(", ")})`;
}

const ALIGN = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  stretch: "stretch",
  baseline: "baseline",
} as const;
const JUSTIFY = {
  start: "flex-start",
  center: "center",
  end: "flex-end",
  "space-between": "space-between",
  "space-around": "space-around",
} as const;

type Layout = "none" | "row" | "column";

interface Context {
  /** The parent frame's layout, or null at the top level of the canvas. */
  readonly parentLayout: Layout | null;
  /** A node the editor draws itself while it edits it. */
  readonly editingId?: string | undefined;
}

const inFlow = (node: CanvasNode, context: Context) =>
  context.parentLayout !== null &&
  context.parentLayout !== "none" &&
  node.absolute !== true &&
  !isSketchNode(node);

function placement(node: CanvasNode, context: Context): Record<string, string | number> {
  const style: Record<string, string | number> = { boxSizing: "border-box" };
  if (inFlow(node, context)) {
    style.position = "relative";
    style.flexShrink = 0;
  } else {
    style.position = "absolute";
    style.left = px(node.x);
    style.top = px(node.y);
  }
  if (node.opacity !== undefined && node.opacity < 1) style.opacity = node.opacity;
  if (node.hidden) style.display = "none";
  return style;
}

/** Width or height for a sizing mode, given where the node sits. */
function sizeStyle(
  axis: "width" | "height",
  mode: "fixed" | "hug" | "fill",
  value: number,
  node: CanvasNode,
  context: Context,
  style: Record<string, string | number>,
): void {
  const flowing = inFlow(node, context);
  if (mode === "fill" && flowing) {
    const main =
      (context.parentLayout === "row" && axis === "width") ||
      (context.parentLayout === "column" && axis === "height");
    if (main) {
      style.flexGrow = 1;
      style.flexBasis = "0px";
      style[axis === "width" ? "minWidth" : "minHeight"] = "0px";
    } else {
      style.alignSelf = "stretch";
    }
    return;
  }
  if (mode === "fill" && context.parentLayout !== null) {
    style[axis] = "100%";
    return;
  }
  if (mode === "hug") {
    style[axis] = axis === "width" ? "max-content" : "auto";
    return;
  }
  style[axis] = px(value);
}

function boxStyle(
  node: Extract<CanvasNode, { readonly type: "frame" | "image" }>,
  style: Record<string, string | number>,
): void {
  if (node.fill) style.background = paintCss(node.fill);
  if (node.border && node.border.width > 0) {
    style.border = `${px(node.border.width)} ${node.border.style ?? "solid"} ${color(node.border.color)}`;
  }
  if (node.radius !== undefined) {
    style.borderRadius =
      typeof node.radius === "number" ? px(node.radius) : node.radius.map(px).join(" ");
  }
  if (node.shadows && node.shadows.length > 0) {
    style.boxShadow = node.shadows
      .map(
        (shadow) =>
          `${shadow.inset ? "inset " : ""}${px(shadow.x)} ${px(shadow.y)} ${px(shadow.blur)} ${px(shadow.spread ?? 0)} ${color(shadow.color)}`,
      )
      .join(", ");
  }
}

const paddingCss = (padding: CanvasFrame["padding"]): string | null =>
  padding === undefined
    ? null
    : typeof padding === "number"
      ? px(padding)
      : padding.map(px).join(" ");

const identity = (node: CanvasNode) => ({
  [NODE_ID_ATTRIBUTE]: node.id,
  "data-node-type": node.type,
});

function renderFrame(node: CanvasFrame, context: Context): RenderElement {
  const layout = node.layout ?? "none";
  const style = placement(node, context);
  // Hugging needs a layout to hug; without one the frame keeps its size.
  const widthMode =
    layout === "none" && node.widthMode === "hug" ? "fixed" : (node.widthMode ?? "fixed");
  const heightMode =
    layout === "none" && node.heightMode === "hug" ? "fixed" : (node.heightMode ?? "fixed");
  sizeStyle("width", widthMode, node.width, node, context, style);
  sizeStyle("height", heightMode, node.height, node, context, style);
  boxStyle(node, style);
  if (node.clip ?? CANVAS_DEFAULTS.clip) style.overflow = "hidden";
  if (layout !== "none") {
    style.display = node.hidden ? "none" : "flex";
    style.flexDirection = layout;
    if (node.gap) style.gap = px(node.gap);
    const padding = paddingCss(node.padding);
    if (padding !== null) style.padding = padding;
    style.alignItems = ALIGN[node.align ?? "start"];
    style.justifyContent = JUSTIFY[node.justify ?? "start"];
    if (node.wrap) style.flexWrap = "wrap";
  }
  const childContext: Context = { parentLayout: layout, editingId: context.editingId };
  return {
    tag: "div",
    style,
    attrs: identity(node),
    children: node.children.map((child) => renderNode(child, childContext)),
  };
}

function renderText(node: Extract<CanvasNode, { type: "text" }>, context: Context): RenderElement {
  const style = placement(node, context);
  const mode = node.widthMode ?? "hug";
  sizeStyle("width", mode, node.width ?? 0, node, context, style);
  style.whiteSpace = mode === "hug" ? "pre" : "pre-wrap";
  style.overflowWrap = "break-word";
  style.fontFamily = fontStack(node.fontFamily);
  style.fontSize = px(node.fontSize ?? CANVAS_DEFAULTS.fontSize);
  style.fontWeight = node.fontWeight ?? CANVAS_DEFAULTS.fontWeight;
  style.lineHeight = node.lineHeight ?? CANVAS_DEFAULTS.lineHeight;
  if (node.letterSpacing) style.letterSpacing = px(node.letterSpacing);
  style.color = color(node.color ?? "ink");
  if (node.textAlign) style.textAlign = node.textAlign;
  if (node.italic) style.fontStyle = "italic";
  if (node.decoration && node.decoration !== "none") style.textDecoration = node.decoration;
  if (node.textTransform && node.textTransform !== "none") style.textTransform = node.textTransform;
  if (node.maxLines) {
    style.display = node.hidden ? "none" : "-webkit-box";
    style.WebkitBoxOrient = "vertical";
    style.WebkitLineClamp = node.maxLines;
    style.overflow = "hidden";
  }
  // An empty line still needs height, so the caret has somewhere to go.
  const text = context.editingId === node.id ? "" : node.text || "​";
  return { tag: "div", style, attrs: identity(node), children: [text] };
}

function renderImage(
  node: Extract<CanvasNode, { type: "image" }>,
  context: Context,
): RenderElement {
  const style = placement(node, context);
  sizeStyle(
    "width",
    node.widthMode === "hug" ? "fixed" : (node.widthMode ?? "fixed"),
    node.width,
    node,
    context,
    style,
  );
  sizeStyle(
    "height",
    node.heightMode === "hug" ? "fixed" : (node.heightMode ?? "fixed"),
    node.height,
    node,
    context,
    style,
  );
  boxStyle(node, style);
  style.display = node.hidden ? "none" : "block";
  style.objectFit = node.fit ?? CANVAS_DEFAULTS.fit;
  return {
    tag: "img",
    style,
    attrs: { ...identity(node), src: node.src, alt: node.name ?? "", draggable: false },
  };
}

function renderIcon(node: Extract<CanvasNode, { type: "icon" }>, context: Context): RenderElement {
  const style = placement(node, context);
  const size = node.size ?? CANVAS_DEFAULTS.size;
  style.width = px(size);
  style.height = px(size);
  style.display = node.hidden ? "none" : "block";
  style.color = color(node.color ?? "ink");
  return {
    tag: "svg",
    style,
    attrs: {
      ...identity(node),
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": node.strokeWidth ?? CANVAS_DEFAULTS.iconStrokeWidth,
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    },
    children: (CANVAS_ICONS[node.icon] ?? []).map(([tag, attrs]) => ({ tag, attrs })),
  };
}

function renderSketch(node: SketchNode, context: Context): RenderElement {
  const bounds = sketchBounds(node);
  const pad = sketchOverhang(node);
  const left = bounds.x - pad;
  const top = bounds.y - pad;
  const width = bounds.width + pad * 2;
  const height = bounds.height + pad * 2;
  const style = placement(node, context);
  style.left = px(left);
  style.top = px(top);
  style.width = px(width);
  style.height = px(height);
  style.overflow = "visible";
  style.pointerEvents = "none";
  // Moving the editing label's text out of the shape keeps it from drawing twice.
  const shown = context.editingId === node.id && "text" in node ? { ...node, text: "" } : node;
  return {
    tag: "svg",
    style,
    attrs: {
      ...identity(node),
      xmlns: "http://www.w3.org/2000/svg",
      viewBox: `${left} ${top} ${width} ${height}`,
    },
    children: [
      // Strokes and fills take pointer events; the empty box around them does not.
      { tag: "g", attrs: { "pointer-events": "visiblePainted" }, children: sketchElements(shown) },
    ],
  };
}

export function renderNode(node: CanvasNode, context: Context): RenderElement {
  switch (node.type) {
    case "frame":
      return renderFrame(node, context);
    case "text":
      return renderText(node, context);
    case "image":
      return renderImage(node, context);
    case "icon":
      return renderIcon(node, context);
    default:
      return renderSketch(node, context);
  }
}

/** Top-level nodes, positioned in canvas coordinates. */
export const renderCanvas = (
  nodes: ReadonlyArray<CanvasNode>,
  options?: { readonly editingId?: string | undefined },
): RenderElement[] =>
  nodes.map((node) => renderNode(node, { parentLayout: null, editingId: options?.editingId }));

const UNITLESS = new Set([
  "opacity",
  "flexGrow",
  "flexShrink",
  "fontWeight",
  "lineHeight",
  "WebkitLineClamp",
  "zIndex",
]);

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) =>
    char === "&"
      ? "&amp;"
      : char === "<"
        ? "&lt;"
        : char === ">"
          ? "&gt;"
          : char === '"'
            ? "&quot;"
            : "&#39;",
  );

const cssName = (name: string) =>
  name.startsWith("Webkit") ? `-webkit-${kebab(name.slice(6))}` : kebab(name);
const kebab = (name: string) =>
  name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`).replace(/^-/, "");

/** Markup for a static page, with text and attribute values escaped. */
export function renderToHtml(element: RenderElement | string): string {
  if (typeof element === "string") return escapeHtml(element);
  const style = element.style
    ? Object.entries(element.style)
        .map(
          ([name, value]) =>
            `${cssName(name)}:${typeof value === "number" && !UNITLESS.has(name) ? `${value}px` : value}`,
        )
        .join(";")
    : "";
  const attrs = Object.entries(element.attrs ?? {})
    .filter(([, value]) => value !== false)
    .map(([name, value]) =>
      value === true ? ` ${name}` : ` ${name}="${escapeHtml(String(value))}"`,
    )
    .join("");
  const styleAttr = style === "" ? "" : ` style="${escapeHtml(style)}"`;
  if (element.tag === "img") return `<img${attrs}${styleAttr}>`;
  const children = (element.children ?? []).map(renderToHtml).join("");
  return `<${element.tag}${attrs}${styleAttr}>${children}</${element.tag}>`;
}
