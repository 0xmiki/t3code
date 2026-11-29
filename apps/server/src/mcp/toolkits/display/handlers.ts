import { DISPLAY_DEFAULT_SIZE, DisplayError, OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import * as DisplayService from "../../../display/DisplayService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { DisplayScreenshotToolkit, DisplayStandardToolkit, DisplayToolkit } from "./tools.ts";

const toFailure = (error: DisplayError) =>
  new OrchestratorMcpFailure({
    code:
      error.reason === "unavailable"
        ? "capability_denied"
        : error.reason === "not-open"
          ? "target_required"
          : error.reason === "invalid"
            ? "invalid_request"
            : "orchestration_error",
    message:
      error.reason === "not-open" ? `${error.message}. Call display_open first.` : error.message,
  });

const callingThread = McpInvocationContext.requireThreadMcpCapability("display").pipe(
  Effect.map((scope) => scope.thread.threadId),
  Effect.mapError(
    () =>
      new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Agent displays need T3 Code to run inside a Hyprland session.",
      }),
  ),
);

/** The thread's display, opening one at the default size if it has none. */
const openDisplay = Effect.fn("DisplayToolkit.openDisplay")(function* () {
  const threadId = yield* callingThread;
  const displays = yield* DisplayService.DisplayService;
  const session = yield* displays.open(threadId).pipe(Effect.mapError(toFailure));
  return { threadId, displays, session };
});

// Apps react to input asynchronously; a pause between actions lets a click land before the
// typing that follows it, as a person's would.
const BETWEEN_ACTIONS = Duration.millis(100);

const handlers = {
  display_open: McpToolAccess.actsAsCaller(({ width, height }) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const displays = yield* DisplayService.DisplayService;
      const current = yield* displays.session(threadId);
      const size =
        width === undefined && height === undefined
          ? undefined
          : {
              width: width ?? current?.width ?? DISPLAY_DEFAULT_SIZE.width,
              height: height ?? current?.height ?? DISPLAY_DEFAULT_SIZE.height,
            };
      return yield* displays.open(threadId, size).pipe(Effect.mapError(toFailure));
    }),
  ),
  display_launch: McpToolAccess.actsAsCaller(({ command, args }) =>
    Effect.gen(function* () {
      const { threadId, displays, session } = yield* openDisplay();
      const { pid } = yield* displays
        .launch(threadId, { command, args: args ?? [] })
        .pipe(Effect.mapError(toFailure));
      return { pid, display: (yield* displays.session(threadId)) ?? session };
    }),
  ),
  display_act: McpToolAccess.actsAsCaller(({ actions }) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const displays = yield* DisplayService.DisplayService;
      for (const [index, action] of actions.entries()) {
        if (index > 0) yield* Effect.sleep(BETWEEN_ACTIONS);
        yield* displays.act(threadId, action).pipe(
          Effect.mapError((error) => {
            const failure = toFailure(error);
            return index === 0
              ? failure
              : new OrchestratorMcpFailure({
                  code: failure.code,
                  message: `Action ${index + 1} failed after ${index} succeeded: ${failure.message}`,
                });
          }),
        );
      }
      const session = yield* displays.session(threadId);
      if (session === null) return yield* toFailure(new DisplayError({ reason: "not-open" }));
      return session;
    }),
  ),
  display_screenshot: McpToolAccess.readsAsCaller(({ region }) =>
    Effect.gen(function* () {
      const threadId = yield* callingThread;
      const displays = yield* DisplayService.DisplayService;
      const shot = yield* displays
        .screenshot(threadId, "png", region)
        .pipe(Effect.mapError(toFailure));
      const session = yield* displays.session(threadId);
      if (session === null) return yield* toFailure(new DisplayError({ reason: "not-open" }));
      return {
        display: session,
        screenshot: {
          mimeType: "image/png" as const,
          data: Buffer.from(shot.bytes).toString("base64"),
          width: shot.width,
          height: shot.height,
        },
      };
    }),
  ),
} satisfies McpToolAccess.Handlers<typeof DisplayToolkit.tools>;

const { display_screenshot, ...standardHandlers } = handlers;

export const layerStandard = McpToolAccess.toLayer(DisplayStandardToolkit, standardHandlers);

export const layerScreenshot = McpToolAccess.toLayer(DisplayScreenshotToolkit, {
  display_screenshot,
});
