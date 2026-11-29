import { CANVAS_DEFAULTS } from "@t3tools/canvas/document";
import {
  type CanvasEditor as CanvasEditorType,
  CanvasEditor,
  type EditorSnapshot,
  HANDLES,
  handlePosition,
} from "@t3tools/canvas/editor";
import { CANVAS_FONT_FAMILY, LINE_HEIGHT, nodeBounds } from "@t3tools/canvas/geometry";
import { renderNode, type SvgElement } from "@t3tools/canvas/render";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CanvasId, CanvasNode, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowUpRight,
  Circle,
  Hand,
  Maximize,
  Minus,
  MousePointer2,
  Pencil,
  Redo2,
  Square,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  createElement,
  memo,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { RegistryContext } from "@effect/atom-react";

import { Button } from "~/components/ui/button";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { toastManager } from "~/components/ui/toast";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";
import { m } from "~/i18n/messages";
import { observeResize } from "~/lib/observeResize";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { canvasCommands, canvasEvents } from "./canvasState";
import { measureCanvasText } from "./canvasMeasure";

interface CanvasTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly canvasId: CanvasId;
}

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

function createEditor(target: CanvasTarget, onError: () => void): CanvasEditorType {
  return new CanvasEditor({
    measure: measureCanvasText,
    viewport: readViewport(target),
    onError,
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

/** SVG attribute names to React prop names: `stroke-width` → `strokeWidth`. */
const reactAttrs = (attrs: SvgElement["attrs"]) => {
  const props: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(attrs)) {
    const key =
      name === "xml:space"
        ? "xmlSpace"
        : name.startsWith("data-")
          ? name
          : name.replace(/-([a-z])/g, (_, char: string) => char.toUpperCase());
    props[key] = value;
  }
  return props;
};

function toReact(element: SvgElement | string, key?: number): ReactNode {
  if (typeof element === "string") return element;
  return createElement(
    element.tag,
    { ...reactAttrs(element.attrs), key },
    ...(element.children ?? []).map((child, index) => toReact(child, index)),
  );
}

const CanvasNodeView = memo(function CanvasNodeView(props: { readonly node: CanvasNode }) {
  return toReact(renderNode(props.node, measureCanvasText));
});

const TOOLS = [
  {
    tool: "select",
    key: "V",
    icon: MousePointer2,
    label: msg("Select", { $context: "canvas tool" }),
  },
  { tool: "hand", key: "H", icon: Hand, label: msg("Pan", { $context: "canvas tool" }) },
  { tool: "rect", key: "R", icon: Square, label: msg("Rectangle") },
  { tool: "ellipse", key: "O", icon: Circle, label: msg("Ellipse") },
  { tool: "line", key: "L", icon: Minus, label: msg("Line", { $context: "canvas tool" }) },
  { tool: "arrow", key: "A", icon: ArrowUpRight, label: msg("Arrow", { $context: "canvas tool" }) },
  { tool: "text", key: "T", icon: Type, label: msg("Text", { $context: "canvas tool" }) },
  { tool: "draw", key: "P", icon: Pencil, label: msg("Pen", { $context: "canvas tool" }) },
] as const;

function pointerInput(event: ReactMouseEvent<Element>, element: Element) {
  const rect = element.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top,
    button: event.button,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
    metaOrCtrl: event.metaKey || event.ctrlKey,
  };
}

function SelectionOverlay(props: {
  readonly editor: CanvasEditorType;
  readonly snapshot: EditorSnapshot;
}) {
  const { editor, snapshot } = props;
  if (snapshot.selection.size === 0 || snapshot.editing !== null) return null;
  const selected = snapshot.nodes.filter((node) => snapshot.selection.has(node.id));
  const boxes = selected.map((node) => nodeBounds(node, measureCanvasText));
  const box = editor.selectionBox();
  if (box === null) return null;
  const screen = (point: { x: number; y: number }) => editor.toScreen(point);
  const topLeft = screen(box);
  const zoom = snapshot.viewport.zoom;
  const showHandles = snapshot.gesture === "none";
  return (
    <g className="pointer-events-none">
      {boxes.length > 1
        ? boxes.map((entry, index) => {
            const corner = screen(entry);
            return (
              <rect
                // oxlint-disable-next-line react/no-array-index-key -- boxes follow the selection's paint order and carry no id
                key={index}
                x={corner.x}
                y={corner.y}
                width={entry.width * zoom}
                height={entry.height * zoom}
                fill="none"
                className="stroke-primary/50"
                strokeWidth={1}
              />
            );
          })
        : null}
      <rect
        x={topLeft.x - 1}
        y={topLeft.y - 1}
        width={box.width * zoom + 2}
        height={box.height * zoom + 2}
        fill="none"
        className="stroke-primary"
        strokeWidth={1.5}
      />
      {showHandles
        ? HANDLES.map((handle) => {
            const position = screen(handlePosition(box, handle));
            return (
              <rect
                key={handle}
                x={position.x - 4}
                y={position.y - 4}
                width={8}
                height={8}
                rx={2}
                className="fill-background stroke-primary"
                strokeWidth={1.5}
              />
            );
          })
        : null}
    </g>
  );
}

function TextEditorOverlay(props: {
  readonly editor: CanvasEditorType;
  readonly snapshot: EditorSnapshot;
}) {
  const gt = useGT();
  const { editor, snapshot } = props;
  const editing = snapshot.editing;
  if (editing === null) return null;
  const zoom = snapshot.viewport.zoom;
  const fontSize = editing.fontSize * zoom;
  const lines = Math.max(1, editing.text.split("\n").length);
  const measured = measureCanvasText(editing.text || " ", editing.fontSize);
  const width = Math.max(
    measured.width + editing.fontSize,
    editing.kind === "label" ? editing.width : 0,
  );
  const height = lines * editing.fontSize * LINE_HEIGHT;
  const anchor =
    editing.kind === "label"
      ? editor.toScreen({
          x: editing.x + editing.width / 2 - width / 2,
          y: editing.y + editing.height / 2 - height / 2,
        })
      : editor.toScreen({ x: editing.x, y: editing.y });
  return (
    <textarea
      ref={(element) => element?.focus()}
      aria-label={gt("Canvas text")}
      value={editing.text}
      rows={lines}
      spellCheck={false}
      className="absolute resize-none overflow-hidden border-0 bg-transparent p-0 text-foreground outline-none"
      style={{
        left: anchor.x,
        top: anchor.y,
        width: width * zoom,
        height: height * zoom,
        fontSize,
        lineHeight: LINE_HEIGHT,
        fontFamily: CANVAS_FONT_FAMILY,
        textAlign: editing.kind === "label" ? "center" : "left",
      }}
      onChange={(event) => editor.updateEditingText(event.target.value)}
      onBlur={() => editor.finishEditing()}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === "Escape" || (event.key === "Enter" && (event.metaKey || event.ctrlKey))) {
          event.preventDefault();
          editor.finishEditing();
        }
      }}
    />
  );
}

function DotGrid(props: { readonly snapshot: EditorSnapshot }) {
  const { x, y, zoom } = props.snapshot.viewport;
  const spacing = 24 * zoom;
  // Dense dots at low zoom read as noise and cost paint time.
  if (spacing < 8) return null;
  return (
    <>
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
    </>
  );
}

export function CanvasEditorView(props: CanvasTarget) {
  const gt = useGT();
  const messages = useMessages();
  const registry = useContext(RegistryContext);
  const [editor] = useState(() =>
    createEditor(props, () =>
      toastManager.add({ type: "error", title: m(msg("A canvas change could not be saved.")) }),
    ),
  );
  const snapshot = useSyncExternalStore(editor.subscribe, editor.getSnapshot);
  const svgRef = useRef<SVGSVGElement>(null);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- observes the canvas element's size and a non-passive wheel listener, which React's onWheel cannot be
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const stopObserving = observeResize(svg, (entries) => {
      const entry = entries.at(-1);
      if (entry) editor.setViewSize(entry.contentRect.width, entry.contentRect.height);
    });
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = svg.getBoundingClientRect();
      const scale = event.deltaMode === 1 ? 16 : 1;
      editor.wheel({
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
        deltaX: event.deltaX * scale,
        deltaY: event.deltaY * scale,
        zoom: event.ctrlKey || event.metaKey,
      });
    };
    svg.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stopObserving();
      svg.removeEventListener("wheel", onWheel);
    };
  }, [editor]);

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
      : snapshot.tool === "hand"
        ? "cursor-grab"
        : snapshot.tool === "select"
          ? "cursor-default"
          : "cursor-crosshair";

  return (
    <div
      role="application"
      aria-roledescription={gt("canvas", { $context: "what kind of control this is" })}
      aria-label={snapshot.name || gt("Canvas")}
      tabIndex={0}
      className="relative h-full min-h-0 w-full overflow-hidden bg-background text-foreground outline-none"
      onKeyDown={(event) => {
        if (
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLInputElement
        ) {
          return;
        }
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
    >
      <svg
        ref={svgRef}
        className={`absolute inset-0 size-full touch-none select-none ${cursor}`}
        onPointerDown={(event) => {
          (event.currentTarget.closest('[role="application"]') as HTMLElement | null)?.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          editor.pointerDown(pointerInput(event, event.currentTarget));
        }}
        onPointerMove={(event) => editor.pointerMove(pointerInput(event, event.currentTarget))}
        onPointerUp={(event) => editor.pointerUp(pointerInput(event, event.currentTarget))}
        onPointerCancel={() => editor.pointerCancel()}
        onDoubleClick={(event) => editor.doubleClick(pointerInput(event, event.currentTarget))}
      >
        <DotGrid snapshot={snapshot} />
        <g
          transform={`scale(${viewport.zoom}) translate(${-viewport.x} ${-viewport.y})`}
          strokeWidth={CANVAS_DEFAULTS.strokeWidth}
        >
          {snapshot.nodes.map((node) => (
            <CanvasNodeView key={node.id} node={node} />
          ))}
        </g>
        <SelectionOverlay editor={editor} snapshot={snapshot} />
        {snapshot.marquee ? (
          <rect
            x={(snapshot.marquee.x - viewport.x) * viewport.zoom}
            y={(snapshot.marquee.y - viewport.y) * viewport.zoom}
            width={snapshot.marquee.width * viewport.zoom}
            height={snapshot.marquee.height * viewport.zoom}
            className="pointer-events-none fill-primary/8 stroke-primary/60"
            strokeWidth={1}
          />
        ) : null}
      </svg>
      <TextEditorOverlay editor={editor} snapshot={snapshot} />
      {snapshot.status === "loading" ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-muted-foreground text-sm">
          {gt("Loading canvas…")}
        </div>
      ) : null}
      <div className="absolute top-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-lg border bg-popover p-0.5 shadow-xs">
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
      </div>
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
