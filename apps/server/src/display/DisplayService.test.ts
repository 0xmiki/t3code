import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../config.ts";
import * as DisplayService from "./DisplayService.ts";

const threadId = ThreadId.make("thread-display-1");

interface FakeOutput {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Answers Hyprland's command socket the way the t3-display plugin would, and logs commands. */
const fakeHyprland = Effect.fn("fakeHyprland")(function* (runtimeDir: string) {
  const path = yield* Path.Path;
  const socketDir = path.join(runtimeDir, "hypr", "fake");
  yield* (yield* FileSystem.FileSystem).makeDirectory(socketDir, { recursive: true });
  const commandSocket = path.join(socketDir, ".socket.sock");
  const eventSocket = path.join(socketDir, ".socket2.sock");
  return yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const commands: Array<string> = [];
      const outputs: Array<FakeOutput> = [{ name: "eDP-1", x: 0, y: 0, width: 1920, height: 1080 }];
      const claims = new Map<number, string>();
      let reportLaunch: (display: string) => void = () => undefined;
      const launched = new Promise<string>((resolve) => (reportLaunch = resolve));
      const removed = new Set<string>();
      const removalWaiters = new Map<string, () => void>();
      const removal = (name: string) =>
        new Promise<string>((resolve) =>
          removed.has(name) ? resolve(name) : removalWaiters.set(name, () => resolve(name)),
        );
      const reply = (command: string): string => {
        commands.push(command);
        if (command.startsWith("launched ")) reportLaunch(command.slice("launched ".length));
        if (command === "plugin list") return "Plugin t3-display by T3 Code:\n";
        if (command === "j/monitors") return JSON.stringify(outputs);
        if (command === "j/clients") return "[]";
        const [, verb = "", name = "", args = ""] =
          /^dispatch t3display:(\w+) ([^,]+),?(.*)$/.exec(command) ?? [];
        if (verb === "create") {
          const [width, height] = args.split("x").map(Number);
          outputs.push({ name, x: 11920, y: 0, width: width ?? 0, height: height ?? 0 });
        } else if (verb === "resize") {
          const output = outputs.find((candidate) => candidate.name === name);
          const [width, height] = args.split("x").map(Number);
          if (output) Object.assign(output, { width, height });
        } else if (verb === "remove") {
          removed.add(name);
          removalWaiters.get(name)?.();
          outputs.splice(
            outputs.findIndex((candidate) => candidate.name === name),
            1,
          );
        } else if (verb === "claim") {
          claims.set(Number(args), name);
        }
        return "ok";
      };
      const server = NodeNet.createServer((socket) =>
        socket.on("data", (data) => socket.end(reply(data.toString("utf8")))),
      );
      const events = NodeNet.createServer(() => undefined);
      await new Promise<void>((resolve) => server.listen(commandSocket, resolve));
      await new Promise<void>((resolve) => events.listen(eventSocket, resolve));
      return {
        commands,
        outputs,
        claims,
        launched,
        removal,
        socket: commandSocket,
        server,
        events,
      };
    }),
    ({ server, events }) =>
      Effect.sync(() => {
        server.close();
        events.close();
      }),
  );
});

const withDisplays = <A, E>(
  env: (runtimeDir: string) => NodeJS.ProcessEnv,
  body: (input: {
    readonly runtimeDir: string;
  }) => Effect.Effect<A, E, DisplayService.DisplayService>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-display-" });
    const config = ServerConfig.layerTest(process.cwd(), runtimeDir);
    return yield* body({ runtimeDir }).pipe(
      Effect.provide(DisplayService.layerWithEnv(env(runtimeDir)).pipe(Layer.provide(config))),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("DisplayService", () => {
  it.effect("reports why displays are unavailable outside Hyprland", () =>
    withDisplays(
      () => ({}),
      () =>
        Effect.gen(function* () {
          const displays = yield* DisplayService.DisplayService;
          assert.match((yield* displays.state).unavailable ?? "", /Hyprland session/);
          const error = yield* Effect.flip(displays.open(threadId));
          assert.strictEqual(error.reason, "unavailable");
        }),
    ),
  );

  // Live: a real subprocess is launched.
  it.live("opens, launches claimed apps, acts, and closes through the plugin", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-display-run-" });
      const hyprland = yield* fakeHyprland(runtimeDir);
      const env = { XDG_RUNTIME_DIR: runtimeDir, HYPRLAND_INSTANCE_SIGNATURE: "fake" };
      yield* withDisplays(
        () => env,
        () =>
          Effect.gen(function* () {
            const displays = yield* DisplayService.DisplayService;
            assert.isNull((yield* displays.state).unavailable);

            const session = yield* displays.open(threadId, { width: 1024, height: 768 });
            assert.match(session.name, /^T3-[a-z0-9]+-[A-Za-z0-9]+-[a-z0-9]+$/);
            assert.deepStrictEqual([session.width, session.height], [1024, 768]);
            assert.include(hyprland.commands, `dispatch t3display:create ${session.name},1024x768`);
            assert.strictEqual((yield* displays.open(threadId)).name, session.name);

            // The app is claimed before it runs, then reports the display it was given.
            const { pid } = yield* displays.launch(threadId, {
              command: process.execPath,
              args: [
                "-e",
                'require("node:net").createConnection(process.argv[1]).end("launched " + process.env.T3_DISPLAY)',
                hyprland.socket,
              ],
            });
            assert.strictEqual(hyprland.claims.get(pid), session.name);
            assert.strictEqual(yield* Effect.promise(() => hyprland.launched), session.name);

            yield* displays.act(threadId, { _tag: "click", x: 10, y: 20, button: "right" });
            yield* displays.act(threadId, { _tag: "key", key: "t", modifiers: ["ctrl", "shift"] });
            assert.include(
              hyprland.commands,
              `dispatch t3display:click ${session.name},10,20,right,1`,
            );
            assert.include(
              hyprland.commands,
              `dispatch t3display:key ${session.name},CTRL SHIFT,t`,
            );
            const outside = yield* Effect.flip(
              displays.act(threadId, { _tag: "click", x: 1024, y: 0 }),
            );
            assert.strictEqual(outside.reason, "invalid");

            const resized = yield* displays.resize(threadId, { width: 1600, height: 900 });
            assert.deepStrictEqual([resized.width, resized.height], [1600, 900]);

            yield* displays.close(threadId);
            assert.include(hyprland.commands, `dispatch t3display:remove ${session.name}`);
            assert.deepStrictEqual((yield* displays.state).sessions, []);
            assert.strictEqual(
              (yield* Effect.flip(displays.act(threadId, { _tag: "type", text: "x" }))).reason,
              "not-open",
            );
          }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("DisplayService after a crash", () => {
  // Live: the cleanup runs in a forked fiber that talks to a socket.
  it.live("removes the displays a crashed server left, and only its own", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const runtimeDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-display-orphan-" });
      const hyprland = yield* fakeHyprland(runtimeDir);
      hyprland.outputs.push({
        name: "T3-zzzz-other-ab12",
        x: 30000,
        y: 0,
        width: 800,
        height: 600,
      });
      const layer = DisplayService.layerWithEnv({
        XDG_RUNTIME_DIR: runtimeDir,
        HYPRLAND_INSTANCE_SIGNATURE: "fake",
      }).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), runtimeDir)));

      // The first server never shuts down: its scope is never closed.
      const crashed = yield* Layer.buildWithScope(layer, yield* Scope.make());
      const { name } = yield* Context.get(crashed, DisplayService.DisplayService).open(threadId);

      // The next server on the same state directory removes what it left.
      yield* Layer.build(layer);
      assert.strictEqual(yield* Effect.promise(() => hyprland.removal(name)), name);
      assert.notInclude(hyprland.commands, "dispatch t3display:remove T3-zzzz-other-ab12");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
