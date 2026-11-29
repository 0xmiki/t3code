import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { DisplaySession, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { displayCommands, displayState } from "./displayState";
import { useDisplayFrame } from "./useDisplayFrame";

/** The thread's agent display, or null while it has none. */
export function useThreadDisplay(environmentId: EnvironmentId, threadId: ThreadId) {
  const state = useAtomValue(displayState({ environmentId, input: {} }));
  if (state._tag !== "Success") return { state, session: null };
  return {
    state,
    session: state.value.sessions.find((session) => session.threadId === threadId) ?? null,
  };
}

async function closeDisplay(
  gt: ReturnType<typeof useGT>,
  environmentId: EnvironmentId,
  threadId: ThreadId,
) {
  const confirmed =
    (await requestConfirmDialog(gt("Close the agent's display?\nThe apps on it quit."), {
      variant: "destructive",
    })) ?? true;
  if (!confirmed) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    displayCommands.close,
    { environmentId, input: { threadId } },
    { reportFailure: false },
  );
  if (result._tag === "Failure") {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt("Could not close the display."),
      description: error instanceof Error ? error.message : null,
    });
  }
}

function LiveDisplay(props: {
  readonly environmentId: EnvironmentId;
  readonly session: DisplaySession;
}) {
  const gt = useGT();
  const frame = useDisplayFrame({
    environmentId: props.environmentId,
    threadId: props.session.threadId,
    maxWidth: 1600,
    intervalMs: 300,
    enabled: true,
  });
  return frame === null ? (
    <p className="text-muted-foreground text-sm">
      <T>Waiting for the first frame…</T>
    </p>
  ) : (
    <img
      src={frame.src}
      width={frame.width}
      height={frame.height}
      alt={gt("The agent's display")}
      className="max-h-full max-w-full rounded-sm border object-contain"
      draggable={false}
    />
  );
}

/** Right panel surface: the agent's display, live and watch-only. */
export default function DisplayPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const { state, session } = useThreadDisplay(props.environmentId, props.threadId);

  if (state._tag === "Failure") {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-muted-foreground text-sm">
        <T>Agent displays are unavailable. Update this environment's T3 Code server to use them.</T>
      </div>
    );
  }
  if (session === null) {
    const unavailable = state._tag === "Success" ? state.value.unavailable : null;
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-muted-foreground text-sm">
        <p>
          <T>When an agent in this thread opens a display, you can watch it here.</T>
        </p>
        {unavailable === null ? null : <p>{unavailable}</p>}
      </div>
    );
  }
  const windows = session.windows.length;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {gt("{width}×{height} · {count, plural, one {# window} other {# windows}}", {
            width: session.width,
            height: session.height,
            count: windows,
          })}
        </span>
        <Button
          size="sm"
          variant="outline"
          onClick={() => void closeDisplay(gt, props.environmentId, props.threadId)}
        >
          <T>Close display</T>
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/40 p-3">
        <LiveDisplay environmentId={props.environmentId} session={session} />
      </div>
      {windows > 0 ? (
        <ul className="m-0 max-h-24 list-none overflow-y-auto border-t px-3 py-2 text-muted-foreground text-xs">
          {session.windows.map((window) => (
            <li key={window.address} className="truncate">
              {window.title || window.appClass}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
