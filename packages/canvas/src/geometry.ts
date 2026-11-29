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

export type SketchNode = Extract<
  CanvasNode,
  { readonly type: "rect" | "ellipse" | "line" | "draw" }
>;

export const round = (value: number) => Math.round(value * 100) / 100;

export const strokeWidthOf = (node: SketchNode): number =>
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

/** A sketch shape's geometric box in its parent's coordinates, without stroke. */
export function sketchBounds(node: SketchNode): Box {
  return node.type === "line" || node.type === "draw"
    ? pointsBox(node.x, node.y, node.points)
    : { x: node.x, y: node.y, width: node.width, height: node.height };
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

/**
 * The patch that maps a node whose box is `from` onto `to`, both in the node's parent
 * coordinates. Paths scale their points; text and icons keep their size and only move.
 */
export function resizePatch(node: CanvasNode, from: Box, to: Box): CanvasNodePatch {
  const sx = from.width === 0 ? 1 : to.width / from.width;
  const sy = from.height === 0 ? 1 : to.height / from.height;
  const mapX = (x: number) => round(to.x + (x - from.x) * sx);
  const mapY = (y: number) => round(to.y + (y - from.y) * sy);
  switch (node.type) {
    case "line":
    case "draw": {
      const bounds = sketchBounds(node);
      return {
        x: mapX(bounds.x),
        y: mapY(bounds.y),
        points: node.points.map(([px, py]): CanvasPoint => [
          round((node.x + px - bounds.x) * sx),
          round((node.y + py - bounds.y) * sy),
        ]),
      };
    }
    case "text":
      return node.widthMode === "fixed" && node.width !== undefined
        ? { x: mapX(node.x), y: mapY(node.y), width: round(Math.max(1, node.width * sx)) }
        : { x: mapX(node.x), y: mapY(node.y) };
    case "icon":
      return { x: mapX(node.x), y: mapY(node.y) };
    default:
      return {
        x: mapX(node.x),
        y: mapY(node.y),
        width: round(Math.max(1, node.width * sx)),
        height: round(Math.max(1, node.height * sy)),
      };
  }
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
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSquared = dx * dx + dy * dy;
      const t =
        lengthSquared === 0
          ? 0
          : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared));
      const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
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
