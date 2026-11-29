/**
 * One renderer for the editor (React turns the tree into elements) and for exports (the server
 * serializes it to an SVG string), so what an agent sees in `canvas_export` is what the user sees.
 */
import type { CanvasColor, CanvasNode, CanvasPoint } from "@t3tools/contracts";

import { CANVAS_DEFAULTS } from "./document.ts";
import {
  type Box,
  CANVAS_FONT_FAMILY,
  estimateText,
  expandBox,
  fontSizeOf,
  LINE_HEIGHT,
  nodeBounds,
  strokeWidthOf,
  type TextMeasurer,
  unionBoxes,
} from "./geometry.ts";

export interface SvgElement {
  readonly tag: "g" | "rect" | "ellipse" | "path" | "text" | "tspan";
  /** SVG attribute names (kebab-case), as they appear in markup. */
  readonly attrs: Readonly<Record<string, string | number>>;
  readonly children?: ReadonlyArray<SvgElement | string>;
}

/** `ink` paints with `currentColor`, so the surrounding theme decides it. */
const paint = (color: CanvasColor | null | undefined, fallback: string): string =>
  color === null
    ? "none"
    : color === undefined
      ? fallback
      : color === "ink"
        ? "currentColor"
        : color;

function strokeAttrs(node: CanvasNode): Record<string, string | number> {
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

const fmt = (value: number) => Math.round(value * 100) / 100;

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
  const left: CanvasPoint = [
    tip[0] - length * Math.cos(angle - spread),
    tip[1] - length * Math.sin(angle - spread),
  ];
  const right: CanvasPoint = [
    tip[0] - length * Math.cos(angle + spread),
    tip[1] - length * Math.sin(angle + spread),
  ];
  return `M${fmt(x + left[0])} ${fmt(y + left[1])} L${fmt(x + tip[0])} ${fmt(y + tip[1])} L${fmt(x + right[0])} ${fmt(y + right[1])}`;
}

function textLines(
  text: string,
  fontSize: number,
  color: string,
  anchor: { readonly x: number; readonly top: number; readonly align: "start" | "middle" | "end" },
): SvgElement {
  const lines = text.split("\n");
  const lineHeight = fontSize * LINE_HEIGHT;
  return {
    tag: "text",
    attrs: {
      "font-family": CANVAS_FONT_FAMILY,
      "font-size": fontSize,
      fill: color,
      "text-anchor": anchor.align,
      // Keeps an exported SVG's text where the editor draws it.
      "xml:space": "preserve",
    },
    children: lines.map((line, index) => ({
      tag: "tspan",
      attrs: {
        x: fmt(anchor.x),
        y: fmt(anchor.top + index * lineHeight + fontSize * 0.925),
      },
      children: [line],
    })),
  };
}

function label(node: CanvasNode & { readonly type: "rect" | "ellipse" }): SvgElement | null {
  if (!node.text) return null;
  const fontSize = fontSizeOf(node);
  const lines = node.text.split("\n").length;
  return textLines(node.text, fontSize, paint(node.stroke, "currentColor"), {
    x: node.x + node.width / 2,
    top: node.y + node.height / 2 - (lines * fontSize * LINE_HEIGHT) / 2,
    align: "middle",
  });
}

export function renderNode(node: CanvasNode, measure: TextMeasurer = estimateText): SvgElement {
  const opacity = node.opacity ?? CANVAS_DEFAULTS.opacity;
  const groupAttrs = { "data-node-id": node.id, ...(opacity < 1 ? { opacity } : {}) };
  switch (node.type) {
    case "rect": {
      const radius = node.cornerRadius ?? CANVAS_DEFAULTS.cornerRadius;
      const text = label(node);
      return {
        tag: "g",
        attrs: groupAttrs,
        children: [
          {
            tag: "rect",
            attrs: {
              x: fmt(node.x),
              y: fmt(node.y),
              width: fmt(node.width),
              height: fmt(node.height),
              ...(radius > 0 ? { rx: fmt(radius), ry: fmt(radius) } : {}),
              fill: paint(node.fill, "none"),
              ...strokeAttrs(node),
            },
          },
          ...(text ? [text] : []),
        ],
      };
    }
    case "ellipse": {
      const text = label(node);
      return {
        tag: "g",
        attrs: groupAttrs,
        children: [
          {
            tag: "ellipse",
            attrs: {
              cx: fmt(node.x + node.width / 2),
              cy: fmt(node.y + node.height / 2),
              rx: fmt(node.width / 2),
              ry: fmt(node.height / 2),
              fill: paint(node.fill, "none"),
              ...strokeAttrs(node),
            },
          },
          ...(text ? [text] : []),
        ],
      };
    }
    case "line": {
      const width = strokeWidthOf(node);
      const heads: string[] = [];
      const points = node.points;
      if (node.endArrow && points.length >= 2) {
        heads.push(
          arrowHead(points[points.length - 1]!, points[points.length - 2]!, node.x, node.y, width),
        );
      }
      if (node.startArrow && points.length >= 2) {
        heads.push(arrowHead(points[0]!, points[1]!, node.x, node.y, width));
      }
      const { "stroke-dasharray": _dash, ...solidStroke } = strokeAttrs(node);
      return {
        tag: "g",
        attrs: groupAttrs,
        children: [
          {
            tag: "path",
            attrs: { d: polylinePath(node.x, node.y, points), fill: "none", ...strokeAttrs(node) },
          },
          ...(heads.length > 0
            ? [
                {
                  tag: "path" as const,
                  attrs: { d: heads.join(" "), fill: "none", ...solidStroke },
                },
              ]
            : []),
        ],
      };
    }
    case "draw":
      return {
        tag: "g",
        attrs: groupAttrs,
        children: [
          {
            tag: "path",
            attrs: {
              d: smoothPath(node.x, node.y, node.points),
              fill: "none",
              ...strokeAttrs(node),
            },
          },
        ],
      };
    case "text": {
      const fontSize = fontSizeOf(node);
      const align = node.align ?? CANVAS_DEFAULTS.align;
      const { width } = measure(node.text || " ", fontSize);
      const x =
        align === "center" ? node.x + width / 2 : align === "right" ? node.x + width : node.x;
      return {
        tag: "g",
        attrs: groupAttrs,
        children: [
          textLines(node.text, fontSize, paint(node.stroke, "currentColor"), {
            x,
            top: node.y,
            align: align === "center" ? "middle" : align === "right" ? "end" : "start",
          }),
        ],
      };
    }
  }
}

const escapeXml = (value: string) =>
  value.replace(/[&<>"']/g, (char) =>
    char === "&"
      ? "&amp;"
      : char === "<"
        ? "&lt;"
        : char === ">"
          ? "&gt;"
          : char === '"'
            ? "&quot;"
            : "&apos;",
  );

export function svgElementToString(element: SvgElement | string): string {
  if (typeof element === "string") return escapeXml(element);
  const attrs = Object.entries(element.attrs)
    .map(([name, value]) => ` ${name}="${escapeXml(String(value))}"`)
    .join("");
  const children = (element.children ?? []).map(svgElementToString).join("");
  return `<${element.tag}${attrs}>${children}</${element.tag}>`;
}

export interface SvgExportOptions {
  readonly ink: string;
  readonly background: string | null;
  readonly padding?: number;
  /** Clip to this area instead of fitting all nodes. */
  readonly area?: Box;
  readonly measure?: TextMeasurer;
}

/** A standalone SVG of the nodes, sized to fit them (or `area`) plus padding. */
export function renderSvgDocument(
  nodes: ReadonlyArray<CanvasNode>,
  options: SvgExportOptions,
): { readonly svg: string; readonly box: Box } {
  const measure = options.measure ?? estimateText;
  const padding = options.padding ?? 24;
  const content = options.area ??
    unionBoxes(nodes.map((node) => expandBox(nodeBounds(node, measure), strokeWidthOf(node)))) ?? {
      x: 0,
      y: 0,
      width: 320,
      height: 200,
    };
  const box = expandBox(
    { ...content, width: Math.max(content.width, 1), height: Math.max(content.height, 1) },
    padding,
  );
  const body = nodes.map((node) => svgElementToString(renderNode(node, measure))).join("");
  const background =
    options.background === null
      ? ""
      : `<rect x="${fmt(box.x)}" y="${fmt(box.y)}" width="${fmt(box.width)}" height="${fmt(box.height)}" fill="${escapeXml(options.background)}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${fmt(box.x)} ${fmt(box.y)} ${fmt(box.width)} ${fmt(box.height)}" width="${fmt(box.width)}" height="${fmt(box.height)}" style="color:${escapeXml(options.ink)}">${background}${body}</svg>`;
  return { svg, box };
}
