import type { CanvasNode, CanvasOp } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyOps } from "./document.ts";

const rect = (id: string, x = 0): CanvasNode => ({
  id,
  type: "rect",
  x,
  y: 0,
  width: 10,
  height: 10,
});

let counter = 0;
const options = (mode: "strict" | "lenient") => ({
  mode,
  newId: () => `gen${counter++}`,
});

describe("applyOps", () => {
  it("applies a batch and its inverse restores the original nodes", () => {
    const before = [rect("a"), rect("b", 20), rect("c", 40)];
    const ops: CanvasOp[] = [
      { op: "add", node: { type: "ellipse", x: 5, y: 5, width: 3, height: 3 }, index: 1 },
      { op: "update", id: "a", set: { x: 99, fill: "#ff0000", text: "hi" } },
      { op: "update", id: "a", set: { x: 100 } },
      { op: "delete", id: "b" },
      { op: "reorder", id: "c", index: 0 },
    ];
    const result = applyOps(before, ops, options("strict"));
    if (!result.ok) throw new Error(result.error);
    expect(result.nodes.map((node) => node.id)).toEqual(["c", "a", "gen0"]);
    expect(result.nodes[1]).toMatchObject({ x: 100, fill: "#ff0000", text: "hi" });
    expect(result.applied[0]).toMatchObject({ op: "add", node: { id: "gen0" }, index: 1 });

    const undone = applyOps(result.nodes, result.inverse, options("strict"));
    if (!undone.ok) throw new Error(undone.error);
    // Absent optional fields come back as their explicit defaults.
    expect(undone.nodes).toEqual([
      { ...rect("a"), fill: null, text: "" },
      rect("b", 20),
      rect("c", 40),
    ]);
  });

  it("strict mode rejects the whole batch at the first bad op", () => {
    const before = [rect("a")];
    const result = applyOps(
      before,
      [
        { op: "update", id: "a", set: { x: 5 } },
        {
          op: "update",
          id: "a",
          set: {
            points: [
              [0, 0],
              [1, 1],
            ],
          },
        },
      ],
      options("strict"),
    );
    expect(result).toEqual({ ok: false, error: 'ops[1] (update): a rect node has no "points"' });
    expect(applyOps(before, [{ op: "delete", id: "missing" }], options("strict"))).toEqual({
      ok: false,
      error: 'ops[0] (delete): no node with id "missing"',
    });
    expect(applyOps(before, [{ op: "add", node: rect("a") }], options("strict")).ok).toBe(false);
  });

  it("lenient mode skips ops that no longer fit, so pending batches reapply cleanly", () => {
    const before = [rect("a")];
    const result = applyOps(
      before,
      [
        { op: "add", node: rect("a") },
        { op: "update", id: "gone", set: { x: 1 } },
        {
          op: "update",
          id: "a",
          set: {
            x: 7,
            points: [
              [0, 0],
              [1, 1],
            ],
          },
        },
      ],
      options("lenient"),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.nodes).toEqual([{ ...rect("a"), x: 7 }]);
    expect(result.applied).toEqual([{ op: "update", id: "a", set: { x: 7 } }]);
  });
});
