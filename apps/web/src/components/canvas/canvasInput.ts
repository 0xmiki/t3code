import type { PointerInput } from "@t3tools/canvas/editor";

/** A mouse or pointer event relative to the canvas surface element. */
export function canvasPointerInput(
  event: Pick<
    MouseEvent,
    "clientX" | "clientY" | "button" | "shiftKey" | "altKey" | "metaKey" | "ctrlKey"
  >,
  surface: Element,
): PointerInput {
  const rect = surface.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
    button: event.button,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaOrCtrl: event.metaKey || event.ctrlKey,
  };
}
