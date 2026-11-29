import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as CanvasService from "../../../canvas/CanvasService.ts";
import * as ServerConfig from "../../../config.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as CanvasHandlers from "./handlers.ts";
import { CanvasExportToolkit, CanvasStandardToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:canvas");
const threadId = ThreadId.make("thread:canvas");

it.effect("lets an agent build, read, inspect, and export a screen on its project's canvas", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-canvas-mcp-" });
    const rendered: string[] = [];
    const layerDependencies = Layer.mergeAll(
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "provider:canvas",
        thread: {
          threadId,
          providerSessionId: "provider:canvas",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      }),
      Layer.mock(ThreadManagement.ThreadManagementService)({
        getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
      }),
      Layer.mock(HtmlRender.HtmlRender)({
        preview: (input) =>
          Effect.sync(() => {
            rendered.push("html" in input ? input.html : "");
            return {
              png: "iVBORw0KGgo=",
              width: 240,
              contentHeight: 120,
              capturedHeight: 120,
              consoleMessages: [],
              evaluated: {
                scale: 1,
                area: { x: 0, y: 0, width: 390, height: 300 },
                nodes: [{ id: "login", x: 0, y: 0, width: 390, height: 300 }],
                issues: [
                  { id: "title", kind: "low-contrast", message: "Contrast 1.2:1 is below 4.5:1." },
                ],
              },
            };
          }),
      }),
      CanvasService.layer.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir))),
    );

    yield* Effect.gen(function* () {
      const standard = yield* CanvasStandardToolkit;
      const exporter = yield* CanvasExportToolkit;
      const call = <Name extends keyof typeof CanvasStandardToolkit.tools>(
        name: Name,
        params: Parameters<typeof standard.handle<Name>>[1],
      ) =>
        standard.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
        );

      expect(yield* call("canvas_read", {})).toMatchObject({ code: "target_required" });
      const created = yield* call("canvas_create", { name: "Architecture" });
      expect(created).toMatchObject({ name: "Architecture", nodeCount: 0 });

      // With one canvas in the project, tools default to it; one add builds a whole screen.
      const edited = yield* call("canvas_edit", {
        ops: [
          {
            op: "add",
            node: {
              id: "login",
              type: "frame",
              x: 0,
              y: 0,
              width: 390,
              height: 300,
              layout: "column",
              gap: 16,
              padding: 24,
              children: [
                {
                  id: "title",
                  type: "text",
                  x: 0,
                  y: 0,
                  text: "Sign in",
                  fontSize: 24,
                  fontWeight: 700,
                },
                { type: "icon", x: 0, y: 0, icon: "lock" },
              ],
            },
          },
          {
            op: "add",
            node: { id: "api", type: "rect", x: 500, y: 0, width: 160, height: 80, text: "API" },
          },
          {
            op: "add",
            node: {
              type: "line",
              x: 160,
              y: 40,
              points: [
                [0, 0],
                [100, 0],
              ],
              endArrow: true,
            },
          },
        ],
      });
      expect(edited).toMatchObject({ revision: 1, nodeCount: 5 });
      expect(edited.addedIds).toEqual(["login", "api", expect.any(String)]);

      // A bad op fails the whole batch and says which op.
      expect(
        yield* call("canvas_edit", {
          ops: [
            { op: "update", id: "api", set: { fill: "#a5d8ff" } },
            { op: "move", id: "login", parentId: "title" },
          ],
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining('ops[1] (move): parent "title" is not a frame'),
      });
      // Ops are advertised loosely and checked here, with a message that says what is wrong.
      expect(
        yield* call("canvas_edit", { ops: [{ op: "add", node: { type: "frame", x: 0 } }] }),
      ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("Invalid ops") });
      expect(
        yield* call("canvas_edit", { baseRevision: 0, ops: [{ op: "delete", id: "api" }] }),
      ).toMatchObject({
        code: "invalid_request",
      });

      const read = yield* call("canvas_read", {});
      expect(read).toMatchObject({ name: "Architecture", revision: 1 });
      expect((read.nodes as Array<{ id: string }>)[1]).toEqual({
        id: "api",
        type: "rect",
        x: 500,
        y: 0,
        width: 160,
        height: 80,
        text: "API",
      });
      expect(read.guide).toContain("schemaVersion 2");
      const subtree = yield* call("canvas_read", { nodeId: "title", guide: false });
      expect(subtree).toMatchObject({ nodes: [{ id: "title", text: "Sign in" }] });
      expect(subtree.guide).toBeUndefined();

      expect(yield* call("canvas_inspect", { nodeId: "login" })).toMatchObject({
        revision: 1,
        issues: [{ id: "title", kind: "low-contrast" }],
      });

      const exported = yield* exporter.handle("canvas_export", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
      );
      expect(exported).toMatchObject({
        revision: 1,
        issues: [{ kind: "low-contrast" }],
        screenshot: { mimeType: "image/png" },
      });
      // The inspected page draws the frame tree as flexbox HTML.
      expect(rendered[0]).toContain('data-node-id="login"');
      expect(rendered[0]).toContain("flex-direction:column");
      expect(rendered[1]).toContain(">API</tspan>");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          McpToolAccess.HandlersLayer.layer(CanvasHandlers.layerStandard),
          McpToolAccess.HandlersLayer.layer(CanvasHandlers.layerExport),
        ).pipe(Layer.provideMerge(layerDependencies)),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
