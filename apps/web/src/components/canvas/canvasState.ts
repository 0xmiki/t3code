import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { CANVAS_WS_METHODS, type CanvasEvent } from "@t3tools/contracts";
import * as Stream from "effect/Stream";

import { connectionAtomRuntime } from "../../connection/runtime";

export const canvasList = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:canvas:list",
  tag: CANVAS_WS_METHODS.subscribeList,
  idleTtlMs: 30_000,
});

/**
 * The atom holds the latest value only, and an edit event is a delta, so the stream keeps a
 * short window of numbered events. A reader applies those after the last one it saw; a new
 * `generation` (a resubscription after reconnecting) starts over from its snapshot.
 */
export interface CanvasEventWindow {
  readonly generation: number;
  readonly events: ReadonlyArray<{ readonly seq: number; readonly event: CanvasEvent }>;
}

const EVENT_WINDOW = 64;
let generations = 0;

export const canvasEvents = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:canvas:events",
  tag: CANVAS_WS_METHODS.subscribe,
  idleTtlMs: 5_000,
  transform: (stream) =>
    Stream.suspend(() => {
      const generation = ++generations;
      let seq = 0;
      return stream.pipe(
        Stream.mapAccum(
          (): ReadonlyArray<{ readonly seq: number; readonly event: CanvasEvent }> => [],
          (window, event) => {
            const next = [...window.slice(-(EVENT_WINDOW - 1)), { seq: ++seq, event }];
            return [next, [{ generation, events: next } satisfies CanvasEventWindow]];
          },
        ),
      );
    }),
});

export const canvasCommands = {
  create: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:canvas:create",
    tag: CANVAS_WS_METHODS.create,
  }),
  rename: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:canvas:rename",
    tag: CANVAS_WS_METHODS.rename,
  }),
  delete: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:canvas:delete",
    tag: CANVAS_WS_METHODS.delete,
  }),
  edit: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:canvas:edit",
    tag: CANVAS_WS_METHODS.edit,
  }),
};
