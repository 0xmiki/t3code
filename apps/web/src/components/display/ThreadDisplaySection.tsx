import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { useRightPanelStore } from "~/rightPanelStore";

import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import { useThreadDisplay } from "./DisplayPanel";
import { useDisplayFrame } from "./useDisplayFrame";

/** Thread details: a thumbnail of the agent's display while the thread has one. */
export function ThreadDisplaySection(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const { session } = useThreadDisplay(props.environmentId, props.threadId);
  const frame = useDisplayFrame({
    environmentId: props.environmentId,
    threadId: props.threadId,
    maxWidth: 320,
    intervalMs: 1_000,
    enabled: session !== null,
  });
  if (session === null) return null;
  const open = () =>
    useRightPanelStore
      .getState()
      .open({ environmentId: props.environmentId, threadId: props.threadId }, "display");
  return (
    <ThreadDetailsSection headingId="thread-details-display-heading" title={gt("Agent display")}>
      <button
        type="button"
        onClick={open}
        className="block w-full rounded-sm border bg-muted/40 text-left"
        aria-label={gt("Watch the agent's display")}
      >
        {frame === null ? (
          <span className="block aspect-video" />
        ) : (
          <img
            src={frame.src}
            width={frame.width}
            height={frame.height}
            alt=""
            className="block h-auto w-full rounded-sm"
            draggable={false}
          />
        )}
      </button>
      <p className="mt-1 text-muted-foreground text-xs">
        {gt("{width}×{height} · {count, plural, one {# window} other {# windows}}", {
          width: session.width,
          height: session.height,
          count: session.windows.length,
        })}
      </p>
    </ThreadDetailsSection>
  );
}
