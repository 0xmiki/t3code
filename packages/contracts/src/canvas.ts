/**
 * Canvas wire contract: the versioned node schema, edit ops, and the RPCs that read and write a
 * project's canvases. Pure logic over these types (apply, invert, geometry, rendering) lives in
 * `@t3tools/canvas`. The format is documented in packages/canvas/README.md.
 */
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";

export const CANVAS_SCHEMA_VERSION = 1 as const;
export const CANVAS_MAX_NODES = 5_000;
export const CANVAS_MAX_OPS_PER_EDIT = 5_000;
const CANVAS_MAX_POINTS = 5_000;
const CANVAS_MAX_TEXT_LENGTH = 10_000;
const CANVAS_MAX_NAME_LENGTH = 120;

export const CanvasId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
).pipe(Schema.brand("CanvasId"));
export type CanvasId = typeof CanvasId.Type;

export const CanvasNodeId = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[A-Za-z0-9_.:-]+$/),
);
export type CanvasNodeId = typeof CanvasNodeId.Type;

const Coordinate = Schema.Finite.check(Schema.isBetween({ minimum: -1e6, maximum: 1e6 }));
const Length = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1e6 }));

/** `ink` follows the theme's foreground; anything else is a hex color. Kept short: agents see it per field. */
export const CanvasColor = Schema.String.check(Schema.isPattern(/^(?:ink|#[0-9a-fA-F]{3,8})$/));
export type CanvasColor = typeof CanvasColor.Type;

export const CanvasDash = Schema.Literals(["solid", "dashed", "dotted"]);
export type CanvasDash = typeof CanvasDash.Type;

export const CanvasTextAlign = Schema.Literals(["left", "center", "right"]);
export type CanvasTextAlign = typeof CanvasTextAlign.Type;

export const CanvasPoint = Schema.Tuple([Coordinate, Coordinate]);
export type CanvasPoint = typeof CanvasPoint.Type;

const CanvasPoints = Schema.Array(CanvasPoint).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(CANVAS_MAX_POINTS),
);

const Text = Schema.String.check(Schema.isMaxLength(CANVAS_MAX_TEXT_LENGTH));
const FontSize = Schema.Finite.check(Schema.isBetween({ minimum: 4, maximum: 1_000 }));

const styleFields = {
  stroke: Schema.optionalKey(CanvasColor),
  fill: Schema.optionalKey(Schema.NullOr(CanvasColor)),
  strokeWidth: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  opacity: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  dash: Schema.optionalKey(CanvasDash),
};

const boxFields = {
  x: Coordinate,
  y: Coordinate,
  width: Length,
  height: Length,
  /** A centered label inside the shape. */
  text: Schema.optionalKey(Text),
  fontSize: Schema.optionalKey(FontSize),
};

const pathFields = { x: Coordinate, y: Coordinate, points: CanvasPoints };

const nodeVariants = <Id extends Schema.Top>(id: Id) =>
  [
    Schema.Struct({
      id,
      type: Schema.Literal("rect"),
      ...boxFields,
      cornerRadius: Schema.optionalKey(Length),
      ...styleFields,
    }),
    Schema.Struct({ id, type: Schema.Literal("ellipse"), ...boxFields, ...styleFields }),
    Schema.Struct({
      id,
      type: Schema.Literal("line"),
      ...pathFields,
      startArrow: Schema.optionalKey(Schema.Boolean),
      endArrow: Schema.optionalKey(Schema.Boolean),
      ...styleFields,
    }),
    Schema.Struct({
      id,
      type: Schema.Literal("text"),
      x: Coordinate,
      y: Coordinate,
      text: Text,
      fontSize: Schema.optionalKey(FontSize),
      align: Schema.optionalKey(CanvasTextAlign),
      ...styleFields,
    }),
    Schema.Struct({ id, type: Schema.Literal("draw"), ...pathFields, ...styleFields }),
  ] as const;

export const CanvasNode = Schema.Union(nodeVariants(CanvasNodeId));
export type CanvasNode = typeof CanvasNode.Type;
export type CanvasNodeType = CanvasNode["type"];

/** A node to add. Without `id`, the server picks one and reports it back in the result. */
export const CanvasNodeInput = Schema.Union(nodeVariants(Schema.optionalKey(CanvasNodeId)));
export type CanvasNodeInput = typeof CanvasNodeInput.Type;

/** Fields an update may set. Each applies only to node types that have it. */
export const CanvasNodePatch = Schema.Struct({
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  width: Schema.optionalKey(Length),
  height: Schema.optionalKey(Length),
  points: Schema.optionalKey(CanvasPoints),
  text: Schema.optionalKey(Text),
  fontSize: Schema.optionalKey(FontSize),
  align: Schema.optionalKey(CanvasTextAlign),
  cornerRadius: Schema.optionalKey(Length),
  startArrow: Schema.optionalKey(Schema.Boolean),
  endArrow: Schema.optionalKey(Schema.Boolean),
  ...styleFields,
});
export type CanvasNodePatch = typeof CanvasNodePatch.Type;

const ZIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description: "Position in the paint order: 0 is the back. Omit to put the node in front.",
});

export const CanvasOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    node: CanvasNodeInput,
    index: Schema.optionalKey(ZIndex),
  }),
  Schema.Struct({ op: Schema.Literal("update"), id: CanvasNodeId, set: CanvasNodePatch }),
  Schema.Struct({ op: Schema.Literal("delete"), id: CanvasNodeId }),
  Schema.Struct({ op: Schema.Literal("reorder"), id: CanvasNodeId, index: ZIndex }),
]);
export type CanvasOp = typeof CanvasOp.Type;

/** An op after the server applied it: an added node always carries its id. */
export const CanvasAppliedOp = Schema.Union([
  Schema.Struct({ op: Schema.Literal("add"), node: CanvasNode, index: ZIndex }),
  Schema.Struct({ op: Schema.Literal("update"), id: CanvasNodeId, set: CanvasNodePatch }),
  Schema.Struct({ op: Schema.Literal("delete"), id: CanvasNodeId }),
  Schema.Struct({ op: Schema.Literal("reorder"), id: CanvasNodeId, index: ZIndex }),
]);
export type CanvasAppliedOp = typeof CanvasAppliedOp.Type;

const CanvasName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(CANVAS_MAX_NAME_LENGTH),
);

/** The JSON file at `<stateDir>/canvases/<projectId>/<canvasId>.json`. */
export const CanvasDocument = Schema.Struct({
  schemaVersion: Schema.Literal(CANVAS_SCHEMA_VERSION),
  id: CanvasId,
  projectId: ProjectId,
  name: CanvasName,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  /** Increases by one with every applied edit. */
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Paint order: the first node is at the back. */
  nodes: Schema.Array(CanvasNode).check(Schema.isMaxLength(CANVAS_MAX_NODES)),
});
export type CanvasDocument = typeof CanvasDocument.Type;

export const CanvasSummary = Schema.Struct({
  id: CanvasId,
  name: CanvasName,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  revision: Schema.Int,
  nodeCount: Schema.Int,
  /** Whether a client has the canvas open right now. */
  open: Schema.Boolean,
});
export type CanvasSummary = typeof CanvasSummary.Type;

export const CanvasEditOrigin = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("user") }),
  Schema.Struct({ kind: Schema.Literal("agent"), threadId: Schema.optionalKey(ThreadId) }),
]);
export type CanvasEditOrigin = typeof CanvasEditOrigin.Type;

export const CanvasEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), document: CanvasDocument }),
  Schema.Struct({
    type: Schema.Literal("edit"),
    revision: Schema.Int,
    batchId: Schema.String,
    origin: CanvasEditOrigin,
    ops: Schema.Array(CanvasAppliedOp),
    updatedAt: IsoDateTime,
  }),
  Schema.Struct({ type: Schema.Literal("renamed"), name: CanvasName }),
  Schema.Struct({ type: Schema.Literal("deleted") }),
]);
export type CanvasEvent = typeof CanvasEvent.Type;

export class CanvasError extends Schema.TaggedError<CanvasError>()("CanvasError", {
  reason: Schema.Literals(["not-found", "invalid-edit", "too-large", "storage"]),
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "not-found":
        return "That canvas does not exist.";
      case "invalid-edit":
        return this.detail === undefined ? "The edit is invalid." : `Invalid edit: ${this.detail}`;
      case "too-large":
        return `A canvas holds at most ${CANVAS_MAX_NODES} nodes.`;
      case "storage":
        return "The canvas could not be read or saved.";
    }
  }
}

const ProjectTarget = { projectId: ProjectId };
const CanvasTarget = { projectId: ProjectId, canvasId: CanvasId };
const RpcError = Schema.Union([CanvasError, EnvironmentAuthorizationError]);

export const CANVAS_WS_METHODS = {
  subscribeList: "canvas.subscribeList",
  subscribe: "canvas.subscribe",
  create: "canvas.create",
  rename: "canvas.rename",
  delete: "canvas.delete",
  edit: "canvas.edit",
} as const;

export const CanvasEditInput = Schema.Struct({
  ...CanvasTarget,
  /** Client-chosen; echoed on the edit event so the client recognizes its own batch. */
  batchId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  ops: Schema.Array(CanvasOp).check(Schema.isMaxLength(CANVAS_MAX_OPS_PER_EDIT)),
});
export type CanvasEditInput = typeof CanvasEditInput.Type;

export const CanvasRpcGroup = RpcGroup.make(
  Rpc.make(CANVAS_WS_METHODS.subscribeList, {
    payload: Schema.Struct(ProjectTarget),
    success: Schema.Struct({ canvases: Schema.Array(CanvasSummary) }),
    error: RpcError,
    stream: true,
  }),
  Rpc.make(CANVAS_WS_METHODS.subscribe, {
    payload: Schema.Struct(CanvasTarget),
    success: CanvasEvent,
    error: RpcError,
    stream: true,
  }),
  Rpc.make(CANVAS_WS_METHODS.create, {
    payload: Schema.Struct({ ...ProjectTarget, name: Schema.optionalKey(CanvasName) }),
    success: CanvasSummary,
    error: RpcError,
  }),
  Rpc.make(CANVAS_WS_METHODS.rename, {
    payload: Schema.Struct({ ...CanvasTarget, name: CanvasName }),
    success: CanvasSummary,
    error: RpcError,
  }),
  Rpc.make(CANVAS_WS_METHODS.delete, {
    payload: Schema.Struct(CanvasTarget),
    success: Schema.Struct({}),
    error: RpcError,
  }),
  Rpc.make(CANVAS_WS_METHODS.edit, {
    payload: CanvasEditInput,
    success: Schema.Struct({ revision: Schema.Int }),
    error: RpcError,
  }),
);

/** Mutations, which clients also check before sending. */
export const CANVAS_GUARDED_RPC_SCOPES = {
  [CANVAS_WS_METHODS.create]: AuthOrchestrationOperateScope,
  [CANVAS_WS_METHODS.rename]: AuthOrchestrationOperateScope,
  [CANVAS_WS_METHODS.delete]: AuthOrchestrationOperateScope,
  [CANVAS_WS_METHODS.edit]: AuthOrchestrationOperateScope,
} as const;

export const CANVAS_RPC_SCOPES = {
  ...CANVAS_GUARDED_RPC_SCOPES,
  [CANVAS_WS_METHODS.subscribeList]: AuthOrchestrationReadScope,
  [CANVAS_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
} as const;
