import {
  CANVAS_MAX_OPS_PER_EDIT,
  CanvasId,
  CanvasNode,
  CanvasOp,
  CanvasSummary,
  OrchestratorMcpFailure,
  ProjectId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as CanvasService from "../../../canvas/CanvasService.ts";
import * as HtmlRender from "../../../htmlRender/HtmlRender.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  CanvasService.CanvasService,
];

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies,
};

const ProjectParam = Schema.optional(
  ProjectId.annotate({ description: "Defaults to the calling thread's project." }),
);

const CanvasParam = Schema.optional(
  CanvasId.annotate({
    description:
      "Defaults to the canvas the user has open, else the project's only canvas. See canvas_list.",
  }),
);

const CanvasListTool = Tool.make("canvas_list", {
  ...shared,
  description:
    "List the project's canvases (shared sketch boards the user sees in T3 Code's Canvas panel). `open` marks ones a user has open now.",
  parameters: Schema.Struct({ projectId: ProjectParam }),
  success: Schema.Struct({
    canvases: Schema.Array(CanvasSummary),
    openCanvasId: Schema.NullOr(CanvasId),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CanvasReadTool = Tool.make("canvas_read", {
  ...shared,
  description:
    "Read a canvas's nodes as JSON, with the format guide. Read before canvas_edit to learn ids and the current revision.",
  parameters: Schema.Struct({ projectId: ProjectParam, canvasId: CanvasParam }),
  success: Schema.Struct({
    canvasId: CanvasId,
    name: Schema.String,
    revision: Schema.Int,
    nodes: Schema.Array(CanvasNode),
    guide: Schema.String,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

const CanvasCreateTool = Tool.make("canvas_create", {
  ...shared,
  description: "Create an empty canvas in the project. The user can open it from the Canvas panel.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  }),
  success: CanvasSummary,
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CanvasEditTool = Tool.make("canvas_edit", {
  ...shared,
  description:
    "Add, update, delete, or reorder canvas nodes in one batch: one revision and one undo step for the user, who sees it land live. All-or-nothing: an invalid op fails the batch. canvas_read returns the node format.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    canvasId: CanvasParam,
    ops: Schema.Array(CanvasOp).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(CANVAS_MAX_OPS_PER_EDIT),
    ),
    baseRevision: Schema.optional(
      Schema.Int.annotate({
        description: "Fail instead of applying if the canvas changed since this revision.",
      }),
    ),
  }),
  success: Schema.Struct({
    canvasId: CanvasId,
    revision: Schema.Int,
    addedIds: Schema.Array(Schema.String),
    nodeCount: Schema.Int,
  }),
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ExportArea = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThan(0)),
  height: Schema.Finite.check(Schema.isGreaterThan(0)),
});

export const CanvasExportTool = Tool.make("canvas_export", {
  description:
    "Render a canvas to a PNG to check how it looks. Fits all nodes unless `area` (canvas units) is given.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    canvasId: CanvasParam,
    area: Schema.optional(ExportArea),
    appearance: Schema.optional(
      Schema.Literals(["light", "dark"]).annotate({ description: "Default light." }),
    ),
  }),
  success: Schema.Struct({
    canvasId: CanvasId,
    revision: Schema.Int,
    /** The canvas area the image shows, in canvas units. */
    area: ExportArea,
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/png"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
  failure: OrchestratorMcpFailure,
  dependencies: [...dependencies, HtmlRender.HtmlRender],
})
  .annotate(Tool.Title, "Export canvas")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CanvasStandardToolkit = Toolkit.make(
  CanvasListTool,
  CanvasReadTool,
  CanvasCreateTool,
  CanvasEditTool,
);

export const CanvasExportToolkit = Toolkit.make(CanvasExportTool);

export const CanvasToolkit = Toolkit.make(
  CanvasListTool,
  CanvasReadTool,
  CanvasCreateTool,
  CanvasEditTool,
  CanvasExportTool,
);
