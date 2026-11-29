import type { CanvasNode, CanvasNodePatch, CanvasPoint } from "@t3tools/contracts";

import { CANVAS_DEFAULTS } from "./document.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export type TextMeasurer = (
  text: string,
  fontSize: number,
) => { readonly width: number; readonly height: number };

export const CANVAS_FONT_FAMILY =
  'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
export const LINE_HEIGHT = 1.25;

/** Average glyph advance for the sans stack; close enough for bounds where nothing measures. */
export const estimateText: TextMeasurer = (text, fontSize) => {
  const lines = text.split("\n");
  const longest = Math.max(1, ...lines.map((line) => line.length));
  return { width: longest * fontSize * 0.56, height: lines.length * fontSize * LINE_HEIGHT };
};

export const fontSizeOf = (node: CanvasNode): number =>
  node.type === "text"
    ? (node.fontSize ?? CANVAS_DEFAULTS.fontSize)
    : node.type === "rect" || node.type === "ellipse"
      ? (node.fontSize ?? CANVAS_DEFAULTS.labelFontSize)
      : CANVAS_DEFAULTS.fontSize;

export const strokeWidthOf = (node: CanvasNode): number =>
  node.strokeWidth ?? CANVAS_DEFAULTS.strokeWidth;

function pointsBox(x: number, y: number, points: ReadonlyArray<CanvasPoint>): Box {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [px, py] of points) {
    minX = Math.min(minX, px);
    minY = Math.min(minY, py);
    maxX = Math.max(maxX, px);
    maxY = Math.max(maxY, py);
  }
  return { x: x + minX, y: y + minY, width: maxX - minX, height: maxY - minY };
}

/** The node's geometric box, without stroke. */
export function nodeBounds(node: CanvasNode, measure: TextMeasurer = estimateText): Box {
  switch (node.type) {
    case "rect":
    case "ellipse":
      return { x: node.x, y: node.y, width: node.width, height: node.height };
    case "line":
    case "draw":
      return pointsBox(node.x, node.y, node.points);
    case "text": {
      const size = measure(node.text || " ", fontSizeOf(node));
      return { x: node.x, y: node.y, width: size.width, height: size.height };
    }
  }
}

export function unionBoxes(boxes: Iterable<Box>): Box | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    minX = Math.min(minX, box.x);
    minY = Math.min(minY, box.y);
    maxX = Math.max(maxX, box.x + box.width);
    maxY = Math.max(maxY, box.y + box.height);
  }
  return minX === Infinity ? null : { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

export const expandBox = (box: Box, by: number): Box => ({
  x: box.x - by,
  y: box.y - by,
  width: box.width + by * 2,
  height: box.height + by * 2,
});

export const boxesIntersect = (a: Box, b: Box): boolean =>
  a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y;

export const boxContains = (box: Box, point: Point): boolean =>
  point.x >= box.x &&
  point.x <= box.x + box.width &&
  point.y >= box.y &&
  point.y <= box.y + box.height;

/** A box from two corners in any order. */
export const boxFromPoints = (a: Point, b: Point): Box => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

function distanceToSegment(point: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const t =
    lengthSquared === 0
      ? 0
      : Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (a.x + t * dx), point.y - (a.y + t * dy));
}

function distanceToPolyline(
  point: Point,
  x: number,
  y: number,
  points: ReadonlyArray<CanvasPoint>,
) {
  let best = Infinity;
  for (let index = 1; index < points.length; index += 1) {
    const [ax, ay] = points[index - 1]!;
    const [bx, by] = points[index]!;
    best = Math.min(
      best,
      distanceToSegment(point, { x: x + ax, y: y + ay }, { x: x + bx, y: y + by }),
    );
  }
  return best;
}

/** Whether `point` hits the node; `tolerance` is in canvas units. */
export function hitTest(
  node: CanvasNode,
  point: Point,
  tolerance: number,
  measure: TextMeasurer = estimateText,
): boolean {
  const reach = tolerance + strokeWidthOf(node) / 2;
  switch (node.type) {
    case "rect":
    case "text":
      return boxContains(expandBox(nodeBounds(node, measure), reach), point);
    case "ellipse": {
      const rx = node.width / 2 + reach;
      const ry = node.height / 2 + reach;
      if (rx <= 0 || ry <= 0) return false;
      const nx = (point.x - (node.x + node.width / 2)) / rx;
      const ny = (point.y - (node.y + node.height / 2)) / ry;
      return nx * nx + ny * ny <= 1;
    }
    case "line":
    case "draw":
      return distanceToPolyline(point, node.x, node.y, node.points) <= reach;
  }
}

/** Topmost node under the point, if any. */
export function nodeAt(
  nodes: ReadonlyArray<CanvasNode>,
  point: Point,
  tolerance: number,
  measure: TextMeasurer = estimateText,
): CanvasNode | null {
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const node = nodes[index]!;
    if (hitTest(node, point, tolerance, measure)) return node;
  }
  return null;
}

export function nodesInBox(
  nodes: ReadonlyArray<CanvasNode>,
  box: Box,
  measure: TextMeasurer = estimateText,
): CanvasNode[] {
  return nodes.filter((node) => boxesIntersect(box, nodeBounds(node, measure)));
}

const round = (value: number) => Math.round(value * 100) / 100;

export const translatePatch = (node: CanvasNode, dx: number, dy: number): CanvasNodePatch => ({
  x: round(node.x + dx),
  y: round(node.y + dy),
});

/**
 * The patch that maps a node from box `from` to box `to`, scaling positions, sizes and points.
 * Text scales its font instead of a box, by the axis that changed most.
 */
export function resizePatch(
  node: CanvasNode,
  from: Box,
  to: Box,
  measure: TextMeasurer = estimateText,
): CanvasNodePatch {
  const sx = from.width === 0 ? 1 : to.width / from.width;
  const sy = from.height === 0 ? 1 : to.height / from.height;
  const mapX = (x: number) => round(to.x + (x - from.x) * sx);
  const mapY = (y: number) => round(to.y + (y - from.y) * sy);
  switch (node.type) {
    case "rect":
    case "ellipse":
      return {
        x: mapX(node.x),
        y: mapY(node.y),
        width: round(Math.max(1, node.width * sx)),
        height: round(Math.max(1, node.height * sy)),
      };
    case "line":
    case "draw": {
      const bounds = nodeBounds(node, measure);
      const originX = mapX(bounds.x);
      const originY = mapY(bounds.y);
      return {
        x: originX,
        y: originY,
        points: node.points.map(([px, py]): CanvasPoint => [
          round((node.x + px - bounds.x) * sx),
          round((node.y + py - bounds.y) * sy),
        ]),
      };
    }
    case "text": {
      const scale = Math.abs(sx - 1) > Math.abs(sy - 1) ? sx : sy;
      return {
        x: mapX(node.x),
        y: mapY(node.y),
        fontSize: round(Math.min(1_000, Math.max(4, fontSizeOf(node) * scale))),
      };
    }
  }
}

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

/** The box after dragging `handle` of `box` by (dx, dy); `keepAspect` locks the ratio. */
export function resizeBox(
  box: Box,
  handle: ResizeHandle,
  dx: number,
  dy: number,
  keepAspect: boolean,
): Box {
  let left = box.x;
  let top = box.y;
  let right = box.x + box.width;
  let bottom = box.y + box.height;
  if (handle.includes("w")) left = Math.min(left + dx, right - 1);
  if (handle.includes("e")) right = Math.max(right + dx, left + 1);
  if (handle.includes("n")) top = Math.min(top + dy, bottom - 1);
  if (handle.includes("s")) bottom = Math.max(bottom + dy, top + 1);
  if (keepAspect && box.width > 0 && box.height > 0) {
    const ratio = box.width / box.height;
    const width = right - left;
    const height = bottom - top;
    const corner = handle.length === 2;
    if (corner ? width / height > ratio : handle === "e" || handle === "w") {
      const nextHeight = width / ratio;
      if (handle.includes("n")) top = bottom - nextHeight;
      else bottom = top + nextHeight;
    } else {
      const nextWidth = height * ratio;
      if (handle.includes("w")) left = right - nextWidth;
      else right = left + nextWidth;
    }
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** Ramer–Douglas–Peucker: drops points within `tolerance` of the simplified path. */
export function simplifyPoints(
  points: ReadonlyArray<CanvasPoint>,
  tolerance: number,
): CanvasPoint[] {
  if (points.length <= 2) return [...points];
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    const [ax, ay] = points[start]!;
    const [bx, by] = points[end]!;
    let farthest = -1;
    let farthestDistance = tolerance;
    for (let index = start + 1; index < end; index += 1) {
      const [px, py] = points[index]!;
      const distance = distanceToSegment({ x: px, y: py }, { x: ax, y: ay }, { x: bx, y: by });
      if (distance > farthestDistance) {
        farthest = index;
        farthestDistance = distance;
      }
    }
    if (farthest !== -1) {
      keep[farthest] = 1;
      stack.push([start, farthest], [farthest, end]);
    }
  }
  return points.filter((_, index) => keep[index] === 1);
}

/** Moves a path's origin to its top-left corner, so `x`/`y` read as its position. */
export function normalizePath(
  x: number,
  y: number,
  points: ReadonlyArray<CanvasPoint>,
): { x: number; y: number; points: CanvasPoint[] } {
  const box = pointsBox(x, y, points);
  return {
    x: round(box.x),
    y: round(box.y),
    points: points.map(([px, py]): CanvasPoint => [round(x + px - box.x), round(y + py - box.y)]),
  };
}
