import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { DISPLAY_WS_METHODS } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../../connection/runtime";

/** The environment's agent displays, and why there are none when it can't host them. */
export const displayState = createEnvironmentRpcSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "environment-data:display:state",
  tag: DISPLAY_WS_METHODS.subscribe,
  idleTtlMs: 30_000,
});

export const displayCommands = {
  frame: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:display:frame",
    tag: DISPLAY_WS_METHODS.frame,
  }),
  close: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "environment-command:display:close",
    tag: DISPLAY_WS_METHODS.close,
  }),
};
