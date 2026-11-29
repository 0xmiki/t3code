import {
  type CanvasError,
  type CanvasId,
  OrchestratorMcpFailure,
  type ProjectId,
} from "@t3tools/contracts";
import { CANVAS_AGENT_GUIDE } from "@t3tools/canvas/agentGuide";
import { randomNodeId } from "@t3tools/canvas/document";
import { renderSvgDocument } from "@t3tools/canvas/render";
import * as Effect from "effect/Effect";

import * as CanvasService from "../../../canvas/CanvasService.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { loadCaller, resolveProjectId } from "../../threadAccess.ts";
import { CanvasExportToolkit, CanvasStandardToolkit, type CanvasToolkit } from "./tools.ts";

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

const EXPORT_THEMES = {
  light: { ink: "#1e1e1e", background: "#ffffff" },
  dark: { ink: "#e8e8e8", background: "#1b1b1f" },
} as const;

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
      const target = yield* resolveCanvas(input);
      const canvases = yield* CanvasService.CanvasService;
      const document = yield* canvases.read(target).pipe(Effect.mapError(toFailure));
      return {
        canvasId: document.id,
        name: document.name,
        revision: document.revision,
        nodes: document.nodes,
        guide: CANVAS_AGENT_GUIDE,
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
      const result = yield* canvases
        .edit({
          ...target,
          batchId: randomNodeId("agent-"),
          ops: input.ops,
          origin: caller ? { kind: "agent", threadId: caller.id } : { kind: "agent" },
          mode: "strict",
        })
        .pipe(Effect.mapError(toFailure));
      const document = yield* canvases.read(target).pipe(Effect.mapError(toFailure));
      return {
        canvasId: target.canvasId,
        revision: result.revision,
        addedIds: result.applied.flatMap((op) => (op.op === "add" ? [op.node.id] : [])),
        nodeCount: document.nodes.length,
      };
    }),
  ),
  canvas_export: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const target = yield* resolveCanvas(input);
      const canvases = yield* CanvasService.CanvasService;
      const htmlRender = yield* HtmlRender.HtmlRender;
      const document = yield* canvases.read(target).pipe(Effect.mapError(toFailure));
      const appearance = input.appearance ?? "light";
      const theme = EXPORT_THEMES[appearance];
      const { svg, box } = renderSvgDocument(document.nodes, {
        ink: theme.ink,
        background: theme.background,
        ...(input.area === undefined ? {} : { area: input.area, padding: 0 }),
      });
      const width = Math.round(Math.min(1_600, Math.max(240, box.width)));
      const html = `<!doctype html><html><head><style>body{margin:0;background:${theme.background}}svg{display:block;width:${width}px;height:auto}</style></head><body>${svg}</body></html>`;
      const preview = yield* htmlRender
        .preview({ html, width, appearance })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return {
        canvasId: document.id,
        revision: document.revision,
        area: box,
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
});

export const layerExport = McpToolAccess.toLayer(CanvasExportToolkit, {
  canvas_export: handlers.canvas_export,
});
