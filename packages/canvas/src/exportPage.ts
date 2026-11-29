/**
 * A standalone page that draws canvas nodes for headless Chrome, plus the expression that
 * measures what the browser laid out. Exports and agent inspection share one page so the
 * boxes an agent reads are the pixels it sees.
 */
import type { CanvasNode } from "@t3tools/contracts";

import { isSketchNode, walkNodes } from "./document.ts";
import { sketchBounds, type Box, unionBoxes } from "./geometry.ts";
import { renderCanvas, renderToHtml } from "./html.ts";

export interface ExportTheme {
  readonly ink: string;
  readonly background: string;
}

export const EXPORT_THEMES = {
  light: { ink: "#1e1e1e", background: "#ffffff" },
  dark: { ink: "#e8e8e8", background: "#1b1b1f" },
} as const satisfies Record<string, ExportTheme>;

const PADDING = 24;
export const EXPORT_MIN_WIDTH = 240;
export const EXPORT_MAX_WIDTH = 1600;

/** A rough box for choosing the page width; the page then measures the real one. */
function estimatedBox(nodes: ReadonlyArray<CanvasNode>): Box | null {
  return unionBoxes(
    nodes.map((node): Box => {
      if (isSketchNode(node)) return sketchBounds(node as Parameters<typeof sketchBounds>[0]);
      if (node.type === "text") {
        const lines = node.text.split("\n");
        const size = node.fontSize ?? 16;
        return {
          x: node.x,
          y: node.y,
          width: node.width ?? Math.max(...lines.map((line) => line.length)) * size * 0.56,
          height: lines.length * size * 1.4,
        };
      }
      if (node.type === "icon") {
        return { x: node.x, y: node.y, width: node.size ?? 24, height: node.size ?? 24 };
      }
      const sized = node as Extract<CanvasNode, { readonly type: "frame" | "image" }>;
      return { x: node.x, y: node.y, width: sized.width, height: sized.height };
    }),
  );
}

/**
 * The page for `nodes` (top-level, in canvas coordinates) and the width to open it at. Its
 * script fits everything into that width at no more than `scale`, so nothing is cut off.
 */
export function exportPage(
  nodes: ReadonlyArray<CanvasNode>,
  options: { readonly theme: ExportTheme; readonly scale?: number | undefined },
): { readonly html: string; readonly width: number } {
  const scale = Math.min(4, Math.max(0.1, options.scale ?? 1));
  const box = estimatedBox(nodes) ?? { x: 0, y: 0, width: 320, height: 200 };
  const width = Math.round(
    Math.min(EXPORT_MAX_WIDTH, Math.max(EXPORT_MIN_WIDTH, box.width * scale + PADDING * 2)),
  );
  const body = renderCanvas(nodes).map(renderToHtml).join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:${options.theme.background};color:${options.theme.ink}}
#canvas-root{position:relative;overflow:hidden}
#canvas-world{position:absolute;left:0;top:0;transform-origin:0 0}
</style></head><body><div id="canvas-root"><div id="canvas-world">${body}</div></div><script>
(() => {
  const root = document.getElementById("canvas-root");
  const world = document.getElementById("canvas-world");
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const element of world.children) {
    const rect = element.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    minX = Math.min(minX, rect.left); minY = Math.min(minY, rect.top);
    maxX = Math.max(maxX, rect.right); maxY = Math.max(maxY, rect.bottom);
  }
  if (minX === Infinity) { minX = 0; minY = 0; maxX = 320; maxY = 200; }
  const pad = ${PADDING};
  const scale = Math.min(${scale}, (window.innerWidth - pad * 2) / Math.max(1, maxX - minX));
  const tx = pad - minX * scale, ty = pad - minY * scale;
  world.style.transform = "translate(" + tx + "px," + ty + "px) scale(" + scale + ")";
  root.style.width = "100%";
  root.style.height = Math.ceil((maxY - minY) * scale + pad * 2) + "px";
  window.__canvasExport = { scale, tx, ty, area: { x: minX, y: minY, width: maxX - minX, height: maxY - minY } };
})();
</script></body></html>`;
  return { html, width };
}

export interface InspectedNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface InspectIssue {
  readonly id: string;
  readonly kind:
    | "overflow"
    | "clipped"
    | "text-overflow"
    | "truncated"
    | "low-contrast"
    | "overlap";
  readonly message: string;
}

export interface InspectResult {
  readonly scale: number;
  readonly area: Box;
  readonly nodes: ReadonlyArray<InspectedNode>;
  readonly issues: ReadonlyArray<InspectIssue>;
}

/** Evaluated in the export page after load; returns an `InspectResult`. */
export const INSPECT_EXPRESSION = `(() => {
  const state = window.__canvasExport;
  const world = document.getElementById("canvas-world");
  const toCanvas = (rect) => ({
    x: Math.round(((rect.left - state.tx) / state.scale) * 10) / 10,
    y: Math.round(((rect.top - state.ty) / state.scale) * 10) / 10,
    width: Math.round((rect.width / state.scale) * 10) / 10,
    height: Math.round((rect.height / state.scale) * 10) / 10,
  });
  const parse = (value) => {
    const match = /rgba?\\(([^)]+)\\)/.exec(value);
    if (!match) return null;
    const [r, g, b, a = 1] = match[1].split(/[ ,/]+/).filter(Boolean).map(Number);
    return { r, g, b, a };
  };
  const luminance = ({ r, g, b }) => {
    const channel = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
  };
  const backgroundOf = (element) => {
    for (let current = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      // A gradient compares against its first color; an image cannot be judged.
      if (style.backgroundImage !== "none") return parse(style.backgroundImage);
      const color = parse(style.backgroundColor);
      if (color && color.a > 0.5) return color;
    }
    return parse(getComputedStyle(document.body).backgroundColor);
  };
  const nodes = [];
  const issues = [];
  const report = (id, kind, message) => { if (issues.length < 100) issues.push({ id, kind, message }); };
  const elements = [...world.querySelectorAll("[data-node-id]")];
  const boxes = new Map();
  for (const element of elements) {
    const rect = element.getBoundingClientRect();
    if (getComputedStyle(element).display === "none") continue;
    boxes.set(element, rect);
    if (nodes.length < 2000) nodes.push({ id: element.dataset.nodeId, ...toCanvas(rect) });
  }
  for (const [element, rect] of boxes) {
    const id = element.dataset.nodeId;
    const parent = element.parentElement && element.parentElement.closest("[data-node-id]");
    const parentRect = parent && boxes.get(parent);
    if (parentRect && element.dataset.nodeType !== "line" && element.dataset.nodeType !== "draw") {
      const style = getComputedStyle(parent);
      const left = parentRect.left + parseFloat(style.borderLeftWidth);
      const top = parentRect.top + parseFloat(style.borderTopWidth);
      const right = parentRect.right - parseFloat(style.borderRightWidth);
      const bottom = parentRect.bottom - parseFloat(style.borderBottomWidth);
      const spill = Math.max(left - rect.left, top - rect.top, rect.right - right, rect.bottom - bottom);
      if (spill > 1) {
        const clips = style.overflow === "hidden";
        report(id, clips ? "clipped" : "overflow",
          (clips ? "Cut off by its parent frame by " : "Spills outside its parent frame by ") + Math.round(spill / state.scale) + "px.");
      }
    }
    if (element.dataset.nodeType === "text") {
      if (element.scrollHeight > element.clientHeight + 1) report(id, "truncated", "Text is cut off by maxLines or its height.");
      else if (element.scrollWidth > element.clientWidth + 1) report(id, "text-overflow", "Text is wider than its box.");
      const fg = parse(getComputedStyle(element).color);
      const bg = backgroundOf(element.parentElement);
      if (fg && bg) {
        const [light, dark] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
        const ratio = (light + 0.05) / (dark + 0.05);
        const size = parseFloat(getComputedStyle(element).fontSize);
        const weight = Number(getComputedStyle(element).fontWeight);
        const needed = size >= 24 || (size >= 18.66 && weight >= 700) ? 3 : 4.5;
        if (ratio < needed) report(id, "low-contrast", "Contrast " + ratio.toFixed(2) + ":1 is below " + needed + ":1.");
      }
    }
  }
  const flowing = (element) => getComputedStyle(element).position !== "absolute";
  const containers = [world, ...world.querySelectorAll('[data-node-type="frame"]')];
  for (const container of containers) {
    if (getComputedStyle(container).display === "flex") continue;
    const children = [...container.children].filter((child) => boxes.has(child) && !flowing(child) &&
      !["line", "draw", "rect", "ellipse"].includes(child.dataset.nodeType));
    for (let i = 0; i < children.length; i += 1) {
      for (let j = i + 1; j < children.length; j += 1) {
        const a = boxes.get(children[i]), b = boxes.get(children[j]);
        const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
        const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
        const contains = (o, p) => o.left <= p.left && o.top <= p.top && o.right >= p.right && o.bottom >= p.bottom;
        if (w > 1 && h > 1 && !contains(a, b) && !contains(b, a)) {
          report(children[j].dataset.nodeId, "overlap", "Partly overlaps " + children[i].dataset.nodeId + ".");
        }
      }
    }
  }
  // The area was measured before the transform, so it is already in canvas units.
  const area = Object.fromEntries(Object.entries(state.area).map(([key, value]) => [key, Math.round(value)]));
  return { scale: state.scale, area, nodes, issues };
})()`;

/** Nodes to export: the whole canvas, or one node drawn alone at the origin. */
export function exportNodes(
  nodes: ReadonlyArray<CanvasNode>,
  nodeId: string | undefined,
): ReadonlyArray<CanvasNode> | null {
  if (nodeId === undefined) return nodes;
  for (const { node } of walkNodes(nodes)) {
    if (node.id === nodeId) return [{ ...node, x: 0, y: 0, absolute: false } as CanvasNode];
  }
  return null;
}
