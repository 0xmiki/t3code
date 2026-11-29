import { expect, it } from "@effect/vitest";
import {
  DisplayError,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type DisplayAction,
  type DisplaySession,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { Toolkit } from "effect/ai";

import * as DisplayService from "../../../display/DisplayService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as DisplayHandlers from "./handlers.ts";
import { DisplayScreenshotToolkit, DisplayStandardToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:display");

const scopeWith = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) =>
  Layer.succeed(McpInvocationContext.McpInvocationContext, {
    environmentId: EnvironmentId.make("environment:display"),
    requestNamespace: "provider:display",
    thread: {
      threadId,
      providerSessionId: "provider:display",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(capabilities),
    issuedAt: 0,
  });

/** A display service that records calls; acting at x >= 500 fails like an out-of-bounds point. */
const fakeDisplays = () => {
  const calls: Array<unknown> = [];
  let session: DisplaySession | null = null;
  const layer = Layer.mock(DisplayService.DisplayService)({
    session: () => Effect.sync(() => session),
    open: (_, size) =>
      Effect.sync(() => {
        calls.push(["open", size ?? null]);
        session = {
          threadId,
          name: "T3-display-ab12",
          width: size?.width ?? session?.width ?? 1280,
          height: size?.height ?? session?.height ?? 800,
          openedAt: "2026-11-29T00:00:00.000Z",
          windows: [],
        };
        return session;
      }),
    launch: (_, input) => Effect.sync(() => (calls.push(["launch", input]), { pid: 4242 })),
    act: (_, action: DisplayAction) =>
      "x" in action && action.x >= 500
        ? Effect.fail(new DisplayError({ reason: "invalid", detail: "outside the display" }))
        : Effect.sync(() => void calls.push(["act", action._tag])),
    screenshot: (_, format, region) =>
      Effect.sync(() => {
        calls.push(["screenshot", format, region ?? null]);
        return { bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png", width: 64, height: 32 };
      }),
  });
  return { calls, layer };
};

const run = (capabilities: ReadonlyArray<McpInvocationContext.McpCapability>) => {
  const displays = fakeDisplays();
  const dependencies = Layer.mergeAll(
    scopeWith(capabilities),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(liveThreadShell(threadId)),
    }),
    displays.layer,
  );
  const handlers = Layer.mergeAll(
    McpToolAccess.HandlersLayer.layer(DisplayHandlers.layerStandard),
    McpToolAccess.HandlersLayer.layer(DisplayHandlers.layerScreenshot),
  ).pipe(Layer.provideMerge(dependencies));
  const lastResult = <A extends { readonly result: unknown }, E, R>(
    stream: Effect.Effect<Stream.Stream<A, E, R>, E, R>,
  ) =>
    stream.pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result as Record<string, unknown>),
    );
  const call = <Name extends keyof typeof DisplayStandardToolkit.tools>(
    name: Name,
    params: Parameters<Toolkit.WithHandler<typeof DisplayStandardToolkit.tools>["handle"]>[1],
  ) =>
    Effect.gen(function* () {
      const toolkit = yield* DisplayStandardToolkit;
      return yield* lastResult(toolkit.handle(name, params));
    }).pipe(Effect.provide(handlers));
  const screenshot = (params: { readonly region?: Record<string, number> }) =>
    Effect.gen(function* () {
      const toolkit = yield* DisplayScreenshotToolkit;
      return yield* lastResult(toolkit.handle("display_screenshot", params));
    }).pipe(Effect.provide(handlers));
  return { calls: displays.calls, call, screenshot };
};

it.effect("refuses threads whose server has no display", () =>
  Effect.gen(function* () {
    const { call, calls } = run(["orchestration"]);
    expect(yield* call("display_open", {})).toMatchObject({ code: "capability_denied" });
    expect(calls).toEqual([]);
  }),
);

it.effect("opens, launches, acts in order, and screenshots the calling thread's display", () =>
  Effect.gen(function* () {
    const { call, calls, screenshot } = run(["orchestration", "display"]);

    expect(yield* call("display_open", { width: 1600 })).toMatchObject({
      width: 1600,
      height: 800,
    });
    expect(
      yield* call("display_launch", { command: "chromium", args: ["https://t3.chat"] }),
    ).toMatchObject({
      pid: 4242,
      display: { name: "T3-display-ab12" },
    });

    // Actions pause between each other, so drive the clock past the pauses.
    const acting = yield* call("display_act", {
      actions: [
        { _tag: "click", x: 10, y: 20 },
        { _tag: "type", text: "hello" },
        { _tag: "click", x: 900, y: 20 },
      ],
    }).pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    expect(yield* Fiber.join(acting)).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("Action 3 failed after 2 succeeded"),
    });

    expect(yield* screenshot({ region: { x: 0, y: 0, width: 64, height: 32 } })).toMatchObject({
      display: { name: "T3-display-ab12" },
      screenshot: { mimeType: "image/png", data: "AQID", width: 64, height: 32 },
    });
    expect(calls).toEqual([
      ["open", { width: 1600, height: 800 }],
      ["open", null],
      ["launch", { command: "chromium", args: ["https://t3.chat"] }],
      ["act", "click"],
      ["act", "type"],
      ["screenshot", "png", { x: 0, y: 0, width: 64, height: 32 }],
    ]);
  }),
);
