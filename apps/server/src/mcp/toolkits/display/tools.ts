import {
  DisplayAction,
  DisplayHeight,
  DisplaySession,
  DisplayWidth,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as DisplayService from "../../../display/DisplayService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const shared = {
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ThreadManagementService.ThreadManagementService,
    DisplayService.DisplayService,
  ],
};

const DisplayOpenTool = Tool.make("display_open", {
  ...shared,
  description:
    "Open this thread's own screen: a virtual monitor the user watches live in T3 Code, separate from their screens, cursor and keyboard. Default 1280x800; call again with a size to resize. Then start apps with display_launch.",
  parameters: Schema.Struct({
    width: Schema.optional(DisplayWidth),
    height: Schema.optional(DisplayHeight),
  }),
  success: DisplaySession,
})
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDisplay);

const DisplayLaunchTool = Tool.make("display_launch", {
  ...shared,
  description:
    "Start a GUI app on this thread's display (opens it if needed). Its windows and dialogs stay on the display; browsers get a profile of their own. Then take a display_screenshot.",
  parameters: Schema.Struct({
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
      description: "Executable, e.g. chromium, firefox, gimp or kitty.",
    }),
    args: Schema.optional(
      Schema.Array(Schema.String.check(Schema.isMaxLength(4096))).check(Schema.isMaxLength(64)),
    ),
  }),
  success: Schema.Struct({ pid: Schema.Int, display: DisplaySession }),
})
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDisplay);

const DisplayActTool = Tool.make("display_act", {
  ...shared,
  description:
    "Click, scroll, drag, type and press keys on this thread's display, in order. Coordinates are pixels from the display's top-left, as in display_screenshot. A click makes its window the keyboard target. Never moves the user's cursor or takes their keyboard.",
  parameters: Schema.Struct({
    actions: Schema.Array(DisplayAction).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  }),
  success: DisplaySession,
})
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDisplay);

export const DisplayScreenshotTool = Tool.make("display_screenshot", {
  ...shared,
  description:
    "Get a PNG of this thread's display, or a region of it for detail, plus its open windows.",
  // Not an empty struct: that advertises as `anyOf [object, array]`, which some providers reject.
  parameters: Schema.Struct({
    region: Schema.optional(
      Schema.Struct({
        x: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        y: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
        width: Schema.Int.check(Schema.isGreaterThan(0)),
        height: Schema.Int.check(Schema.isGreaterThan(0)),
      }).annotate({ description: "Display pixels; omit for the whole display." }),
    ),
  }),
  success: Schema.Struct({
    display: DisplaySession,
    screenshot: Schema.Struct({
      mimeType: Schema.Literal("image/png"),
      data: Schema.String,
      width: Schema.Int,
      height: Schema.Int,
    }),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenWithoutDisplay);

export const DisplayStandardToolkit = Toolkit.make(
  DisplayOpenTool,
  DisplayLaunchTool,
  DisplayActTool,
);
export const DisplayScreenshotToolkit = Toolkit.make(DisplayScreenshotTool);
export const DisplayToolkit = Toolkit.make(
  DisplayOpenTool,
  DisplayLaunchTool,
  DisplayActTool,
  DisplayScreenshotTool,
);
