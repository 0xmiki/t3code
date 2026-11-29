import type { CanvasNode, CanvasOp } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyOps, findNode, migrateCanvasDocument } from "./document.ts";

let counter = 0;
const options = (mode: "strict" | "lenient") => ({ mode, newId: () => `gen${counter++}` });

const card: CanvasNode = {
  id: "card",
  type: "frame",
  x: 0,
  y: 0,
  width: 320,
  height: 200,
  layout: "column",
  gap: 8,
  children: [
    { id: "title", type: "text", x: 0, y: 0, text: "Title" },
    { id: "body", type: "text", x: 0, y: 0, text: "Body" },
  ],
};
const note: CanvasNode = { id: "note", type: "rect", x: 400, y: 0, width: 100, height: 60 };

describe("applyOps on the node tree", () => {
  it("adds nested trees, moves across frames, and its inverse restores the tree", () => {
    const before = [card, note];
    const ops: CanvasOp[] = [
      {
        op: "add",
        parentId: "card",
        index: 1,
        node: {
          type: "frame",
          x: 0,
          y: 0,
          width: 100,
          height: 40,
          layout: "row",
          children: [{ type: "icon", x: 0, y: 0, icon: "star" }],
        },
      },
      { op: "update", id: "title", set: { fontWeight: 700, color: "#111827" } },
      { op: "move", id: "body", index: 0 },
      { op: "move", id: "note", parentId: "card", x: 10, y: 20 },
      { op: "delete", id: "title" },
    ];
    const result = applyOps(before, ops, options("strict"));
    if (!result.ok) throw new Error(result.error);
    const [root] = result.nodes;
    if (root?.type !== "frame") throw new Error("expected the card");
    expect(root.children.map((child) => child.id)).toEqual(["body", "gen0", "note"]);
    expect(findNode(result.nodes, "gen1")).toMatchObject({ type: "icon", icon: "star" });
    expect(findNode(result.nodes, "note")).toMatchObject({ x: 10, y: 20 });
    expect(result.applied[0]).toMatchObject({ op: "add", parentId: "card", index: 1 });

    const undone = applyOps(result.nodes, result.inverse, options("strict"));
    if (!undone.ok) throw new Error(undone.error);
    // Absent optional fields come back as their explicit defaults.
    expect(undone.nodes).toEqual([
      {
        ...card,
        children: [{ ...card.children[0], fontWeight: 400, color: "ink" }, card.children[1]],
      },
      note,
    ]);
  });

  it("keeps untouched subtrees as the same objects", () => {
    const other: CanvasNode = {
      ...card,
      id: "other",
      children: [{ id: "o1", type: "text", x: 0, y: 0, text: "x" }],
    };
    const result = applyOps(
      [card, other],
      [{ op: "update", id: "title", set: { text: "New" } }],
      options("strict"),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.nodes[1]).toBe(other);
    expect(result.nodes[0]).not.toBe(card);
    expect((result.nodes[0] as typeof card).children[1]).toBe(card.children[1]);
  });

  it("rejects strict batches that break the tree and says which op", () => {
    expect(
      applyOps([card], [{ op: "move", id: "card", parentId: "card" }], options("strict")),
    ).toEqual({
      ok: false,
      error: "ops[0] (move): a frame cannot move into itself or its children",
    });
    expect(
      applyOps(
        [card],
        [{ op: "add", parentId: "title", node: { type: "text", x: 0, y: 0, text: "x" } }],
        options("strict"),
      ),
    ).toEqual({ ok: false, error: 'ops[0] (add): parent "title" is not a frame on this canvas' });
    expect(
      applyOps(
        [card],
        [{ op: "add", node: { type: "icon", x: 0, y: 0, icon: "not-an-icon" } }],
        options("strict"),
      ),
    ).toMatchObject({ ok: false });
    expect(
      applyOps([card], [{ op: "update", id: "title", set: { layout: "row" } }], options("strict")),
    ).toEqual({
      ok: false,
      error: 'ops[0] (update): a text node has no "layout"',
    });
    expect(
      applyOps(
        [note],
        [
          {
            op: "update",
            id: "note",
            set: {
              fill: {
                type: "radial",
                stops: [
                  { color: "#fff", at: 0 },
                  { color: "#000", at: 1 },
                ],
              },
            },
          },
        ],
        options("strict"),
      ),
    ).toMatchObject({ ok: false });
  });

  it("lenient mode skips ops that no longer fit, so pending batches reapply cleanly", () => {
    const result = applyOps(
      [card],
      [
        { op: "add", node: card },
        { op: "update", id: "gone", set: { x: 1 } },
        { op: "update", id: "title", set: { text: "Hi", layout: "row" } },
      ],
      options("lenient"),
    );
    if (!result.ok) throw new Error(result.error);
    expect(result.applied).toEqual([{ op: "update", id: "title", set: { text: "Hi" } }]);
  });
});

describe("migrateCanvasDocument", () => {
  it("upgrades version 1 text nodes to version 2 typography fields", () => {
    expect(
      migrateCanvasDocument({
        schemaVersion: 1,
        nodes: [
          { id: "t", type: "text", x: 0, y: 0, text: "hi", stroke: "#ff0000", align: "center" },
          note,
        ],
      }),
    ).toEqual({
      schemaVersion: 2,
      nodes: [
        {
          id: "t",
          type: "text",
          x: 0,
          y: 0,
          text: "hi",
          fontSize: 20,
          color: "#ff0000",
          textAlign: "center",
        },
        note,
      ],
    });
  });
});
