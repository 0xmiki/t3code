import { RegistryContext } from "@effect/atom-react";
import { CanvasEditor, type EditorSnapshot } from "@t3tools/canvas/editor";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CanvasId, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowUpRight,
  Circle,
  Frame,
  Hand,
  ImagePlus,
  Maximize,
  Minus,
  MousePointer2,
  PanelRight,
  Pencil,
  Redo2,
  Square,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { m } from "~/i18n/messages";
import { observeResize } from "~/lib/observeResize";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { imageFileToSrc } from "./canvasImage";
import { canvasPointerInput } from "./canvasInput";
import { domLayout } from "./canvasLayout";
import { CanvasOverlay } from "./CanvasOverlay";
import { CanvasProperties } from "./CanvasProperties";
import { CanvasNodeView } from "./canvasRender";
import { canvasCommands, canvasEvents } from "./canvasState";

interface CanvasTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly canvasId: CanvasId;
}

const CLIPBOARD_MIME = "application/x-t3-canvas+json";

const viewportKey = (target: CanvasTarget) =>
  `t3code:canvas-viewport:v1:${target.environmentId}:${target.projectId}:${target.canvasId}`;

function readViewport(target: CanvasTarget) {
  try {
    const raw = localStorage.getItem(viewportKey(target));
    if (raw === null) return null;
    const value = JSON.parse(raw) as { x?: unknown; y?: unknown; zoom?: unknown };
    return typeof value.x === "number" &&
      typeof value.y === "number" &&
      typeof value.zoom === "number"
      ? { x: value.x, y: value.y, zoom: value.zoom }
      : null;
  } catch {
    return null;
  }
}

function createEditor(target: CanvasTarget): CanvasEditor {
  return new CanvasEditor({
    viewport: readViewport(target),
    onError: () =>
      toastManager.add({ type: "error", title: m(msg("A canvas change could not be saved.")) }),
    transport: {
      edit: async (batchId, ops) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          canvasCommands.edit,
          {
            environmentId: target.environmentId,
            input: { projectId: target.projectId, canvasId: target.canvasId, batchId, ops },
          },
          { reportFailure: false },
        );
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return result.value;
      },
    },
  });
}

const TOOLS = [
  {
    tool: "select",
    key: "V",
    icon: MousePointer2,
    label: msg("Select", { $context: "canvas tool" }),
  },
  { tool: "hand", key: "H", icon: Hand, label: msg("Pan", { $context: "canvas tool" }) },
  { tool: "frame", key: "F", icon: Frame, label: msg("Frame", { $context: "canvas tool" }) },
  { tool: "text", key: "T", icon: Type, label: msg("Text", { $context: "canvas tool" }) },
  { tool: "rect", key: "R", icon: Square, label: msg("Rectangle") },
  { tool: "ellipse", key: "O", icon: Circle, label: msg("Ellipse") },
  { tool: "line", key: "L", icon: Minus, label: msg("Line", { $context: "canvas tool" }) },
  { tool: "arrow", key: "A", icon: ArrowUpRight, label: msg("Arrow", { $context: "canvas tool" }) },
  { tool: "draw", key: "P", icon: Pencil, label: msg("Pen", { $context: "canvas tool" }) },
] as const;

const RESIZE_CURSORS = {
  n: "cursor-ns-resize",
  s: "cursor-ns-resize",
  e: "cursor-ew-resize",
  w: "cursor-ew-resize",
  nw: "cursor-nwse-resize",
  se: "cursor-nwse-resize",
  ne: "cursor-nesw-resize",
  sw: "cursor-nesw-resize",
} as const;

/** The top-level node that contains `id`, which is the one that re-renders when it changes. */
function topLevelOf(snapshot: EditorSnapshot, id: string | undefined): string | null {
  let current = id === undefined ? undefined : snapshot.index.get(id);
  while (current?.parent) current = snapshot.index.get(current.parent.id);
  return current?.node.id ?? null;
}

function DotGrid(props: { readonly snapshot: EditorSnapshot }) {
  const { x, y, zoom } = props.snapshot.viewport;
  const spacing = 24 * zoom;
  // Dense dots at low zoom read as noise and cost paint time.
  if (spacing < 8) return null;
  return (
    <svg className="pointer-events-none absolute inset-0 size-full" aria-hidden>
      <defs>
        <pattern
          id="t3-canvas-dots"
          width={spacing}
          height={spacing}
          patternUnits="userSpaceOnUse"
          x={-x * zoom}
          y={-y * zoom}
        >
          <circle cx={1} cy={1} r={1} className="fill-muted-foreground/25" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill="url(#t3-canvas-dots)" />
    </svg>
  );
}

async function insertImages(editor: CanvasEditor, files: Iterable<File>): Promise<void> {
  for (const file of files) {
    if (!file.type.startsWith("image/")) continue;
    const image = await imageFileToSrc(file);
    if (image === null) {
      toastManager.add({ type: "error", title: m(msg("That image could not be added.")) });
      continue;
    }
    editor.insertImage(image.src, image);
  }
}

export function CanvasEditorView(props: CanvasTarget) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [editor] = useState(() => createEditor(props));
  const [propertiesOpen, setPropertiesOpen] = useState(true);
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const editingText = snapshot.editing?.kind === "text" ? snapshot.editing.id : null;
  const editingTop = topLevelOf(snapshot, snapshot.editing?.id);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- feeds the server's canvas event stream (an atom subscription) into the editor store
  useEffect(() => {
    const atom = canvasEvents({
      environmentId: props.environmentId,
      input: { projectId: props.projectId, canvasId: props.canvasId },
    });
    let generation = -1;
    let lastSeq = 0;
    return registry.subscribe(
      atom,
      (result) => {
        if (result._tag !== "Success") return;
        const latest = result.value;
        if (latest.generation !== generation) {
          generation = latest.generation;
          lastSeq = 0;
        }
        for (const { seq, event } of latest.events) {
          if (seq <= lastSeq) continue;
          lastSeq = seq;
          editor.receive(event);
        }
      },
      { immediate: true },
    );
  }, [registry, editor, props.environmentId, props.projectId, props.canvasId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the surface's size and a non-passive wheel listener, which React's onWheel cannot be
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const stopObserving = observeResize(surface, (entries) => {
      const entry = entries.at(-1);
      if (entry) editor.setViewSize(entry.contentRect.width, entry.contentRect.height);
    });
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = surface.getBoundingClientRect();
      const scale = event.deltaMode === 1 ? 16 : 1;
      editor.wheel({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        deltaX: event.deltaX * scale,
        deltaY: event.deltaY * scale,
        zoom: event.ctrlKey || event.metaKey,
        horizontal: event.shiftKey,
      });
    };
    surface.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stopObserving();
      surface.removeEventListener("wheel", onWheel);
    };
  }, [editor]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a fit asked for on load waits for the nodes to be in the DOM to measure them
  useLayoutEffect(() => {
    if (snapshot.status === "ready") editor.layoutReady();
  }, [editor, snapshot.status]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- text edits in place: the drawn text element becomes editable and reports back on input and blur
  useLayoutEffect(() => {
    if (editingText === null) return;
    const element = worldRef.current?.querySelector<HTMLElement>(
      `[data-node-id="${CSS.escape(editingText)}"]`,
    );
    if (!element) return;
    element.contentEditable = "plaintext-only";
    element.textContent = editor.getSnapshot().editing?.text ?? "";
    element.focus();
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    const read = () => (element.textContent ?? "").replace(/​/g, "");
    const onInput = () => editor.updateEditingText(read());
    const onKeyDown = (event: KeyboardEvent) => {
      event.stopPropagation();
      if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) {
        event.preventDefault();
        // Focusing the canvas commits through blur and keeps its shortcuts working.
        element.closest<HTMLElement>('[role="application"]')?.focus();
      }
    };
    const onBlur = () => editor.finishEditing({ text: read() });
    element.addEventListener("input", onInput);
    element.addEventListener("keydown", onKeyDown);
    element.addEventListener("blur", onBlur);
    return () => {
      element.removeEventListener("input", onInput);
      element.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("blur", onBlur);
      element.removeAttribute("contenteditable");
    };
  }, [editor, editingText]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves the viewport to localStorage once panning or zooming pauses
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(viewportKey(props), JSON.stringify(snapshot.viewport));
      } catch {
        // Storage can be full or blocked; the viewport is a convenience.
      }
    }, 400);
    return () => window.clearTimeout(timer);
  }, [snapshot.viewport, props]);

  if (snapshot.status === "deleted") {
    return (
      <div className="flex h-full items-center justify-center text-muted-foreground text-sm">
        {gt("This canvas was deleted.")}
      </div>
    );
  }

  const { viewport } = snapshot;
  const cursor =
    snapshot.gesture === "pan"
      ? "cursor-grabbing"
      : snapshot.resizeHandle !== null
        ? RESIZE_CURSORS[snapshot.resizeHandle]
        : snapshot.tool === "hand"
          ? "cursor-grab"
          : snapshot.tool === "select"
            ? "cursor-default"
            : "cursor-crosshair";
  const isTyping = (target: EventTarget | null) =>
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement);

  return (
    <div
      role="application"
      aria-roledescription={gt("canvas", { $context: "what kind of control this is" })}
      aria-label={snapshot.name || gt("Canvas")}
      tabIndex={0}
      className="relative h-full min-h-0 w-full overflow-hidden bg-background text-foreground outline-none"
      onKeyDown={(event) => {
        if (isTyping(event.target)) return;
        if (event.key === " ") {
          editor.setSpaceHeld(true);
          event.preventDefault();
          return;
        }
        const handled = editor.keyDown({
          key: event.key,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          metaOrCtrl: event.metaKey || event.ctrlKey,
        });
        if (handled) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onKeyUp={(event) => {
        if (event.key === " ") editor.setSpaceHeld(false);
      }}
      onCopy={(event) => {
        if (isTyping(event.target)) return;
        const json = editor.copySelection();
        if (json === null) return;
        event.preventDefault();
        event.clipboardData.setData(CLIPBOARD_MIME, json);
        event.clipboardData.setData("text/plain", json);
      }}
      onCut={(event) => {
        if (isTyping(event.target)) return;
        const json = editor.copySelection();
        if (json === null) return;
        event.preventDefault();
        event.clipboardData.setData(CLIPBOARD_MIME, json);
        event.clipboardData.setData("text/plain", json);
        editor.deleteSelection();
      }}
      onPaste={(event) => {
        if (isTyping(event.target)) return;
        const json =
          event.clipboardData.getData(CLIPBOARD_MIME) || event.clipboardData.getData("text/plain");
        if (json.startsWith('{"version":2') && editor.paste(json)) {
          event.preventDefault();
          return;
        }
        const files = [...event.clipboardData.files];
        if (files.some((file) => file.type.startsWith("image/"))) {
          event.preventDefault();
          void insertImages(editor, files);
        }
      }}
    >
      <div
        ref={surfaceRef}
        data-canvas-surface
        className={`absolute inset-0 touch-none select-none outline-none ${cursor}`}
        onPointerDown={(event) => {
          if (isTyping(event.target)) return;
          (event.currentTarget.closest('[role="application"]') as HTMLElement | null)?.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          editor.pointerDown(canvasPointerInput(event, event.currentTarget));
        }}
        onPointerMove={(event) => {
          const input = canvasPointerInput(event, event.currentTarget);
          if (event.buttons === 0) editor.pointerHover(input);
          else editor.pointerMove(input);
        }}
        onPointerUp={(event) => editor.pointerUp(canvasPointerInput(event, event.currentTarget))}
        onPointerCancel={() => editor.pointerCancel()}
        onPointerLeave={() => editor.setHover(null)}
        onDoubleClick={(event) => {
          if (isTyping(event.target)) return;
          editor.doubleClick(canvasPointerInput(event, event.currentTarget));
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        }}
        onDrop={(event) => {
          if (event.dataTransfer.files.length === 0) return;
          event.preventDefault();
          void insertImages(editor, event.dataTransfer.files);
        }}
      >
        <DotGrid snapshot={snapshot} />
        <div
          ref={(element) => {
            worldRef.current = element;
            // Measuring needs the element the nodes draw into; a ref callback runs before effects.
            if (element) editor.setLayout(domLayout(editor, () => element));
          }}
          className="absolute top-0 left-0 origin-top-left"
          style={{
            transform: `translate(${-viewport.x * viewport.zoom}px, ${-viewport.y * viewport.zoom}px) scale(${viewport.zoom})`,
          }}
        >
          {snapshot.nodes.map((node) => (
            <CanvasNodeView
              key={node.id}
              node={node}
              editingId={editingTop === node.id ? (snapshot.editing?.id ?? null) : null}
            />
          ))}
        </div>
        <CanvasOverlay editor={editor} snapshot={snapshot} />
      </div>
      {snapshot.status === "loading" ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground text-sm">
          {gt("Loading canvas…")}
        </div>
      ) : null}
      <div className="absolute top-2 left-2 flex items-center gap-1 rounded-lg border bg-popover p-0.5 shadow-xs">
        <ToggleGroup
          variant="default"
          size="sm"
          aria-label={gt("Canvas tools")}
          value={[snapshot.tool]}
          onValueChange={(next) => {
            const tool = TOOLS.find((entry) => entry.tool === next[0]);
            if (tool) editor.setTool(tool.tool);
          }}
        >
          {TOOLS.map(({ tool, key, icon: Icon, label }) => (
            <SharedTooltipTrigger
              key={tool}
              label={`${messages(label)} · ${key}`}
              side="bottom"
              render={
                <Toggle value={tool} aria-label={messages(label)} aria-keyshortcuts={key}>
                  <Icon />
                </Toggle>
              }
            />
          ))}
        </ToggleGroup>
        <SharedTooltipTrigger
          label={gt("Add image")}
          side="bottom"
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Add image")}
              onClick={() => fileRef.current?.click()}
            >
              <ImagePlus />
            </Button>
          }
        />
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(event) => {
            const files = [...(event.currentTarget.files ?? [])];
            event.currentTarget.value = "";
            void insertImages(editor, files);
          }}
        />
      </div>
      <div className="absolute top-2 right-2">
        <SharedTooltipTrigger
          label={propertiesOpen ? gt("Hide properties") : gt("Show properties")}
          side="bottom"
          render={
            <Toggle
              variant="outline"
              size="sm"
              aria-label={gt("Properties")}
              pressed={propertiesOpen}
              onPressedChange={setPropertiesOpen}
            >
              <PanelRight />
            </Toggle>
          }
        />
      </div>
      {propertiesOpen && snapshot.selection.size > 0 && snapshot.editing === null ? (
        <div className="absolute top-12 right-2 bottom-14 flex w-64 flex-col overflow-y-auto rounded-lg border bg-popover shadow-xs">
          <CanvasProperties editor={editor} snapshot={snapshot} />
        </div>
      ) : null}
      <div className="absolute right-2 bottom-2 flex items-center gap-0.5 rounded-lg border bg-popover p-0.5 shadow-xs">
        <SharedTooltipTrigger
          label={gt("Undo")}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Undo")}
              disabled={!snapshot.canUndo}
              onClick={() => editor.undo()}
            >
              <Undo2 />
            </Button>
          }
        />
        <SharedTooltipTrigger
          label={gt("Redo")}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Redo")}
              disabled={!snapshot.canRedo}
              onClick={() => editor.redo()}
            >
              <Redo2 />
            </Button>
          }
        />
        <SharedTooltipTrigger
          label={gt("Zoom out")}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Zoom out")}
              onClick={() => editor.zoomBy(1 / 1.25)}
            >
              <ZoomOut />
            </Button>
          }
        />
        <SharedTooltipTrigger
          label={gt("Reset zoom")}
          render={
            <Button
              variant="ghost"
              size="compact"
              aria-label={gt("Reset zoom")}
              onClick={() => editor.zoomBy(1 / viewport.zoom)}
            >
              {`${Math.round(viewport.zoom * 100)}%`}
            </Button>
          }
        />
        <SharedTooltipTrigger
          label={gt("Zoom in")}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Zoom in")}
              onClick={() => editor.zoomBy(1.25)}
            >
              <ZoomIn />
            </Button>
          }
        />
        <SharedTooltipTrigger
          label={gt("Zoom to fit")}
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={gt("Zoom to fit")}
              onClick={() => editor.zoomToFit()}
            >
              <Maximize />
            </Button>
          }
        />
      </div>
    </div>
  );
}
