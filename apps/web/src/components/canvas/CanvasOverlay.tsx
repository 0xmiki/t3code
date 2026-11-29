import {
  type CanvasEditor,
  type EditorSnapshot,
  HANDLES,
  handlePosition,
} from "@t3tools/canvas/editor";
import { useGT } from "gt-react";
import { useLayoutEffect, useRef } from "react";

import { canvasPointerInput } from "./canvasInput";

/**
 * Selection, hover and drop outlines, resize handles, artboard labels, and the label editor.
 * Boxes come from the drawn DOM, so this positions its elements imperatively after each render
 * instead of measuring into state, which would cost a second render per pointer move.
 */
export function CanvasOverlay(props: {
  readonly editor: CanvasEditor;
  readonly snapshot: EditorSnapshot;
}) {
  const gt = useGT();
  const { editor, snapshot } = props;
  const rootRef = useRef<HTMLDivElement>(null);
  const editingLabel = snapshot.editing?.kind === "label" ? snapshot.editing : null;
  const showHandles =
    snapshot.gesture === "none" &&
    snapshot.editing === null &&
    snapshot.selection.size > 0 &&
    editor.canResize();
  const artboards = snapshot.nodes.filter((node) => node.type === "frame");
  const hover =
    snapshot.hover !== null && !snapshot.selection.has(snapshot.hover) ? snapshot.hover : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- positions overlay elements from the DOM boxes the canvas just drew; runs after every render because any change can move them
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const { zoom } = snapshot.viewport;
    const place = (
      element: HTMLElement,
      box: { x: number; y: number; width: number; height: number } | null,
    ) => {
      if (box === null) {
        element.style.display = "none";
        return;
      }
      const corner = editor.toScreen(box);
      element.style.display = "";
      element.style.transform = `translate(${corner.x}px, ${corner.y}px)`;
      element.style.width = `${box.width * zoom}px`;
      element.style.height = `${box.height * zoom}px`;
    };
    for (const element of root.querySelectorAll<HTMLElement>("[data-overlay-box]")) {
      place(element, editor.boxOf(element.dataset.overlayBox ?? ""));
    }
    for (const element of root.querySelectorAll<HTMLElement>("[data-overlay-label]")) {
      const box = editor.boxOf(element.dataset.overlayLabel ?? "");
      if (box === null) {
        element.style.display = "none";
        continue;
      }
      const corner = editor.toScreen(box);
      element.style.display = "";
      element.style.transform = `translate(${corner.x}px, ${corner.y - 20}px)`;
      element.style.maxWidth = `${Math.max(24, box.width * zoom)}px`;
    }
    const selection = editor.selectionBox();
    for (const element of root.querySelectorAll<HTMLElement>("[data-overlay-handle]")) {
      const handle = element.dataset.overlayHandle as (typeof HANDLES)[number];
      if (selection === null) {
        element.style.display = "none";
        continue;
      }
      const point = editor.toScreen(handlePosition(selection, handle));
      element.style.display = "";
      element.style.transform = `translate(${point.x - 4}px, ${point.y - 4}px)`;
    }
  });

  return (
    <div ref={rootRef} className="pointer-events-none absolute inset-0 overflow-hidden">
      {artboards.map((node) => (
        <div
          key={`label:${node.id}`}
          data-overlay-label={node.id}
          className={`pointer-events-auto absolute top-0 left-0 cursor-default truncate text-xs select-none ${
            snapshot.selection.has(node.id) ? "text-primary" : "text-muted-foreground"
          }`}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            const surface = event.currentTarget.closest<HTMLElement>("[data-canvas-surface]");
            surface?.setPointerCapture(event.pointerId);
            surface?.focus();
            if (surface) editor.pointerDownOn(node.id, canvasPointerInput(event, surface));
          }}
        >
          {node.name || gt("Frame")}
        </div>
      ))}
      {hover ? (
        <div
          key={`hover:${hover}`}
          data-overlay-box={hover}
          className="absolute top-0 left-0 border border-primary/60"
        />
      ) : null}
      {snapshot.dropTarget ? (
        <div
          key={`drop:${snapshot.dropTarget}`}
          data-overlay-box={snapshot.dropTarget}
          className="absolute top-0 left-0 border-2 border-primary border-dashed"
        />
      ) : null}
      {[...snapshot.selection].map((id) => (
        <div
          key={`selected:${id}`}
          data-overlay-box={id}
          className="absolute top-0 left-0 border border-primary"
        />
      ))}
      {showHandles
        ? HANDLES.map((handle) => (
            <div
              key={`handle:${handle}`}
              data-overlay-handle={handle}
              className="absolute top-0 left-0 size-2 rounded-xs border border-primary bg-background"
            />
          ))
        : null}
      {snapshot.marquee ? (
        <div
          className="absolute top-0 left-0 border border-primary/60 bg-primary/8"
          style={{
            transform: `translate(${(snapshot.marquee.x - snapshot.viewport.x) * snapshot.viewport.zoom}px, ${(snapshot.marquee.y - snapshot.viewport.y) * snapshot.viewport.zoom}px)`,
            width: snapshot.marquee.width * snapshot.viewport.zoom,
            height: snapshot.marquee.height * snapshot.viewport.zoom,
          }}
        />
      ) : null}
      {editingLabel ? (
        <textarea
          key={`label-editor:${editingLabel.id}`}
          data-overlay-box={editingLabel.id}
          ref={(element) => element?.focus()}
          aria-label={gt("Shape label")}
          value={editingLabel.text}
          spellCheck={false}
          className="pointer-events-auto absolute top-0 left-0 resize-none border-0 bg-transparent p-2 text-center text-foreground outline-none"
          onChange={(event) => editor.updateEditingText(event.target.value)}
          onBlur={() => editor.finishEditing()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (
              event.key === "Escape" ||
              (event.key === "Enter" && (event.metaKey || event.ctrlKey))
            ) {
              event.preventDefault();
              // Focusing the canvas commits through blur and keeps its shortcuts working.
              event.currentTarget.closest<HTMLElement>('[role="application"]')?.focus();
            }
          }}
        />
      ) : null}
    </div>
  );
}
