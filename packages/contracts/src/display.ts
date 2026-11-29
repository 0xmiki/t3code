/**
 * Agent displays: a headless monitor per thread inside the host's Hyprland session, driven
 * through the t3-display plugin (`native/hyprland-display`) without the user's cursor or focus.
 */
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "./auth.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ThreadId } from "./baseSchemas.ts";

const DISPLAY_MIN_WIDTH = 320;
const DISPLAY_MAX_WIDTH = 7680;
const DISPLAY_MIN_HEIGHT = 240;
const DISPLAY_MAX_HEIGHT = 4320;
export const DISPLAY_DEFAULT_SIZE = { width: 1280, height: 800 } as const;
const DISPLAY_MAX_TEXT_LENGTH = 4_000;

export const DisplayWidth = Schema.Int.check(
  Schema.isBetween({ minimum: DISPLAY_MIN_WIDTH, maximum: DISPLAY_MAX_WIDTH }),
);
export const DisplayHeight = Schema.Int.check(
  Schema.isBetween({ minimum: DISPLAY_MIN_HEIGHT, maximum: DISPLAY_MAX_HEIGHT }),
);
export const DisplaySize = Schema.Struct({ width: DisplayWidth, height: DisplayHeight });
export type DisplaySize = typeof DisplaySize.Type;

const Coordinate = Schema.Finite.check(
  Schema.isBetween({ minimum: 0, maximum: DISPLAY_MAX_WIDTH }),
);

export const DisplayWindow = Schema.Struct({
  /** Hyprland's window address, stable while the window is open. */
  address: Schema.String,
  title: Schema.String,
  appClass: Schema.String,
  x: Schema.Int,
  y: Schema.Int,
  width: Schema.Int,
  height: Schema.Int,
});
export type DisplayWindow = typeof DisplayWindow.Type;

export const DisplaySession = Schema.Struct({
  threadId: ThreadId,
  /** The Hyprland output name, `T3-<id>`. */
  name: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
  openedAt: IsoDateTime,
  windows: Schema.Array(DisplayWindow),
});
export type DisplaySession = typeof DisplaySession.Type;

export const DisplayState = Schema.Struct({
  /** Null when displays work here; otherwise why not, in words for the user. */
  unavailable: Schema.NullOr(Schema.String),
  sessions: Schema.Array(DisplaySession),
});
export type DisplayState = typeof DisplayState.Type;

export const DisplayMouseButton = Schema.Literals(["left", "right", "middle"]);
export const DisplayModifier = Schema.Literals(["ctrl", "shift", "alt", "super"]);

/** One input action on a display, in display pixels from its top-left corner. */
export const DisplayAction = Schema.Union([
  Schema.TaggedStruct("click", {
    x: Coordinate,
    y: Coordinate,
    button: Schema.optionalKey(DisplayMouseButton),
    count: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
  }),
  Schema.TaggedStruct("scroll", {
    x: Coordinate,
    y: Coordinate,
    /** Wheel clicks; positive scrolls down. */
    clicks: Schema.Int.check(Schema.isBetween({ minimum: -50, maximum: 50 })),
  }),
  Schema.TaggedStruct("drag", { x: Coordinate, y: Coordinate, toX: Coordinate, toY: Coordinate }),
  Schema.TaggedStruct("type", {
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(DISPLAY_MAX_TEXT_LENGTH)),
  }),
  Schema.TaggedStruct("key", {
    /** An xkb key name: Return, Tab, Escape, BackSpace, Left, F5, a, … */
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
    modifiers: Schema.optionalKey(Schema.Array(DisplayModifier)),
  }),
]);
export type DisplayAction = typeof DisplayAction.Type;

/** A JPEG of a display for the live view. */
export const DisplayFrame = Schema.Struct({
  etag: Schema.String,
  /** Base64 JPEG. */
  data: Schema.String,
  width: Schema.Int,
  height: Schema.Int,
});
export type DisplayFrame = typeof DisplayFrame.Type;

export class DisplayError extends Schema.TaggedError<DisplayError>()("DisplayError", {
  reason: Schema.Literals(["unavailable", "not-open", "invalid", "failed"]),
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    const detail = this.detail ? `: ${this.detail}` : "";
    switch (this.reason) {
      case "unavailable":
        return `Agent displays are not available here${detail}`;
      case "not-open":
        return `This thread has no display open${detail}`;
      case "invalid":
        return `Invalid display request${detail}`;
      case "failed":
        return `The display request failed${detail}`;
    }
  }
}

const RpcError = Schema.Union([DisplayError, EnvironmentAuthorizationError]);
const ThreadTarget = Schema.Struct({ threadId: ThreadId });

export const DISPLAY_WS_METHODS = {
  subscribe: "display.subscribe",
  frame: "display.frame",
  resize: "display.resize",
  close: "display.close",
} as const;

export const DisplayRpcGroup = RpcGroup.make(
  Rpc.make(DISPLAY_WS_METHODS.subscribe, {
    payload: Schema.Struct({}),
    success: DisplayState,
    error: RpcError,
    stream: true,
  }),
  Rpc.make(DISPLAY_WS_METHODS.frame, {
    payload: Schema.Struct({
      threadId: ThreadId,
      maxWidth: Schema.optionalKey(DisplayWidth),
      // The etag of the frame the viewer shows; an unchanged display then returns no frame.
      after: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    }),
    success: Schema.Struct({ frame: Schema.NullOr(DisplayFrame) }),
    error: RpcError,
  }),
  Rpc.make(DISPLAY_WS_METHODS.resize, {
    payload: Schema.Struct({ threadId: ThreadId, width: DisplayWidth, height: DisplayHeight }),
    success: DisplaySession,
    error: RpcError,
  }),
  Rpc.make(DISPLAY_WS_METHODS.close, {
    payload: ThreadTarget,
    success: Schema.Struct({}),
    error: RpcError,
  }),
);

/** Mutations, which clients also check before sending. */
export const DISPLAY_GUARDED_RPC_SCOPES = {
  [DISPLAY_WS_METHODS.resize]: AuthOrchestrationOperateScope,
  [DISPLAY_WS_METHODS.close]: AuthOrchestrationOperateScope,
} as const;

export const DISPLAY_RPC_SCOPES = {
  ...DISPLAY_GUARDED_RPC_SCOPES,
  [DISPLAY_WS_METHODS.subscribe]: AuthOrchestrationReadScope,
  [DISPLAY_WS_METHODS.frame]: AuthOrchestrationReadScope,
} as const;
