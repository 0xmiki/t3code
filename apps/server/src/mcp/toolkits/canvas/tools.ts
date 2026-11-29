import {
  CANVAS_MAX_OPS_PER_EDIT,
  CanvasId,
  CanvasNode,
  CanvasNodeId,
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

const NodeParam = Schema.optional(
  CanvasNodeId.annotate({
    description: "Limit to this node (a screen frame, say) and its children.",
  }),
);

export const CanvasBox = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});

export const CanvasInspectIssue = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  message: Schema.String,
});

/** What the export page's inspector returns; decoded because it comes from a browser. */
export const CanvasInspectResult = Schema.Struct({
  scale: Schema.Finite,
  area: CanvasBox,
  nodes: Schema.Array(Schema.Struct({ id: Schema.String, ...CanvasBox.fields })),
  issues: Schema.Array(CanvasInspectIssue),
});

const CanvasListTool = Tool.make("canvas_list", {
  ...shared,
  description:
    "List the project's canvases: shared design and sketch boards the user sees in T3 Code's Canvas panel. `open` marks ones a user has open now.",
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
    "Read a canvas's node tree as JSON with its revision, plus the format and design guide (frames, auto layout, text, icons). Read it before your first canvas_edit; pass guide:false later.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    canvasId: CanvasParam,
    nodeId: NodeParam,
    guide: Schema.optional(Schema.Boolean),
  }),
  success: Schema.Struct({
    canvasId: CanvasId,
    name: Schema.String,
    revision: Schema.Int,
    nodes: Schema.Array(CanvasNode),
    guide: Schema.optional(Schema.String),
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
    "Change a canvas in one batch of add/update/delete/move ops: one revision and one undo step for the user, who sees it land live. An add can carry a whole frame tree. All-or-nothing: an invalid op fails the batch. Then run canvas_inspect.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    canvasId: CanvasParam,
    // Advertised loosely to keep every agent's tool list small; canvas_read's guide documents
    // the ops and the handler decodes them strictly.
    ops: Schema.Array(Schema.Record(Schema.String, Schema.Unknown))
      .check(Schema.isMinLength(1), Schema.isMaxLength(CANVAS_MAX_OPS_PER_EDIT))
      .annotate({
        description: "add/update/delete/move ops in the format canvas_read's guide gives.",
      }),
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

const CanvasInspectTool = Tool.make("canvas_inspect", {
  ...shared,
  dependencies: [...dependencies, HtmlRender.HtmlRender],
  description:
    "Lay out a canvas (or one frame) in a browser and return every node's computed box plus layout issues: overflow, clipped content, truncated or overflowing text, low text contrast, and overlapping siblings. Boxes are relative to the exported area.",
  parameters: Schema.Struct({ projectId: ProjectParam, canvasId: CanvasParam, nodeId: NodeParam }),
  success: Schema.Struct({
    canvasId: CanvasId,
    revision: Schema.Int,
    ...CanvasInspectResult.fields,
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const CanvasExportTool = Tool.make("canvas_export", {
  description:
    "Render a canvas, or one frame with nodeId, to a PNG to see how it looks. Lists layout issues too.",
  parameters: Schema.Struct({
    projectId: ProjectParam,
    canvasId: CanvasParam,
    nodeId: NodeParam,
    scale: Schema.optional(
      Schema.Finite.annotate({
        description: "1 (default) or 2 for detail; shrinks to fit 1600px.",
      }),
    ),
    appearance: Schema.optional(
      Schema.Literals(["light", "dark"]).annotate({
        description: 'Default light; sets what "ink" draws as.',
      }),
    ),
  }),
  success: Schema.Struct({
    canvasId: CanvasId,
    revision: Schema.Int,
    /** The canvas area the image shows, in canvas units. */
    area: CanvasBox,
    scale: Schema.Finite,
    issues: Schema.Array(CanvasInspectIssue),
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
  CanvasInspectTool,
);

export const CanvasExportToolkit = Toolkit.make(CanvasExportTool);

export const CanvasToolkit = Toolkit.make(
  CanvasListTool,
  CanvasReadTool,
  CanvasCreateTool,
  CanvasEditTool,
  CanvasInspectTool,
  CanvasExportTool,
);
