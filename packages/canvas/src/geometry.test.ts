import type { CanvasNode } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hitTest,
  nodeAt,
  nodeBounds,
  normalizePath,
  resizeBox,
  resizePatch,
  simplifyPoints,
} from "./geometry.ts";

const line: CanvasNode = {
  id: "l",
  type: "line",
  x: 10,
  y: 10,
  points: [
    [0, 0],
    [100, 0],
  ],
};
const box: CanvasNode = { id: "r", type: "rect", x: 0, y: 0, width: 100, height: 50 };
const oval: CanvasNode = { id: "e", type: "ellipse", x: 0, y: 0, width: 100, height: 50 };

describe("hit testing", () => {
  it("hits lines near the stroke, ellipses inside the curve, and the topmost node", () => {
    expect(hitTest(line, { x: 60, y: 14 }, 3)).toBe(true);
    expect(hitTest(line, { x: 60, y: 20 }, 3)).toBe(false);
    expect(hitTest(oval, { x: 50, y: 25 }, 0)).toBe(true);
    expect(hitTest(oval, { x: 2, y: 2 }, 0)).toBe(false);
    expect(nodeAt([box, oval], { x: 50, y: 25 }, 0)?.id).toBe("e");
  });
});

describe("resizing", () => {
  it("scales a group proportionally from the dragged handle", () => {
    const from = nodeBounds(box);
    const to = resizeBox(from, "se", 100, 0, true);
    expect(to).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    expect(resizePatch(box, from, to)).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    expect(
      resizePatch(
        line,
        { x: 10, y: 10, width: 100, height: 0 },
        { x: 10, y: 10, width: 50, height: 0 },
      ),
    ).toEqual({
      x: 10,
      y: 10,
      points: [
        [0, 0],
        [50, 0],
      ],
    });
  });

  it("never inverts a box past its opposite edge", () => {
    expect(resizeBox({ x: 0, y: 0, width: 10, height: 10 }, "w", 50, 0, false)).toEqual({
      x: 9,
      y: 0,
      width: 1,
      height: 10,
    });
  });
});

describe("paths", () => {
  it("simplifies collinear ink and moves the origin to the top-left", () => {
    expect(
      simplifyPoints(
        [
          [0, 0],
          [1, 0.1],
          [2, 0],
          [3, 5],
        ],
        0.5,
      ),
    ).toEqual([
      [0, 0],
      [2, 0],
      [3, 5],
    ]);
    expect(
      normalizePath(10, 10, [
        [0, 0],
        [-5, 8],
      ]),
    ).toEqual({
      x: 5,
      y: 10,
      points: [
        [5, 0],
        [0, 8],
      ],
    });
  });
});
