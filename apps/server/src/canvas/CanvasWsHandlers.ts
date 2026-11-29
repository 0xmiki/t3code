import { CANVAS_WS_METHODS, CanvasRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as CanvasService from "./CanvasService.ts";

/** Thin transport handlers; ws.ts spreads them into the server's RPC handlers. */
export const make = Effect.gen(function* () {
  const canvases = yield* CanvasService.CanvasService;
  return CanvasRpcGroup.of({
    [CANVAS_WS_METHODS.subscribeList]: ({ projectId }) => canvases.subscribeList(projectId),
    [CANVAS_WS_METHODS.subscribe]: (input) => canvases.subscribe(input),
    [CANVAS_WS_METHODS.create]: (input) => canvases.create(input),
    [CANVAS_WS_METHODS.rename]: (input) => canvases.rename(input),
    [CANVAS_WS_METHODS.delete]: (input) => canvases.remove(input).pipe(Effect.as({})),
    [CANVAS_WS_METHODS.edit]: (input) =>
      canvases
        .edit({ ...input, origin: { kind: "user" }, mode: "lenient" })
        .pipe(Effect.map(({ revision }) => ({ revision }))),
  });
});

/** The metrics aggregate label for every canvas RPC; RpcInstrumentation spreads it in. */
export const CANVAS_RPC_AGGREGATES = {
  [CANVAS_WS_METHODS.subscribeList]: "canvas",
  [CANVAS_WS_METHODS.subscribe]: "canvas",
  [CANVAS_WS_METHODS.create]: "canvas",
  [CANVAS_WS_METHODS.rename]: "canvas",
  [CANVAS_WS_METHODS.delete]: "canvas",
  [CANVAS_WS_METHODS.edit]: "canvas",
} as const;
