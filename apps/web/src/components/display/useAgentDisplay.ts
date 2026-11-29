import type { ScopedThreadRef } from "@t3tools/contracts";
import { useEffect } from "react";

import { useRightPanelStore } from "~/rightPanelStore";

import { useThreadDisplay } from "./DisplayPanel";

// Each display is revealed once; closing the tab is respected until the agent opens a new one.
const revealed = new Set<string>();

/**
 * Opens the Agent display tab when an agent in this thread opens a display, and says whether
 * the environment can host one at all.
 */
export function useAgentDisplay(threadRef: ScopedThreadRef) {
  const { environmentId, threadId } = threadRef;
  const { state, session } = useThreadDisplay(environmentId, threadId);
  const name = session?.name ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reacts to a display the server opened
  useEffect(() => {
    if (name === null || revealed.has(name)) return;
    revealed.add(name);
    useRightPanelStore.getState().revealDisplay({ environmentId, threadId });
  }, [name, environmentId, threadId]);
  return {
    hostable: state._tag === "Success" && (state.value.unavailable === null || session !== null),
  };
}
