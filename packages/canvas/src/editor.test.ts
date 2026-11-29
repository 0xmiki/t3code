import type { CanvasDocument, CanvasId, CanvasNode, CanvasOp, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyOps, createCanvasDocument, findNode, isSketchNode } from "./document.ts";
import { CanvasEditor, type CanvasLayoutProvider } from "./editor.ts";
import { type Box, boxContains, type SketchNode, sketchBounds } from "./geometry.ts";

/**
 * Stands in for the DOM: boxes from x/y/width/height, children of auto layouts stacked along
 * the axis with their gap. Enough to drive selection, moves and reorders.
 */
function fakeLayout(editor: CanvasEditor): CanvasLayoutProvider {
  const boxes = (): Array<{ id: string; box: Box; depth: number }> => {
    const out: Array<{ id: string; box: Box; depth: number }> = [];
    const visit = (
      nodes: ReadonlyArray<CanvasNode>,
      ox: number,
      oy: number,
      depth: number,
      layout: string,
    ) => {
      let cursor = 0;
      for (const node of nodes) {
        const size = isSketchNode(node)
          ? sketchBounds(node as SketchNode)
          : node.type === "text"
            ? { x: node.x, y: node.y, width: node.width ?? 80, height: 20 }
            : node.type === "icon"
              ? { x: node.x, y: node.y, width: 24, height: 24 }
              : {
                  x: node.x,
                  y: node.y,
                  width: (node as { width: number }).width,
                  height: (node as { height: number }).height,
                };
        const flowing = layout !== "none" && !node.absolute && !isSketchNode(node);
        const x = flowing ? ox + (layout === "row" ? cursor : 0) : ox + size.x;
        const y = flowing ? oy + (layout === "column" ? cursor : 0) : oy + size.y;
        if (flowing) cursor += (layout === "row" ? size.width : size.height) + 8;
        out.push({ id: node.id, box: { x, y, width: size.width, height: size.height }, depth });
        if (node.type === "frame") visit(node.children, x, y, depth + 1, node.layout ?? "none");
      }
    };
    visit(editor.getSnapshot().nodes, 0, 0, 0, "none");
    return out;
  };
  return {
    box: (id) => boxes().find((entry) => entry.id === id)?.box ?? null,
    hitChain: (point) =>
      boxes()
        .map((entry, order) => ({ ...entry, order }))
        .filter((entry) => boxContains(entry.box, point))
        .toSorted((a, b) => b.depth - a.depth || b.order - a.order)
        .map((entry) => entry.id),
  };
}

/** A server stand-in: applies batches in order and echoes them as edit events. */
function setup(nodes: ReadonlyArray<CanvasNode> = []) {
  let document: CanvasDocument = {
    ...createCanvasDocument({
      id: "c1" as CanvasId,
      projectId: "p1" as ProjectId,
      name: "Sketch",
      now: "2026-01-01T00:00:00.000Z",
    }),
    nodes,
  };
  const sent: Array<{ batchId: string; ops: ReadonlyArray<CanvasOp> }> = [];
  const editor = new CanvasEditor({
    viewport: { x: 0, y: 0, zoom: 1 },
    transport: {
      edit: (batchId, ops) => {
        sent.push({ batchId, ops });
        return new Promise(() => undefined);
      },
    },
  });
  editor.setLayout(fakeLayout(editor));
  editor.receive({ type: "snapshot", document });
  const server = {
    deliver(origin: "user" | "agent" = "user") {
      const batch = sent.shift();
      if (!batch) throw new Error("nothing sent");
      server.land(batch.batchId, batch.ops, origin);
    },
    land(batchId: string, ops: ReadonlyArray<CanvasOp>, origin: "user" | "agent") {
      const result = applyOps(document.nodes, ops, { mode: "lenient", newId: () => "srv" });
      if (!result.ok) throw new Error(result.error);
      document = { ...document, nodes: result.nodes, revision: document.revision + 1 };
      editor.receive({
        type: "edit",
        revision: document.revision,
        batchId,
        origin: { kind: origin },
        ops: result.applied,
        updatedAt: document.updatedAt,
      });
    },
    get nodes() {
      return document.nodes;
    },
  };
  return { editor, server, sent };
}

const pointer = (
  x: number,
  y: number,
  extra: { shiftKey?: boolean; metaOrCtrl?: boolean } = {},
) => ({
  x,
  y,
  button: 0,
  shiftKey: extra.shiftKey ?? false,
  altKey: false,
  metaOrCtrl: extra.metaOrCtrl ?? false,
});

const drag = (editor: CanvasEditor, from: [number, number], to: [number, number]) => {
  editor.pointerDown(pointer(...from));
  editor.pointerMove(pointer((from[0] + to[0]) / 2, (from[1] + to[1]) / 2));
  editor.pointerMove(pointer(...to));
  editor.pointerUp(pointer(...to));
};

const screen: CanvasNode = {
  id: "screen",
  type: "frame",
  x: 0,
  y: 0,
  width: 400,
  height: 400,
  children: [
    {
      id: "list",
      type: "frame",
      x: 20,
      y: 20,
      width: 200,
      height: 200,
      layout: "column",
      children: [
        { id: "a", type: "text", x: 0, y: 0, text: "A" },
        { id: "b", type: "text", x: 0, y: 0, text: "B" },
        { id: "c", type: "text", x: 0, y: 0, text: "C" },
      ],
    },
    { id: "badge", type: "frame", x: 300, y: 300, width: 40, height: 40, children: [] },
  ],
};

describe("CanvasEditor", () => {
  it("shows resize cursors over handles and edges, and resizes from an edge", () => {
    const { editor, server } = setup([
      { id: "card", type: "frame", x: 0, y: 0, width: 100, height: 50, children: [] },
    ]);
    editor.select(["card"]);
    const handleAt = (x: number, y: number) => {
      editor.pointerHover(pointer(x, y));
      return editor.getSnapshot().resizeHandle;
    };
    expect(handleAt(100, 50)).toBe("se");
    expect(handleAt(100, 0)).toBe("ne");
    expect(handleAt(102, 25)).toBe("e");
    expect(handleAt(50, 49)).toBe("s");
    expect(handleAt(50, 25)).toBeNull();

    editor.pointerDown(pointer(101, 25));
    editor.pointerMove(pointer(141, 25));
    expect(editor.getSnapshot().resizeHandle).toBe("e");
    editor.pointerUp(pointer(141, 25));
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ width: 140, height: 50, widthMode: "fixed" });
  });

  it("pans sideways on Shift+wheel", () => {
    const { editor } = setup();
    editor.wheel({ x: 0, y: 0, deltaX: 0, deltaY: 50, zoom: false, horizontal: true });
    expect(editor.getSnapshot().viewport).toMatchObject({ x: 50, y: 0 });
    // Platforms that already turned Shift+wheel sideways are left alone.
    editor.wheel({ x: 0, y: 0, deltaX: 30, deltaY: 0, zoom: false, horizontal: true });
    expect(editor.getSnapshot().viewport).toMatchObject({ x: 80, y: 0 });
    editor.wheel({ x: 0, y: 0, deltaX: 0, deltaY: 20, zoom: false });
    expect(editor.getSnapshot().viewport).toMatchObject({ x: 80, y: 20 });
  });

  it("draws a shape, moves it, and undoes the move as one step", () => {
    const { editor, server } = setup();
    editor.setTool("rect");
    drag(editor, [10, 10], [60, 40]);
    server.deliver();
    const [created] = server.nodes;
    expect(created).toMatchObject({ type: "rect", x: 10, y: 10, width: 50, height: 30 });

    drag(editor, [30, 20], [50, 40]);
    expect(editor.getSnapshot().nodes[0]).toMatchObject({ x: 30, y: 30 });
    server.deliver();
    editor.undo();
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ x: 10, y: 10 });
    editor.redo();
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ x: 30, y: 30 });
  });

  it("picks an artboard's children first, then goes deeper on double-click or meta-click", () => {
    const { editor } = setup([screen]);
    editor.pointerDown(pointer(25, 25));
    editor.pointerUp(pointer(25, 25));
    expect(editor.getSnapshot().selection).toEqual(new Set(["list"]));
    editor.doubleClick(pointer(25, 25));
    expect(editor.getSnapshot().selection).toEqual(new Set(["a"]));
    expect(editor.getSnapshot().editing).toMatchObject({ id: "a", kind: "text" });
    editor.finishEditing({ cancel: true });
    // Siblings of the selection are clickable directly.
    editor.pointerDown(pointer(25, 80));
    editor.pointerUp(pointer(25, 80));
    expect(editor.getSnapshot().selection).toEqual(new Set(["c"]));
    editor.select([]);
    editor.pointerDown(pointer(25, 55, { metaOrCtrl: true }));
    editor.pointerUp(pointer(25, 55, { metaOrCtrl: true }));
    expect(editor.getSnapshot().selection).toEqual(new Set(["b"]));
    // A click on the artboard's empty area selects the artboard.
    editor.pointerDown(pointer(390, 10));
    editor.pointerUp(pointer(390, 10));
    expect(editor.getSnapshot().selection).toEqual(new Set(["screen"]));
  });

  it("reorders inside an auto layout and drops into another frame", () => {
    const { editor, server } = setup([screen]);
    editor.select(["a"]);
    drag(editor, [60, 30], [60, 95]);
    server.deliver();
    const list = findNode(server.nodes, "list");
    expect(list?.type === "frame" && list.children.map((child) => child.id)).toEqual([
      "b",
      "c",
      "a",
    ]);

    editor.select(["badge"]);
    drag(editor, [320, 320], [60, 120]);
    server.deliver();
    expect(findNode(server.nodes, "list")).toMatchObject({
      children: expect.arrayContaining([expect.objectContaining({ id: "badge" })]),
    });
  });

  it("wraps the selection in an auto-layout frame and keeps pending edits over newer state", () => {
    const { editor, server } = setup([
      { id: "x", type: "text", x: 0, y: 0, text: "x" },
      { id: "y", type: "text", x: 100, y: 0, text: "y" },
    ]);
    editor.select(["x", "y"]);
    editor.keyDown({ key: "A", shiftKey: true, altKey: false, metaOrCtrl: false });
    // Another edit lands first: the wrap still shows on top of it.
    server.land("other", [{ op: "update", id: "x", set: { color: "#ff0000" } }], "user");
    const [frame] = editor.getSnapshot().nodes;
    expect(frame).toMatchObject({ type: "frame", layout: "row", widthMode: "hug" });
    expect(frame?.type === "frame" && frame.children.map((child) => child.id)).toEqual(["x", "y"]);
    server.deliver();
    expect(findNode(server.nodes, "x")).toMatchObject({ color: "#ff0000" });

    // The user can undo an agent's batch as one step.
    server.land("agent-1", [{ op: "delete", id: "y" }], "agent");
    editor.undo();
    server.deliver();
    expect(findNode(server.nodes, "y")).not.toBeNull();
  });
});
