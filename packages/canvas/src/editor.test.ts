import type { CanvasDocument, CanvasId, CanvasOp, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { applyOps, createCanvasDocument } from "./document.ts";
import { CanvasEditor } from "./editor.ts";

/** A server stand-in: applies batches in order and echoes them as edit events. */
function setup() {
  let document: CanvasDocument = createCanvasDocument({
    id: "c1" as CanvasId,
    projectId: "p1" as ProjectId,
    name: "Sketch",
    now: "2026-01-01T00:00:00.000Z",
  });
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
  editor.receive({ type: "snapshot", document });
  const server = {
    /** Applies the next sent batch and echoes it back. */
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

const pointer = (x: number, y: number, shiftKey = false) => ({
  x,
  y,
  button: 0,
  shiftKey,
  altKey: false,
  metaOrCtrl: false,
});

describe("CanvasEditor", () => {
  it("draws a rect, moves it, and undoes the move as one step", () => {
    const { editor, server } = setup();
    editor.setTool("rect");
    editor.pointerDown(pointer(10, 10));
    editor.pointerMove(pointer(60, 40));
    editor.pointerUp(pointer(60, 40));
    server.deliver();
    const [created] = server.nodes;
    expect(created).toMatchObject({ type: "rect", x: 10, y: 10, width: 50, height: 30 });
    expect(editor.getSnapshot().selection).toEqual(new Set([created!.id]));

    editor.pointerDown(pointer(30, 20));
    editor.pointerMove(pointer(40, 30));
    editor.pointerMove(pointer(50, 40));
    // The move shows locally before the server hears of it.
    expect(editor.getSnapshot().nodes[0]).toMatchObject({ x: 30, y: 30 });
    editor.pointerUp(pointer(50, 40));
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ x: 30, y: 30 });

    editor.undo();
    expect(editor.getSnapshot().nodes[0]).toMatchObject({ x: 10, y: 10 });
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ x: 10, y: 10 });
    editor.redo();
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ x: 30, y: 30 });
  });

  it("keeps pending edits over newer server state and lets the user undo an agent's batch", () => {
    const { editor, server, sent } = setup();
    server.land(
      "agent-1",
      [{ op: "add", node: { id: "a", type: "rect", x: 0, y: 0, width: 10, height: 10 } }],
      "agent",
    );
    editor.select(["a"]);
    editor.nudge(5, 0);
    // Another edit lands before ours is confirmed: ours still shows on top of it.
    server.land("other", [{ op: "update", id: "a", set: { fill: "#ff0000" } }], "user");
    expect(editor.getSnapshot().nodes[0]).toMatchObject({ x: 5, fill: "#ff0000" });
    server.deliver();
    expect(sent).toHaveLength(0);

    editor.undo(); // the nudge
    server.deliver();
    editor.undo(); // the agent's add
    server.deliver();
    expect(server.nodes).toEqual([]);
    expect(editor.getSnapshot().nodes).toEqual([]);
  });

  it("marquee selects what it touches and text editing commits on finish", () => {
    const { editor, server } = setup();
    server.land(
      "seed",
      [
        { op: "add", node: { id: "a", type: "rect", x: 0, y: 0, width: 10, height: 10 } },
        { op: "add", node: { id: "b", type: "rect", x: 100, y: 100, width: 10, height: 10 } },
      ],
      "user",
    );
    editor.pointerDown(pointer(-20, -20));
    editor.pointerMove(pointer(20, 20));
    editor.pointerUp(pointer(20, 20));
    expect(editor.getSnapshot().selection).toEqual(new Set(["a"]));

    editor.doubleClick(pointer(5, 5));
    expect(editor.getSnapshot().editing).toMatchObject({ id: "a", kind: "label" });
    editor.updateEditingText("Label");
    editor.finishEditing();
    server.deliver();
    expect(server.nodes[0]).toMatchObject({ id: "a", text: "Label" });
  });
});
