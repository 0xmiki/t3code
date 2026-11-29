import {
  type CanvasDocument,
  type CanvasError,
  type CanvasId,
  type CanvasNodeId,
  CanvasOp,
  OrchestratorMcpFailure,
  type ProjectId,
} from "@t3tools/contracts";
import { CANVAS_AGENT_GUIDE } from "@t3tools/canvas/agentGuide";
import { countNodes, findNode, randomNodeId } from "@t3tools/canvas/document";
import {
  EXPORT_THEMES,
  exportNodes,
  exportPage,
  INSPECT_EXPRESSION,
} from "@t3tools/canvas/exportPage";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as CanvasService from "../../../canvas/CanvasService.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, resolveProjectId } from "../../threadAccess.ts";
import {
  CanvasExportToolkit,
  CanvasInspectResult,
  CanvasStandardToolkit,
  type CanvasToolkit,
} from "./tools.ts";

const decodeInspection = Schema.decodeUnknownEffect(CanvasInspectResult);
const decodeOps = Schema.decodeUnknownEffect(Schema.Array(CanvasOp));

const toFailure = (error: CanvasError) =>
  new OrchestratorMcpFailure({
    code: error.reason === "storage" ? "orchestration_error" : "invalid_request",
    message:
      error.reason === "not-found" ? `${error.message} Call canvas_list for ids.` : error.message,
  });

const projectOf = Effect.fn("CanvasToolkit.projectOf")(function* (
  projectId: ProjectId | undefined,
) {
  return yield* resolveProjectId(yield* loadCaller(), projectId);
});

/** The named canvas, else the one a user has open, else the project's only one. */
const resolveCanvas = Effect.fn("CanvasToolkit.resolveCanvas")(function* (input: {
  readonly projectId?: ProjectId | undefined;
  readonly canvasId?: CanvasId | undefined;
}) {
  const projectId = yield* projectOf(input.projectId);
  if (input.canvasId !== undefined) return { projectId, canvasId: input.canvasId };
  const canvases = yield* CanvasService.CanvasService;
  const open = yield* canvases.openCanvasId(projectId);
  if (open !== null) return { projectId, canvasId: open };
  const all = yield* canvases.list(projectId).pipe(Effect.mapError(toFailure));
  const [only] = all;
  if (all.length === 1 && only !== undefined) return { projectId, canvasId: only.id };
  return yield* new OrchestratorMcpFailure({
    code: "target_required",
    message:
      all.length === 0
        ? "This project has no canvas yet. Create one with canvas_create."
        : "No canvas is open. Pass canvasId from canvas_list.",
  });
});

const readCanvas = Effect.fn("CanvasToolkit.readCanvas")(function* (input: {
  readonly projectId?: ProjectId | undefined;
  readonly canvasId?: CanvasId | undefined;
}) {
  const target = yield* resolveCanvas(input);
  const canvases = yield* CanvasService.CanvasService;
  return yield* canvases.read(target).pipe(Effect.mapError(toFailure));
});

const nodesOf = (document: CanvasDocument, nodeId: CanvasNodeId | undefined) => {
  const nodes = exportNodes(document.nodes, nodeId);
  return nodes === null
    ? Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No node with id "${nodeId}" on this canvas.`,
        }),
      )
    : Effect.succeed(nodes);
};

/** Lays the nodes out in headless Chrome: a screenshot and what the inspector measured. */
const layOut = Effect.fn("CanvasToolkit.layOut")(function* (input: {
  readonly document: CanvasDocument;
  readonly nodeId: CanvasNodeId | undefined;
  readonly scale: number | undefined;
  readonly appearance: "light" | "dark" | undefined;
}) {
  const nodes = yield* nodesOf(input.document, input.nodeId);
  const appearance = input.appearance ?? "light";
  const page = exportPage(nodes, { theme: EXPORT_THEMES[appearance], scale: input.scale });
  const htmlRender = yield* HtmlRender.HtmlRender;
  const preview = yield* htmlRender
    .preview({ html: page.html, width: page.width, appearance, evaluate: INSPECT_EXPRESSION })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
      ),
    );
  const inspection = yield* decodeInspection(preview.evaluated).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The canvas could not be measured in the browser.",
        }),
    ),
  );
  return { preview, inspection };
});

const handlers = {
  canvas_list: McpToolAccess.reads(({ projectId }) =>
    Effect.gen(function* () {
      const resolved = yield* projectOf(projectId);
      const canvases = yield* CanvasService.CanvasService;
      return {
        canvases: yield* canvases.list(resolved).pipe(Effect.mapError(toFailure)),
        openCanvasId: yield* canvases.openCanvasId(resolved),
      };
    }),
  ),
  canvas_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const document = yield* readCanvas(input);
      const found = input.nodeId === undefined ? null : findNode(document.nodes, input.nodeId);
      if (input.nodeId !== undefined && found === null) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No node with id "${input.nodeId}" on this canvas.`,
        });
      }
      const nodes = found === null ? document.nodes : [found];
      return {
        canvasId: document.id,
        name: document.name,
        revision: document.revision,
        nodes,
        ...(input.guide === false ? {} : { guide: CANVAS_AGENT_GUIDE }),
      };
    }),
  ),
  canvas_create: McpToolAccess.actsAsCaller(({ projectId, name }) =>
    Effect.gen(function* () {
      const canvases = yield* CanvasService.CanvasService;
      return yield* canvases
        .create({ projectId: yield* projectOf(projectId), name })
        .pipe(Effect.mapError(toFailure));
    }),
  ),
  canvas_edit: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const target = yield* resolveCanvas(input);
      const canvases = yield* CanvasService.CanvasService;
      const { caller } = yield* loadCaller();
      if (input.baseRevision !== undefined) {
        const current = yield* canvases.read(target).pipe(Effect.mapError(toFailure));
        if (current.revision !== input.baseRevision) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `The canvas is at revision ${current.revision}, not ${input.baseRevision}: someone edited it. Read it again.`,
          });
        }
      }
      const ops = yield* decodeOps(input.ops).pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `Invalid ops: ${error.message.slice(0, 1_500)}`,
            }),
        ),
      );
      const result = yield* canvases
        .edit({
          ...target,
          batchId: randomNodeId("agent-"),
          ops,
          origin: caller ? { kind: "agent", threadId: caller.id } : { kind: "agent" },
          mode: "strict",
        })
        .pipe(Effect.mapError(toFailure));
      const document = yield* canvases.read(target).pipe(Effect.mapError(toFailure));
      return {
        canvasId: target.canvasId,
        revision: result.revision,
        addedIds: result.applied.flatMap((op) => (op.op === "add" ? [op.node.id] : [])),
        nodeCount: countNodes(document.nodes),
      };
    }),
  ),
  canvas_inspect: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const document = yield* readCanvas(input);
      const { inspection } = yield* layOut({
        document,
        nodeId: input.nodeId,
        scale: 1,
        appearance: "light",
      });
      return { canvasId: document.id, revision: document.revision, ...inspection };
    }),
  ),
  canvas_export: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const document = yield* readCanvas(input);
      const { preview, inspection } = yield* layOut({
        document,
        nodeId: input.nodeId,
        scale: input.scale,
        appearance: input.appearance,
      });
      return {
        canvasId: document.id,
        revision: document.revision,
        area: inspection.area,
        scale: inspection.scale,
        issues: inspection.issues.slice(0, 20),
        screenshot: {
          mimeType: "image/png" as const,
          data: preview.png,
          width: preview.width,
          height: preview.capturedHeight,
        },
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof CanvasToolkit.tools>;

export const layerStandard = McpToolAccess.toLayer(CanvasStandardToolkit, {
  canvas_list: handlers.canvas_list,
  canvas_read: handlers.canvas_read,
  canvas_create: handlers.canvas_create,
  canvas_edit: handlers.canvas_edit,
  canvas_inspect: handlers.canvas_inspect,
});

export const layerExport = McpToolAccess.toLayer(CanvasExportToolkit, {
  canvas_export: handlers.canvas_export,
});
