/** Whiteboard shapes (rect, ellipse, line, draw) as SVG elements in their parent's coordinates. */
import type { CanvasColor, CanvasPoint } from "@t3tools/contracts";

import { CANVAS_DEFAULTS } from "./document.ts";
import { FONT_STACKS } from "./fonts.ts";
import { type SketchNode, strokeWidthOf } from "./geometry.ts";
import type { RenderElement } from "./html.ts";

const LINE_HEIGHT = 1.25;

/** `ink` paints with `currentColor`, so the surrounding theme decides it. */
const paint = (color: CanvasColor | null | undefined, fallback: string): string =>
  color === null
    ? "none"
    : color === undefined
      ? fallback
      : color === "ink"
        ? "currentColor"
        : color;

const fmt = (value: number) => Math.round(value * 100) / 100;

function strokeAttrs(node: SketchNode): Record<string, string | number> {
  const width = strokeWidthOf(node);
  const dash = node.dash ?? CANVAS_DEFAULTS.dash;
  return {
    stroke: width === 0 ? "none" : paint(node.stroke, "currentColor"),
    "stroke-width": width,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    ...(dash === "dashed"
      ? { "stroke-dasharray": `${width * 4} ${width * 3}` }
      : dash === "dotted"
        ? { "stroke-dasharray": `0 ${width * 2.5}` }
        : {}),
  };
}

function polylinePath(x: number, y: number, points: ReadonlyArray<CanvasPoint>): string {
  return points
    .map(([px, py], index) => `${index === 0 ? "M" : "L"}${fmt(x + px)} ${fmt(y + py)}`)
    .join(" ");
}

/** Quadratic curves through segment midpoints: smooth ink without per-frame work. */
function smoothPath(x: number, y: number, points: ReadonlyArray<CanvasPoint>): string {
  if (points.length < 3) return polylinePath(x, y, points);
  const [first, ...rest] = points;
  let path = `M${fmt(x + first![0])} ${fmt(y + first![1])}`;
  for (let index = 0; index < rest.length - 1; index += 1) {
    const [cx, cy] = rest[index]!;
    const [nx, ny] = rest[index + 1]!;
    path += ` Q${fmt(x + cx)} ${fmt(y + cy)} ${fmt(x + (cx + nx) / 2)} ${fmt(y + (cy + ny) / 2)}`;
  }
  const last = rest[rest.length - 1]!;
  return `${path} L${fmt(x + last[0])} ${fmt(y + last[1])}`;
}

function arrowHead(tip: CanvasPoint, from: CanvasPoint, x: number, y: number, width: number) {
  const angle = Math.atan2(tip[1] - from[1], tip[0] - from[0]);
  const length = Math.max(10, width * 4.5);
  const spread = Math.PI / 7;
  const corner = (side: number): string =>
    `${fmt(x + tip[0] - length * Math.cos(angle + side * spread))} ${fmt(y + tip[1] - length * Math.sin(angle + side * spread))}`;
  return `M${corner(-1)} L${fmt(x + tip[0])} ${fmt(y + tip[1])} L${corner(1)}`;
}

function label(node: SketchNode & { readonly type: "rect" | "ellipse" }): RenderElement | null {
  if (!node.text) return null;
  const fontSize = node.fontSize ?? CANVAS_DEFAULTS.labelFontSize;
  const lines = node.text.split("\n");
  const top = node.y + node.height / 2 - (lines.length * fontSize * LINE_HEIGHT) / 2;
  return {
    tag: "text",
    attrs: {
      "font-family": FONT_STACKS.sans,
      "font-size": fontSize,
      fill: paint(node.stroke, "currentColor"),
      "text-anchor": "middle",
      "xml:space": "preserve",
    },
    children: lines.map((line, index) => ({
      tag: "tspan",
      attrs: {
        x: fmt(node.x + node.width / 2),
        y: fmt(top + index * fontSize * LINE_HEIGHT + fontSize * 0.925),
      },
      children: [line],
    })),
  };
}

/** A wide invisible stroke, so thin lines are easy to click. */
const hitPath = (d: string, width: number): RenderElement => ({
  tag: "path",
  attrs: { d, fill: "none", stroke: "transparent", "stroke-width": Math.max(12, width + 8) },
});

/** The shape's SVG children, in the same coordinates as the node's x and y. */
export function sketchElements(node: SketchNode): RenderElement[] {
  switch (node.type) {
    case "rect": {
      const radius = node.cornerRadius ?? CANVAS_DEFAULTS.cornerRadius;
      const text = label(node);
      return [
        {
          tag: "rect",
          attrs: {
            x: fmt(node.x),
            y: fmt(node.y),
            width: fmt(node.width),
            height: fmt(node.height),
            ...(radius > 0 ? { rx: fmt(radius), ry: fmt(radius) } : {}),
            fill: paint(node.fill, "none"),
            "pointer-events": "visible",
            ...strokeAttrs(node),
          },
        },
        ...(text ? [text] : []),
      ];
    }
    case "ellipse": {
      const text = label(node);
      return [
        {
          tag: "ellipse",
          attrs: {
            cx: fmt(node.x + node.width / 2),
            cy: fmt(node.y + node.height / 2),
            rx: fmt(node.width / 2),
            ry: fmt(node.height / 2),
            fill: paint(node.fill, "none"),
            "pointer-events": "visible",
            ...strokeAttrs(node),
          },
        },
        ...(text ? [text] : []),
      ];
    }
    case "line": {
      const width = strokeWidthOf(node);
      const heads: string[] = [];
      const points = node.points;
      if (node.endArrow && points.length >= 2) {
        heads.push(arrowHead(points.at(-1)!, points.at(-2)!, node.x, node.y, width));
      }
      if (node.startArrow && points.length >= 2) {
        heads.push(arrowHead(points[0]!, points[1]!, node.x, node.y, width));
      }
      const { "stroke-dasharray": _dash, ...solidStroke } = strokeAttrs(node);
      return [
        hitPath(polylinePath(node.x, node.y, points), width),
        {
          tag: "path",
          attrs: { d: polylinePath(node.x, node.y, points), fill: "none", ...strokeAttrs(node) },
        },
        ...(heads.length > 0
          ? [{ tag: "path", attrs: { d: heads.join(" "), fill: "none", ...solidStroke } }]
          : []),
      ];
    }
    case "draw":
      return [
        hitPath(smoothPath(node.x, node.y, node.points), strokeWidthOf(node)),
        {
          tag: "path",
          attrs: { d: smoothPath(node.x, node.y, node.points), fill: "none", ...strokeAttrs(node) },
        },
      ];
  }
}

/** How far past its box a shape's stroke and arrowheads can paint. */
export const sketchOverhang = (node: SketchNode): number =>
  strokeWidthOf(node) + (node.type === "line" ? Math.max(10, strokeWidthOf(node) * 4.5) : 0);
