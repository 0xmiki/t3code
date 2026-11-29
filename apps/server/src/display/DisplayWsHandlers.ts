import { DISPLAY_WS_METHODS, DisplayRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as DisplayService from "./DisplayService.ts";

/** Thin transport handlers; ws.ts spreads them into the server's RPC handlers. */
export const make = Effect.gen(function* () {
  const displays = yield* DisplayService.DisplayService;
  return DisplayRpcGroup.of({
    [DISPLAY_WS_METHODS.subscribe]: () => displays.subscribe,
    [DISPLAY_WS_METHODS.frame]: ({ threadId, maxWidth, after }) =>
      displays.frame(threadId, { maxWidth, after }).pipe(
        Effect.map((frame) => ({
          frame:
            frame === null
              ? null
              : {
                  etag: frame.etag,
                  data: Buffer.from(frame.bytes).toString("base64"),
                  width: frame.width,
                  height: frame.height,
                },
        })),
      ),
    [DISPLAY_WS_METHODS.resize]: ({ threadId, width, height }) =>
      displays.resize(threadId, { width, height }),
    [DISPLAY_WS_METHODS.close]: ({ threadId }) => displays.close(threadId).pipe(Effect.as({})),
  });
});

/** The metrics aggregate label for every display RPC; RpcInstrumentation spreads it in. */
export const DISPLAY_RPC_AGGREGATES = {
  [DISPLAY_WS_METHODS.subscribe]: "display",
  [DISPLAY_WS_METHODS.frame]: "display",
  [DISPLAY_WS_METHODS.resize]: "display",
  [DISPLAY_WS_METHODS.close]: "display",
} as const;
