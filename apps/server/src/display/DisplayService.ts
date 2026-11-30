/**
 * One agent display per thread: a T3-* headless output in the host's Hyprland session, created
 * and driven through the t3-display plugin. Apps are started held, claimed for the display by
 * PID, then released, so even their first window can't open on the user's screen.
 */
import {
  DISPLAY_DEFAULT_SIZE,
  DisplayError,
  type DisplayAction,
  type DisplaySession,
  type DisplaySize,
  type DisplayState,
  type DisplayWindow,
  type ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as Hyprland from "./hyprland.ts";

export interface DisplayRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface DisplayFrame {
  /** Changes whenever the picture does; pass it back as `after` to skip an unchanged frame. */
  readonly etag: string;
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

interface DisplayFrameCache extends DisplayFrame {
  readonly at: number;
}

export interface DisplayScreenshot {
  readonly bytes: Uint8Array;
  readonly mimeType: "image/png" | "image/jpeg";
  readonly width: number;
  readonly height: number;
}

export class DisplayService extends Context.Service<
  DisplayService,
  {
    readonly state: Effect.Effect<DisplayState>;
    /** The current state, then every change. */
    readonly subscribe: Stream.Stream<DisplayState>;
    readonly session: (threadId: ThreadId) => Effect.Effect<DisplaySession | null>;
    /** Opens the thread's display, or returns it (resized if a size is given). */
    readonly open: (
      threadId: ThreadId,
      size?: DisplaySize | undefined,
    ) => Effect.Effect<DisplaySession, DisplayError>;
    readonly resize: (
      threadId: ThreadId,
      size: DisplaySize,
    ) => Effect.Effect<DisplaySession, DisplayError>;
    /** Starts an app whose windows open on the thread's display. */
    readonly launch: (
      threadId: ThreadId,
      input: { readonly command: string; readonly args: ReadonlyArray<string> },
    ) => Effect.Effect<{ readonly pid: number }, DisplayError>;
    readonly act: (threadId: ThreadId, action: DisplayAction) => Effect.Effect<void, DisplayError>;
    /** The whole display, or a region of it in display pixels. */
    readonly screenshot: (
      threadId: ThreadId,
      format: "png" | "jpeg",
      region?: DisplayRegion | undefined,
    ) => Effect.Effect<DisplayScreenshot, DisplayError>;
    /** A JPEG for the live view, at most `maxWidth` wide; null if unchanged since `after`. */
    readonly frame: (
      threadId: ThreadId,
      options: { readonly maxWidth?: number | undefined; readonly after?: string | undefined },
    ) => Effect.Effect<DisplayFrame | null, DisplayError>;
    /** Closes the display's windows, stops the apps started on it, and removes it. */
    readonly close: (threadId: ThreadId) => Effect.Effect<void, DisplayError>;
  }
>()("t3/display/DisplayService") {}

const HyprlandClient = Schema.Struct({
  address: Schema.String,
  title: Schema.String,
  class: Schema.String,
  at: Schema.Tuple([Schema.Number, Schema.Number]),
  size: Schema.Tuple([Schema.Number, Schema.Number]),
  workspace: Schema.Struct({ name: Schema.String }),
});
const HyprlandMonitor = Schema.Struct({
  name: Schema.String,
  x: Schema.Number,
  y: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
});
const decodeClients = Schema.decodeUnknownEffect(Schema.Array(HyprlandClient));
const decodeMonitors = Schema.decodeUnknownEffect(Schema.Array(HyprlandMonitor));
const isDisplayError = Schema.is(DisplayError);

/** Window events that change what a display shows. */
const WINDOW_EVENTS = new Set([
  "openwindow",
  "closewindow",
  "windowtitlev2",
  "movewindowv2",
  "changefloatingmode",
  "monitorremoved",
]);

// Chromium-family browsers and Firefox hand a launch to an already running instance, which
// would open the window on the user's screen. A profile of their own keeps them separate.
const CHROMIUM_LIKE =
  /^(chromium(-browser)?|google-chrome.*|brave(-browser)?|mast|microsoft-edge.*|vivaldi.*)$/;
const FIREFOX_LIKE = /^(firefox|librewolf|floorp|zen)$/;

const dispatchError = (detail: string, cause?: unknown) =>
  new DisplayError({ reason: "failed", detail, ...(cause === undefined ? {} : { cause }) });

interface OpenDisplay {
  readonly threadId: ThreadId;
  readonly name: string;
  width: number;
  height: number;
  readonly openedAt: string;
  windows: ReadonlyArray<DisplayWindow>;
  /** Owns the apps started on the display; closing it stops them. */
  readonly scope: Scope.Closeable;
}

const make = Effect.fn("DisplayService.make")(function* (
  // Where to find the Hyprland session; tests point it at a fake.
  env: NodeJS.ProcessEnv = process.env,
) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const hyprland = Hyprland.sessionFromEnv(env);
  const displays = new Map<ThreadId, OpenDisplay>();
  const lock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<DisplayState>();
  // Names carry a tag for this server's state directory, so a server only ever cleans up the
  // displays it made, not another T3 Code's on the same session.
  let tagHash = 0;
  for (const char of config.stateDir) tagHash = (tagHash * 31 + char.charCodeAt(0)) >>> 0;
  const namePrefix = `T3-${tagHash.toString(36).slice(-4)}-`;
  let watcher: Fiber.Fiber<unknown, unknown> | null = null;

  const toSession = (display: OpenDisplay): DisplaySession => ({
    threadId: display.threadId,
    name: display.name,
    width: display.width,
    height: display.height,
    openedAt: display.openedAt,
    windows: display.windows,
  });

  const unavailable = Effect.gen(function* () {
    if (!hyprland) return "T3 Code is not running inside a Hyprland session.";
    const plugins = yield* Hyprland.request(hyprland, "plugin list").pipe(
      Effect.orElseSucceed(() => ""),
    );
    return plugins.includes("t3-display")
      ? null
      : "Load the t3-display Hyprland plugin to give agents a display.";
  });

  const state: Effect.Effect<DisplayState> = Effect.gen(function* () {
    return {
      unavailable: yield* unavailable,
      sessions: Array.from(displays.values(), toSession),
    };
  });
  const publish = state.pipe(Effect.flatMap((next) => PubSub.publish(changes, next)));

  const requireHyprland = Effect.gen(function* () {
    const reason = yield* unavailable;
    if (reason !== null || !hyprland) {
      return yield* new DisplayError({
        reason: "unavailable",
        ...(reason ? { detail: reason } : {}),
      });
    }
    return hyprland;
  });

  const dispatch = Effect.fn("DisplayService.dispatch")(function* (command: string) {
    const session = yield* requireHyprland;
    const reply = yield* Hyprland.request(session, `dispatch ${command}`).pipe(
      Effect.mapError((cause) => dispatchError("Hyprland did not answer", cause)),
    );
    if (reply.trim() !== "ok") return yield* dispatchError(reply.trim());
  });

  const monitors = (session: Hyprland.HyprlandSession) =>
    Hyprland.requestJson(session, "monitors").pipe(
      Effect.flatMap(decodeMonitors),
      Effect.orElseSucceed(() => []),
    );

  // Re-reads which windows each display shows; display-relative positions.
  const refreshWindows = Effect.gen(function* () {
    if (!hyprland || displays.size === 0) return;
    const [clients, outputs] = yield* Effect.all([
      Hyprland.requestJson(hyprland, "clients").pipe(
        Effect.flatMap(decodeClients),
        Effect.orElseSucceed(() => []),
      ),
      monitors(hyprland),
    ]);
    for (const display of displays.values()) {
      const output = outputs.find((monitor) => monitor.name === display.name);
      display.windows = clients
        .filter((client) => client.workspace.name === display.name)
        .map((client) => ({
          address: client.address,
          title: client.title,
          appClass: client.class,
          x: Math.round(client.at[0] - (output?.x ?? 0)),
          y: Math.round(client.at[1] - (output?.y ?? 0)),
          width: Math.round(client.size[0]),
          height: Math.round(client.size[1]),
        }));
    }
    yield* publish;
  });

  // Follows Hyprland's window events while any display is open.
  const watchWindows = Effect.gen(function* () {
    if (watcher || !hyprland) return;
    watcher = yield* Hyprland.events(hyprland).pipe(
      Stream.filter((event) => WINDOW_EVENTS.has(event.name)),
      Stream.debounce(Duration.millis(150)),
      Stream.runForEach(() => refreshWindows),
      Effect.ignore,
      Effect.forkIn(serviceScope),
    );
  });
  const stopWatching = Effect.gen(function* () {
    if (watcher && displays.size === 0) {
      yield* Fiber.interrupt(watcher);
      watcher = null;
    }
  });

  const waitForOutput = Effect.fn("DisplayService.waitForOutput")(function* (
    name: string,
    size: DisplaySize | null,
  ) {
    const session = yield* requireHyprland;
    for (let attempt = 0; attempt < 40; attempt++) {
      const output = (yield* monitors(session)).find((monitor) => monitor.name === name);
      if (output && (!size || (output.width === size.width && output.height === size.height))) {
        return;
      }
      yield* Effect.sleep(Duration.millis(50));
    }
    return yield* dispatchError(`output ${name} did not come up`);
  });

  const requireDisplay = (threadId: ThreadId) =>
    Effect.suspend(() => {
      const display = displays.get(threadId);
      return display
        ? Effect.succeed(display)
        : Effect.fail(new DisplayError({ reason: "not-open" }));
    });

  const resizeLocked = Effect.fn("DisplayService.resizeLocked")(function* (
    display: OpenDisplay,
    size: DisplaySize,
  ) {
    if (display.width !== size.width || display.height !== size.height) {
      yield* dispatch(`t3display:resize ${display.name},${size.width}x${size.height}`);
      yield* waitForOutput(display.name, size);
      display.width = size.width;
      display.height = size.height;
      yield* refreshWindows;
    }
    return toSession(display);
  });

  const open = (threadId: ThreadId, size?: DisplaySize | undefined) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const existing = displays.get(threadId);
        if (existing) return yield* resizeLocked(existing, size ?? existing);
        const target = size ?? DISPLAY_DEFAULT_SIZE;
        // A fresh name every time: Hyprland remembers which workspaces belonged to a name.
        const slug = threadId.replace(/[^A-Za-z0-9]/g, "").slice(-8);
        const suffix = (yield* Random.nextIntBetween(0, 36 ** 4)).toString(36).padStart(4, "0");
        const name = `${namePrefix}${slug}-${suffix}`;
        yield* dispatch(`t3display:create ${name},${target.width}x${target.height}`);
        yield* waitForOutput(name, target);
        const display: OpenDisplay = {
          threadId,
          name,
          width: target.width,
          height: target.height,
          openedAt: DateTime.formatIso(yield* DateTime.now),
          windows: [],
          scope: yield* Scope.make(),
        };
        displays.set(threadId, display);
        yield* watchWindows;
        yield* publish;
        return toSession(display);
      }),
    );

  const resize = (threadId: ThreadId, size: DisplaySize) =>
    lock.withPermits(1)(
      requireDisplay(threadId).pipe(Effect.flatMap((d) => resizeLocked(d, size))),
    );

  const withProfile = (threadId: ThreadId, command: string, args: ReadonlyArray<string>) => {
    const app = path.basename(command);
    const profile = path.join(config.stateDir, "displays", threadId.replace(/[^\w-]/g, "_"), app);
    if (CHROMIUM_LIKE.test(app) && !args.some((arg) => arg.startsWith("--user-data-dir"))) {
      return [`--user-data-dir=${profile}`, ...args];
    }
    if (FIREFOX_LIKE.test(app) && !args.some((arg) => /^-(-)?(profile|P)$/.test(arg))) {
      return ["--profile", profile, "--no-remote", ...args];
    }
    return args;
  };

  const launch = Effect.fn("DisplayService.launch")(function* (
    threadId: ThreadId,
    input: { readonly command: string; readonly args: ReadonlyArray<string> },
  ) {
    const display = yield* requireDisplay(threadId);
    const args = withProfile(threadId, input.command, input.args);
    // Held on stdin until claimed, so the first window can't open before the claim lands.
    const child = yield* spawner
      .spawn(
        ChildProcess.make("sh", ["-c", 'read _; exec "$@"', "t3-display", input.command, ...args], {
          env: { T3_DISPLAY: display.name },
          extendEnv: true,
          detached: true,
          stdin: "pipe",
          stdout: "ignore",
          stderr: "ignore",
          forceKillAfter: "2 seconds",
        }),
      )
      .pipe(
        Scope.provide(display.scope),
        Effect.mapError((cause) => dispatchError(`could not start ${input.command}`, cause)),
        Effect.catchDefect((cause) =>
          Effect.fail(dispatchError(`could not start ${input.command}`, cause)),
        ),
      );
    const pid = Number(child.pid);
    yield* dispatch(`t3display:claim ${display.name},${pid}`).pipe(
      Effect.tapError(() => child.kill().pipe(Effect.ignore)),
    );
    yield* Stream.make(new TextEncoder().encode("\n")).pipe(
      Stream.run(child.stdin),
      Effect.mapError((cause) => dispatchError(`could not start ${input.command}`, cause)),
    );
    return { pid };
  });

  const inBounds = (display: OpenDisplay, x: number, y: number) =>
    x < display.width && y < display.height
      ? Effect.void
      : Effect.fail(
          new DisplayError({
            reason: "invalid",
            detail: `(${x}, ${y}) is outside the ${display.width}x${display.height} display`,
          }),
        );

  const act = Effect.fn("DisplayService.act")(function* (
    threadId: ThreadId,
    action: DisplayAction,
  ) {
    const display = yield* requireDisplay(threadId);
    const name = display.name;
    switch (action._tag) {
      case "click":
        yield* inBounds(display, action.x, action.y);
        return yield* dispatch(
          `t3display:click ${name},${Math.round(action.x)},${Math.round(action.y)},${action.button ?? "left"},${action.count ?? 1}`,
        );
      case "scroll":
        yield* inBounds(display, action.x, action.y);
        return yield* dispatch(
          `t3display:scroll ${name},${Math.round(action.x)},${Math.round(action.y)},${action.clicks}`,
        );
      case "drag":
        yield* inBounds(display, action.x, action.y);
        yield* inBounds(display, action.toX, action.toY);
        return yield* dispatch(
          `t3display:drag ${name},${[action.x, action.y, action.toX, action.toY].map(Math.round).join(",")}`,
        );
      case "type":
        return yield* dispatch(`t3display:type ${name},${action.text}`);
      case "key": {
        const modifiers = (action.modifiers ?? []).map((m) => m.toUpperCase()).join(" ");
        return yield* dispatch(`t3display:key ${name},${modifiers},${action.key}`);
      }
    }
  });

  // grim -g takes global layout coordinates; clip the region to the display first.
  const regionArea = Effect.fn("DisplayService.regionArea")(function* (
    display: OpenDisplay,
    region: DisplayRegion,
  ) {
    const session = yield* requireHyprland;
    const output = (yield* monitors(session)).find((monitor) => monitor.name === display.name);
    const x = Math.min(Math.max(0, Math.round(region.x)), display.width - 1);
    const y = Math.min(Math.max(0, Math.round(region.y)), display.height - 1);
    const width = Math.max(1, Math.min(Math.round(region.width), display.width - x));
    const height = Math.max(1, Math.min(Math.round(region.height), display.height - y));
    if (!output) return yield* dispatchError(`output ${display.name} is gone`);
    return {
      width,
      height,
      geometry: `${output.x + x},${output.y + y} ${width}x${height}`,
    };
  });

  const screenshot = Effect.fn("DisplayService.screenshot")(function* (
    threadId: ThreadId,
    format: "png" | "jpeg",
    region?: DisplayRegion | undefined,
  ) {
    const display = yield* requireDisplay(threadId);
    const area = region ? yield* regionArea(display, region) : null;
    const target = area ? ["-g", area.geometry] : ["-o", display.name];
    const bytes = yield* grim([
      ...target,
      ...(format === "png" ? [] : ["-t", "jpeg", "-q", "75"]),
      "-",
    ]);
    return {
      bytes,
      mimeType: format === "png" ? ("image/png" as const) : ("image/jpeg" as const),
      width: area?.width ?? display.width,
      height: area?.height ?? display.height,
    };
  });

  // The live view polls; a frame younger than this is shared with every viewer.
  const FRAME_REUSE = Duration.millis(200);
  const frames = new Map<ThreadId, DisplayFrameCache>();
  let frameCount = 0;

  const frame = Effect.fn("DisplayService.frame")(function* (
    threadId: ThreadId,
    options: { readonly maxWidth?: number | undefined; readonly after?: string | undefined },
  ) {
    const display = yield* requireDisplay(threadId);
    const scale = Math.min(1, (options.maxWidth ?? display.width) / display.width);
    const width = Math.round(display.width * scale);
    const height = Math.round(display.height * scale);
    const now = yield* Clock.currentTimeMillis;
    let cached = frames.get(threadId);
    if (
      !cached ||
      cached.width !== width ||
      cached.height !== height ||
      now - cached.at > Duration.toMillis(FRAME_REUSE)
    ) {
      const bytes = yield* grim([
        "-o",
        display.name,
        "-s",
        String(scale),
        "-t",
        "jpeg",
        "-q",
        "70",
        "-",
      ]);
      // An unchanged screen encodes to the same bytes, so the viewer can skip it.
      const unchanged =
        cached?.width === width &&
        cached.height === height &&
        Buffer.compare(cached.bytes, bytes) === 0;
      cached = {
        width,
        height,
        at: now,
        bytes,
        etag: unchanged && cached ? cached.etag : `${display.name}:${++frameCount}`,
      };
      frames.set(threadId, cached);
    }
    return options.after === cached.etag
      ? null
      : { etag: cached.etag, bytes: cached.bytes, width: cached.width, height: cached.height };
  });

  const grim = Effect.fn("DisplayService.grim")(function* (args: ReadonlyArray<string>) {
    const bytes = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("grim", args, { stdin: "ignore", stdout: "pipe", stderr: "ignore" }),
        );
        const chunks = yield* Stream.runCollect(child.stdout);
        const code = yield* child.exitCode;
        if (code !== 0) return yield* dispatchError(`grim exited with ${code}`);
        return Buffer.concat(Array.from(chunks));
      }),
    ).pipe(
      Effect.mapError((cause) =>
        isDisplayError(cause)
          ? cause
          : dispatchError("could not capture the display (is grim installed?)", cause),
      ),
      Effect.catchDefect((cause) =>
        Effect.fail(dispatchError("could not capture the display (is grim installed?)", cause)),
      ),
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(dispatchError("capturing the display timed out")),
      }),
    );
    return new Uint8Array(bytes);
  });

  const waitForNoWindows = Effect.fn("DisplayService.waitForNoWindows")(function* (
    display: OpenDisplay,
    attempts: number,
  ) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      yield* refreshWindows;
      if (display.windows.length === 0) return true;
      yield* Effect.sleep(Duration.millis(100));
    }
    return false;
  });

  const closeLocked = Effect.fn("DisplayService.closeLocked")(function* (display: OpenDisplay) {
    yield* refreshWindows;
    for (const window of display.windows) {
      yield* dispatch(`closewindow address:${window.address}`).pipe(Effect.ignore);
    }
    if (!(yield* waitForNoWindows(display, 30))) {
      // Apps that ignore a polite close, then any window from a process we didn't start.
      yield* Scope.close(display.scope, Exit.void);
      if (!(yield* waitForNoWindows(display, 30))) {
        for (const window of display.windows) {
          yield* dispatch(`killwindow address:${window.address}`).pipe(Effect.ignore);
        }
        yield* waitForNoWindows(display, 30);
      }
    }
    yield* Scope.close(display.scope, Exit.void);
    yield* dispatch(`t3display:remove ${display.name}`);
    displays.delete(display.threadId);
    frames.delete(display.threadId);
    yield* stopWatching;
    yield* publish;
  });

  const close = (threadId: ThreadId) =>
    lock.withPermits(1)(requireDisplay(threadId).pipe(Effect.flatMap(closeLocked)));

  // A server that crashed couldn't remove its displays. Its next start removes them, windows
  // first: Hyprland moves whatever is left on a removed output onto the user's screen.
  const removeOrphans = Effect.gen(function* () {
    const session = yield* requireHyprland;
    const clientsOn = (name: string) =>
      Hyprland.requestJson(session, "clients").pipe(
        Effect.flatMap(decodeClients),
        Effect.orElseSucceed(() => []),
        Effect.map((clients) => clients.filter((client) => client.workspace.name === name)),
      );
    const orphans = (yield* monitors(session)).filter((output) =>
      output.name.startsWith(namePrefix),
    );
    for (const output of orphans) {
      for (const verb of ["closewindow", "killwindow"]) {
        const windows = yield* clientsOn(output.name);
        for (const window of windows) {
          yield* dispatch(`${verb} address:${window.address}`).pipe(Effect.ignore);
        }
        for (
          let attempt = 0;
          attempt < 30 && (yield* clientsOn(output.name)).length > 0;
          attempt++
        ) {
          yield* Effect.sleep(Duration.millis(100));
        }
      }
      yield* dispatch(`t3display:remove ${output.name}`);
    }
  });
  yield* removeOrphans.pipe(Effect.ignore, Effect.forkIn(serviceScope));

  // Displays must not outlive the server: leftover outputs would sit in the user's session.
  yield* Effect.addFinalizer(() =>
    lock.withPermits(1)(
      Effect.forEach(
        Array.from(displays.values()),
        (display) => closeLocked(display).pipe(Effect.ignore),
        {
          discard: true,
        },
      ),
    ),
  );

  return DisplayService.of({
    state,
    subscribe: Stream.unwrap(
      Effect.map(PubSub.subscribe(changes), (subscription) =>
        Stream.concat(Stream.fromEffect(state), Stream.fromSubscription(subscription)),
      ),
    ),
    session: Effect.fn("DisplayService.session")(function* (threadId: ThreadId) {
      return yield* Effect.sync(() => {
        const display = displays.get(threadId);
        return display ? toSession(display) : null;
      });
    }),
    open,
    resize,
    launch,
    act,
    screenshot,
    frame,
    close,
  });
});

/**
 * Whether agent display tools are offered to threads. Off unless the server runs inside a
 * Hyprland session; tests and other hosts keep the default.
 */
export class DisplayToolsAvailable extends Context.Reference<boolean>(
  "t3/display/DisplayToolsAvailable",
  { defaultValue: () => false },
) {}

export const layerToolsAvailable = Layer.succeed(
  DisplayToolsAvailable,
  Hyprland.sessionFromEnv(process.env) !== null,
);

export const layer = Layer.effect(DisplayService, make());
export const layerWithEnv = (env: NodeJS.ProcessEnv) => Layer.effect(DisplayService, make(env));
