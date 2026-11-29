/**
 * Canvas wire contract: the versioned node tree, edit ops, and the RPCs that read and write a
 * project's canvases. Pure logic over these types (apply, invert, render, migrate) lives in
 * `@t3tools/canvas`, whose README documents the format.
 */
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId } from "./baseSchemas.ts";

export const CANVAS_SCHEMA_VERSION = 2 as const;
export const CANVAS_MAX_NODES = 5_000;
export const CANVAS_MAX_DEPTH = 24;
export const CANVAS_MAX_OPS_PER_EDIT = 5_000;
const CANVAS_MAX_POINTS = 5_000;
const CANVAS_MAX_TEXT_LENGTH = 10_000;
const CANVAS_MAX_NAME_LENGTH = 120;
/** Data URLs live inside the document, so keep each image small. */
export const CANVAS_MAX_IMAGE_SRC_LENGTH = 1_500_000;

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
const Unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/**
 * `ink` is the theme's foreground; otherwise a CSS hex, rgb(a) or hsl(a) color. The pattern admits
 * no quotes, semicolons or nested parentheses, so a color is safe inside inline styles.
 */
export const CanvasColor = Schema.String.check(
  Schema.isPattern(
    /^(?:ink|transparent|#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([0-9a-z.,%\s/+-]{1,60}\))$/,
  ),
);
export type CanvasColor = typeof CanvasColor.Type;

const GradientStop = Schema.Struct({ color: CanvasColor, at: Unit });
const GradientStops = Schema.Array(GradientStop).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(8),
);

/** A color, or a gradient. */
export const CanvasPaint = Schema.Union([
  CanvasColor,
  Schema.Struct({
    type: Schema.Literal("linear"),
    /** CSS angle in degrees: 180 runs top to bottom. */
    angle: Schema.optionalKey(Schema.Finite),
    stops: GradientStops,
  }),
  Schema.Struct({ type: Schema.Literal("radial"), stops: GradientStops }),
]);
export type CanvasPaint = typeof CanvasPaint.Type;

export const CanvasDash = Schema.Literals(["solid", "dashed", "dotted"]);
export type CanvasDash = typeof CanvasDash.Type;

export const CanvasBorder = Schema.Struct({
  color: CanvasColor,
  width: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  style: Schema.optionalKey(CanvasDash),
});
export type CanvasBorder = typeof CanvasBorder.Type;

export const CanvasShadow = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  blur: Length,
  spread: Schema.optionalKey(Schema.Finite),
  color: CanvasColor,
  inset: Schema.optionalKey(Schema.Boolean),
});
export type CanvasShadow = typeof CanvasShadow.Type;

/** One radius, or [topLeft, topRight, bottomRight, bottomLeft]. */
const Radius = Schema.Union([Length, Schema.Tuple([Length, Length, Length, Length])]);
/** One value, [vertical, horizontal], or [top, right, bottom, left]. */
const Padding = Schema.Union([
  Length,
  Schema.Tuple([Length, Length]),
  Schema.Tuple([Length, Length, Length, Length]),
]);

export const CanvasSizing = Schema.Literals(["fixed", "hug", "fill"]);
export type CanvasSizing = typeof CanvasSizing.Type;
export const CanvasLayout = Schema.Literals(["none", "row", "column"]);
export type CanvasLayout = typeof CanvasLayout.Type;
const Align = Schema.Literals(["start", "center", "end", "stretch", "baseline"]);
const Justify = Schema.Literals(["start", "center", "end", "space-between", "space-around"]);

export const CanvasPoint = Schema.Tuple([Coordinate, Coordinate]);
export type CanvasPoint = typeof CanvasPoint.Type;
const CanvasPoints = Schema.Array(CanvasPoint).check(
  Schema.isMinLength(2),
  Schema.isMaxLength(CANVAS_MAX_POINTS),
);

const Text = Schema.String.check(Schema.isMaxLength(CANVAS_MAX_TEXT_LENGTH));
const FontSize = Schema.Finite.check(Schema.isBetween({ minimum: 4, maximum: 1_000 }));
/** A family name, or `sans`, `serif`, `mono` for the platform's stacks. */
const FontFamily = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(/^[A-Za-z0-9 _-]+$/),
);
const ImageSrc = Schema.String.check(
  Schema.isMaxLength(CANVAS_MAX_IMAGE_SRC_LENGTH),
  Schema.isPattern(/^(?:https:\/\/|data:image\/(?:png|jpeg|gif|webp);base64,)[^"'\\\s<>]*$/),
);
const IconName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
  Schema.isPattern(/^[a-z0-9-]+$/),
);

const commonFields = {
  /** Layer name shown to people; agents may use it to describe a node's role. */
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  /** Relative to the parent frame's top-left; ignored inside an auto-layout parent. */
  x: Coordinate,
  y: Coordinate,
  opacity: Schema.optionalKey(Unit),
  hidden: Schema.optionalKey(Schema.Boolean),
  /** Inside an auto-layout parent: placed at x, y instead of joining the flow. */
  absolute: Schema.optionalKey(Schema.Boolean),
};

const boxSize = {
  width: Length,
  height: Length,
  widthMode: Schema.optionalKey(CanvasSizing),
  heightMode: Schema.optionalKey(CanvasSizing),
};

const boxStyle = {
  fill: Schema.optionalKey(Schema.NullOr(CanvasPaint)),
  border: Schema.optionalKey(Schema.NullOr(CanvasBorder)),
  radius: Schema.optionalKey(Radius),
  shadows: Schema.optionalKey(Schema.Array(CanvasShadow).check(Schema.isMaxLength(4))),
};

const frameFields = {
  ...commonFields,
  ...boxSize,
  ...boxStyle,
  layout: Schema.optionalKey(CanvasLayout),
  gap: Schema.optionalKey(Length),
  padding: Schema.optionalKey(Padding),
  align: Schema.optionalKey(Align),
  justify: Schema.optionalKey(Justify),
  wrap: Schema.optionalKey(Schema.Boolean),
  /** Hide what spills outside the frame. Default true. */
  clip: Schema.optionalKey(Schema.Boolean),
};

const textFields = {
  ...commonFields,
  text: Text,
  /** Used when widthMode is fixed; text then wraps at this width. */
  width: Schema.optionalKey(Length),
  /** Default hug: one line per "\n", no wrapping. */
  widthMode: Schema.optionalKey(CanvasSizing),
  fontFamily: Schema.optionalKey(FontFamily),
  fontSize: Schema.optionalKey(FontSize),
  fontWeight: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 900 })),
  ),
  /** A multiple of the font size. */
  lineHeight: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.5, maximum: 4 })),
  ),
  letterSpacing: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: -20, maximum: 100 })),
  ),
  color: Schema.optionalKey(CanvasColor),
  textAlign: Schema.optionalKey(Schema.Literals(["left", "center", "right", "justify"])),
  italic: Schema.optionalKey(Schema.Boolean),
  decoration: Schema.optionalKey(Schema.Literals(["none", "underline", "line-through"])),
  textTransform: Schema.optionalKey(
    Schema.Literals(["none", "uppercase", "lowercase", "capitalize"]),
  ),
  /** Truncate with an ellipsis after this many lines; null shows every line. */
  maxLines: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  ),
};

const imageFields = {
  ...commonFields,
  ...boxSize,
  ...boxStyle,
  src: ImageSrc,
  fit: Schema.optionalKey(Schema.Literals(["cover", "contain", "fill"])),
};

const iconFields = {
  ...commonFields,
  /** A name from the canvas icon set (lucide names, listed in canvas_read's guide). */
  icon: IconName,
  size: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 4, maximum: 1_024 }))),
  color: Schema.optionalKey(CanvasColor),
  strokeWidth: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.25, maximum: 8 })),
  ),
};

/** Whiteboard shapes, drawn as SVG and always placed at x, y. */
const sketchStyle = {
  stroke: Schema.optionalKey(CanvasColor),
  fill: Schema.optionalKey(Schema.NullOr(CanvasColor)),
  strokeWidth: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  dash: Schema.optionalKey(CanvasDash),
};
const sketchBox = {
  ...commonFields,
  width: Length,
  height: Length,
  /** A centered label inside the shape. */
  text: Schema.optionalKey(Text),
  fontSize: Schema.optionalKey(FontSize),
  ...sketchStyle,
};
const sketchPath = { ...commonFields, points: CanvasPoints, ...sketchStyle };

const leafVariants = <Id extends Schema.Top>(id: Id) =>
  [
    Schema.Struct({ id, type: Schema.Literal("text"), ...textFields }),
    Schema.Struct({ id, type: Schema.Literal("image"), ...imageFields }),
    Schema.Struct({ id, type: Schema.Literal("icon"), ...iconFields }),
    Schema.Struct({
      id,
      type: Schema.Literal("rect"),
      ...sketchBox,
      cornerRadius: Schema.optionalKey(Length),
    }),
    Schema.Struct({ id, type: Schema.Literal("ellipse"), ...sketchBox }),
    Schema.Struct({
      id,
      type: Schema.Literal("line"),
      ...sketchPath,
      startArrow: Schema.optionalKey(Schema.Boolean),
      endArrow: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.Struct({ id, type: Schema.Literal("draw"), ...sketchPath }),
  ] as const;

const Leaves = leafVariants(CanvasNodeId);
const InputLeaves = leafVariants(Schema.optionalKey(CanvasNodeId));
const FrameBase = Schema.Struct({
  id: CanvasNodeId,
  type: Schema.Literal("frame"),
  ...frameFields,
});
const InputFrameBase = Schema.Struct({
  id: Schema.optionalKey(CanvasNodeId),
  type: Schema.Literal("frame"),
  ...frameFields,
});

type FrameBaseType = typeof FrameBase.Type;
type InputFrameBaseType = typeof InputFrameBase.Type;
type LeafType = (typeof Leaves)[number]["Type"];
type InputLeafType = (typeof InputLeaves)[number]["Type"];

/** A container: a screen, a card, a button. Children paint in order, the first at the back. */
export interface CanvasFrame extends FrameBaseType {
  readonly children: ReadonlyArray<CanvasNode>;
}
export type CanvasNode = CanvasFrame | LeafType;
export type CanvasNodeType = CanvasNode["type"];

/** A node to add, children included. Without `id`, the server picks one and reports it back. */
export interface CanvasFrameInput extends InputFrameBaseType {
  readonly children?: ReadonlyArray<CanvasNodeInput>;
}
export type CanvasNodeInput = CanvasFrameInput | InputLeafType;

export const CanvasNode: Schema.Codec<CanvasNode> = Schema.Union([
  Schema.Struct({
    ...FrameBase.fields,
    children: Schema.Array(Schema.suspend((): Schema.Codec<CanvasNode> => CanvasNode)),
  }),
  ...Leaves,
]);

export const CanvasNodeInput: Schema.Codec<CanvasNodeInput> = Schema.Union([
  Schema.Struct({
    ...InputFrameBase.fields,
    children: Schema.optionalKey(
      Schema.Array(Schema.suspend((): Schema.Codec<CanvasNodeInput> => CanvasNodeInput)),
    ),
  }),
  ...InputLeaves,
]);

/** Fields an update may set. Each applies only to node types that have it. */
export const CanvasNodePatch = Schema.Struct({
  name: frameFields.name,
  x: Schema.optionalKey(Coordinate),
  y: Schema.optionalKey(Coordinate),
  opacity: frameFields.opacity,
  hidden: frameFields.hidden,
  absolute: frameFields.absolute,
  width: Schema.optionalKey(Length),
  height: Schema.optionalKey(Length),
  widthMode: frameFields.widthMode,
  heightMode: frameFields.heightMode,
  /** A paint on frames and images; a plain color (or null) on sketch shapes. */
  fill: frameFields.fill,
  border: frameFields.border,
  radius: frameFields.radius,
  shadows: frameFields.shadows,
  layout: frameFields.layout,
  gap: frameFields.gap,
  padding: frameFields.padding,
  align: frameFields.align,
  justify: frameFields.justify,
  wrap: frameFields.wrap,
  clip: frameFields.clip,
  text: Schema.optionalKey(Text),
  fontFamily: textFields.fontFamily,
  fontSize: textFields.fontSize,
  fontWeight: textFields.fontWeight,
  lineHeight: textFields.lineHeight,
  letterSpacing: textFields.letterSpacing,
  color: textFields.color,
  textAlign: textFields.textAlign,
  italic: textFields.italic,
  decoration: textFields.decoration,
  textTransform: textFields.textTransform,
  maxLines: textFields.maxLines,
  src: Schema.optionalKey(ImageSrc),
  fit: imageFields.fit,
  icon: Schema.optionalKey(IconName),
  size: iconFields.size,
  strokeWidth: sketchStyle.strokeWidth,
  stroke: sketchStyle.stroke,
  dash: sketchStyle.dash,
  points: Schema.optionalKey(CanvasPoints),
  cornerRadius: Schema.optionalKey(Length),
  startArrow: Schema.optionalKey(Schema.Boolean),
  endArrow: Schema.optionalKey(Schema.Boolean),
});
export type CanvasNodePatch = typeof CanvasNodePatch.Type;

const ChildIndex = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
  description: "Position among the parent's children: 0 is the back (or first in a layout).",
});
const ParentId = Schema.NullOr(CanvasNodeId).annotate({
  description: "A frame's id, or null for the canvas itself.",
});

export const CanvasOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    node: CanvasNodeInput,
    parentId: Schema.optionalKey(ParentId),
    index: Schema.optionalKey(ChildIndex),
  }),
  Schema.Struct({ op: Schema.Literal("update"), id: CanvasNodeId, set: CanvasNodePatch }),
  Schema.Struct({ op: Schema.Literal("delete"), id: CanvasNodeId }),
  /** Reorders, or reparents when parentId names another frame. */
  Schema.Struct({
    op: Schema.Literal("move"),
    id: CanvasNodeId,
    parentId: Schema.optionalKey(ParentId),
    index: Schema.optionalKey(ChildIndex),
    x: Schema.optionalKey(Coordinate),
    y: Schema.optionalKey(Coordinate),
  }),
]);
export type CanvasOp = typeof CanvasOp.Type;

/** An op as the server applied it: ids, parents and indexes filled in. */
export const CanvasAppliedOp = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("add"),
    node: CanvasNode,
    parentId: Schema.NullOr(CanvasNodeId),
    index: Schema.Int,
  }),
  Schema.Struct({ op: Schema.Literal("update"), id: CanvasNodeId, set: CanvasNodePatch }),
  Schema.Struct({ op: Schema.Literal("delete"), id: CanvasNodeId }),
  Schema.Struct({
    op: Schema.Literal("move"),
    id: CanvasNodeId,
    parentId: Schema.NullOr(CanvasNodeId),
    index: Schema.Int,
    x: Schema.optionalKey(Coordinate),
    y: Schema.optionalKey(Coordinate),
  }),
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
  /** Top-level nodes on the infinite canvas, in paint order. */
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
