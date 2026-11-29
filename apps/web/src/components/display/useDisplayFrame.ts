import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";

import { displayCommands } from "./displayState";

export interface DisplayFrameImage {
  readonly src: string;
  readonly width: number;
  readonly height: number;
}

/**
 * Polls the display's picture while `enabled` and the page is visible. The server answers an
 * unchanged picture with no frame, so a still display costs a tiny request per interval.
 */
export function useDisplayFrame(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly maxWidth: number;
  readonly intervalMs: number;
  readonly enabled: boolean;
}): DisplayFrameImage | null {
  const { environmentId, threadId, maxWidth, intervalMs, enabled } = input;
  const [frame, setFrame] = useState<DisplayFrameImage | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls frames from the server's display
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let etag: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        const result = await runAtomCommand(
          appAtomRegistry,
          displayCommands.frame,
          {
            environmentId,
            input: { threadId, maxWidth, ...(etag === undefined ? {} : { after: etag }) },
          },
          { reportFailure: false },
        );
        if (stopped) return;
        const next = result._tag === "Success" ? result.value.frame : null;
        if (next !== null) {
          etag = next.etag;
          setFrame({
            src: `data:image/jpeg;base64,${next.data}`,
            width: next.width,
            height: next.height,
          });
        }
      }
      timer = setTimeout(poll, intervalMs);
    };
    void poll();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [environmentId, threadId, maxWidth, intervalMs, enabled]);

  return enabled ? frame : null;
}
