/**
 * Hyprland's IPC sockets: `.socket.sock` answers one command per connection, `.socket2.sock`
 * streams `event>>data` lines. The server reaches them only when it runs inside a Hyprland
 * session (the desktop app or `t3` started from one).
 */
import * as NodeNet from "node:net";

import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export class HyprlandIpcError extends Schema.TaggedError<HyprlandIpcError>()("HyprlandIpcError", {
  command: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Hyprland did not answer "${this.command}"`;
  }
}

export interface HyprlandSession {
  readonly socketDir: string;
}

export const sessionFromEnv = (env: NodeJS.ProcessEnv): HyprlandSession | null => {
  const signature = env.HYPRLAND_INSTANCE_SIGNATURE;
  const runtimeDir = env.XDG_RUNTIME_DIR;
  if (!signature || !runtimeDir || signature.includes("/")) return null;
  return { socketDir: `${runtimeDir}/hypr/${signature}` };
};

const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

export const request = (session: HyprlandSession, command: string) =>
  Effect.callback<string, HyprlandIpcError>((resume) => {
    const chunks: Array<Buffer> = [];
    let size = 0;
    const socket = NodeNet.createConnection(`${session.socketDir}/.socket.sock`);
    socket.on("connect", () => socket.end(command));
    socket.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_RESPONSE_BYTES) {
        socket.destroy();
        resume(Effect.fail(new HyprlandIpcError({ command, cause: "response too large" })));
        return;
      }
      chunks.push(chunk);
    });
    socket.on("end", () => resume(Effect.succeed(Buffer.concat(chunks).toString("utf8"))));
    socket.on("error", (cause) => resume(Effect.fail(new HyprlandIpcError({ command, cause }))));
    return Effect.sync(() => socket.destroy());
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(new HyprlandIpcError({ command, cause: "timed out" })),
    }),
  );

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export const requestJson = (session: HyprlandSession, command: string) =>
  request(session, `j/${command}`).pipe(
    Effect.flatMap((text) =>
      decodeJson(text).pipe(Effect.mapError((cause) => new HyprlandIpcError({ command, cause }))),
    ),
  );

export interface HyprlandEvent {
  readonly name: string;
  readonly data: string;
}

/** Hyprland's event stream; ends if Hyprland closes it. */
export const events = (session: HyprlandSession) =>
  Stream.callback<HyprlandEvent, HyprlandIpcError>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let pending = "";
          const socket = NodeNet.createConnection(`${session.socketDir}/.socket2.sock`);
          socket.setEncoding("utf8");
          socket.on("data", (chunk: string) => {
            const lines = (pending + chunk).split("\n");
            pending = lines.pop() ?? "";
            for (const line of lines) {
              const separator = line.indexOf(">>");
              if (separator > 0) {
                Queue.offerUnsafe(queue, {
                  name: line.slice(0, separator),
                  data: line.slice(separator + 2),
                });
              }
            }
          });
          socket.on("error", (cause) =>
            Queue.failCauseUnsafe(
              queue,
              Cause.fail(new HyprlandIpcError({ command: "events", cause })),
            ),
          );
          socket.on("close", () => Queue.endUnsafe(queue));
          return socket;
        }),
        (socket) => Effect.sync(() => socket.destroy()),
      ),
    { bufferSize: 256, strategy: "sliding" },
  );
