import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type CanvasEvent, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as CanvasService from "./CanvasService.ts";

const projectId = ProjectId.make("project-1");

type Services = CanvasService.CanvasService | FileSystem.FileSystem | Path.Path | Scope.Scope;

/** Runs `body` against a service over a temp state dir; `fresh` builds a second instance on it. */
const withCanvases = <A, E>(
  body: (input: {
    readonly fresh: <B, E2>(
      use: Effect.Effect<B, E2, CanvasService.CanvasService>,
    ) => Effect.Effect<B, E2 | PlatformError.PlatformError>;
    readonly stateDir: string;
  }) => Effect.Effect<A, E, Services>,
): Effect.Effect<A, E | PlatformError.PlatformError> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-canvas-" });
    const config = ServerConfig.layerTest(process.cwd(), baseDir);
    const layer = CanvasService.layer.pipe(Layer.provide(config));
    const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(config));
    return yield* body({
      fresh: (use) => use.pipe(Effect.provide(layer.pipe(Layer.provide(NodeServices.layer)))),
      stateDir,
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("CanvasService", () => {
  it.effect("persists canvases as versioned JSON files a new server instance reads back", () =>
    withCanvases(({ fresh, stateDir }) =>
      Effect.gen(function* () {
        const canvases = yield* CanvasService.CanvasService;
        const created = yield* canvases.create({ projectId, name: "Plan" });
        const edit = yield* canvases.edit({
          projectId,
          canvasId: created.id,
          batchId: "b1",
          origin: { kind: "user" },
          mode: "strict",
          ops: [
            { op: "add", node: { id: "a", type: "rect", x: 0, y: 0, width: 10, height: 10 } },
            { op: "add", node: { type: "text", x: 0, y: 20, text: "hi" } },
          ],
        });
        assert.strictEqual(edit.revision, 1);

        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const file = JSON.parse(
          yield* fs.readFileString(
            path.join(stateDir, "canvases", projectId, `${created.id}.json`),
          ),
        );
        assert.strictEqual(file.schemaVersion, 2);

        // A version 1 file on disk loads as version 2.
        yield* fs.writeFileString(
          path.join(stateDir, "canvases", projectId, "old.json"),
          JSON.stringify({
            ...file,
            id: "old",
            schemaVersion: 1,
            nodes: [{ id: "t", type: "text", x: 0, y: 0, text: "hi", stroke: "#ff0000" }],
          }),
        );
        assert.deepStrictEqual(
          file.nodes.map((node: { type: string }) => node.type),
          ["rect", "text"],
        );

        const reread = yield* fresh(
          Effect.gen(function* () {
            const other = yield* CanvasService.CanvasService;
            return {
              old: yield* other.read({ projectId, canvasId: "old" as never }),
              list: yield* other.list(projectId),
              doc: yield* other.read({ projectId, canvasId: created.id }),
            };
          }),
        );
        assert.deepStrictEqual(
          reread.list
            .filter((entry) => entry.id === created.id)
            .map((entry) => [entry.name, entry.nodeCount, entry.revision]),
          [["Plan", 2, 1]],
        );
        assert.strictEqual(reread.doc.nodes[0]?.id, "a");
        assert.strictEqual(reread.old.schemaVersion, 2);
        assert.deepStrictEqual(reread.old.nodes[0], {
          id: "t",
          type: "text",
          x: 0,
          y: 0,
          text: "hi",
          fontSize: 20,
          color: "#ff0000",
        });
      }),
    ),
  );

  it.effect(
    "rejects a strict batch whole, skips stale ops leniently, and trashes deleted canvases",
    () =>
      withCanvases(({ stateDir }) =>
        Effect.gen(function* () {
          const canvases = yield* CanvasService.CanvasService;
          const { id: canvasId } = yield* canvases.create({ projectId });
          const strict = yield* canvases
            .edit({
              projectId,
              canvasId,
              batchId: "b1",
              origin: { kind: "agent" },
              mode: "strict",
              ops: [
                { op: "add", node: { id: "a", type: "rect", x: 0, y: 0, width: 1, height: 1 } },
                { op: "delete", id: "missing" },
              ],
            })
            .pipe(Effect.flip);
          assert.strictEqual(strict.reason, "invalid-edit");
          assert.strictEqual((yield* canvases.read({ projectId, canvasId })).nodes.length, 0);

          const lenient = yield* canvases.edit({
            projectId,
            canvasId,
            batchId: "b2",
            origin: { kind: "user" },
            mode: "lenient",
            ops: [{ op: "delete", id: "missing" }],
          });
          // Nothing applied: no new revision.
          assert.strictEqual(lenient.revision, 0);

          yield* canvases.remove({ projectId, canvasId });
          assert.deepStrictEqual(yield* canvases.list(projectId), []);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const trash = yield* fs.readDirectory(
            path.join(stateDir, "canvases", projectId, ".trash"),
          );
          assert.strictEqual(trash.length, 1);
          assert.strictEqual(
            (yield* canvases.read({ projectId, canvasId }).pipe(Effect.flip)).reason,
            "not-found",
          );
        }),
      ),
  );

  it.effect("streams the snapshot then live edits, and reports the canvas as open meanwhile", () =>
    withCanvases(() =>
      Effect.gen(function* () {
        const canvases = yield* CanvasService.CanvasService;
        const { id: canvasId } = yield* canvases.create({ projectId });
        const events = yield* Queue.unbounded<CanvasEvent>();
        yield* canvases.subscribe({ projectId, canvasId }).pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        assert.strictEqual((yield* Queue.take(events)).type, "snapshot");
        assert.strictEqual(yield* canvases.openCanvasId(projectId), canvasId);
        assert.isTrue((yield* canvases.list(projectId))[0]?.open);

        yield* canvases.edit({
          projectId,
          canvasId,
          batchId: "agent-1",
          origin: { kind: "agent" },
          mode: "strict",
          ops: [{ op: "add", node: { type: "ellipse", x: 0, y: 0, width: 5, height: 5 } }],
        });
        const edit = yield* Queue.take(events);
        assert.strictEqual(edit.type, "edit");
        if (edit.type === "edit") {
          assert.strictEqual(edit.batchId, "agent-1");
          assert.strictEqual(edit.revision, 1);
          assert.match(edit.ops[0]?.op === "add" ? edit.ops[0].node.id : "", /^n/);
        }
        yield* canvases.rename({ projectId, canvasId, name: "Renamed" });
        assert.deepStrictEqual(yield* Queue.take(events), { type: "renamed", name: "Renamed" });
      }),
    ),
  );
});
