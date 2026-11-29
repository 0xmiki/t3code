/**
 * Framework-free editor state: a view feeds it screen-space input and renders getSnapshot().
 * Pending local batches are reapplied over the last confirmed server document; ops are by id and
 * last-writer-wins, so no transform is needed. See packages/canvas/README.md.
 */
import type {
  CanvasAppliedOp,
  CanvasDocument,
  CanvasEvent,
  CanvasNode,
  CanvasNodePatch,
  CanvasOp,
  CanvasPoint,
} from "@t3tools/contracts";

import { applyOps, randomNodeId } from "./document.ts";
import {
  type Box,
  boxFromPoints,
  estimateText,
  fontSizeOf,
  nodeAt,
  nodeBounds,
  nodesInBox,
  normalizePath,
  type Point,
  type ResizeHandle,
  resizeBox,
  resizePatch,
  simplifyPoints,
  type TextMeasurer,
  translatePatch,
  unionBoxes,
} from "./geometry.ts";
import { CanvasHistory, type HistoryEntry } from "./history.ts";

export type CanvasTool =
  | "select"
  | "hand"
  | "rect"
  | "ellipse"
  | "line"
  | "arrow"
  | "text"
  | "draw";

export const TOOL_KEYS: Readonly<Record<string, CanvasTool>> = {
  v: "select",
  h: "hand",
  r: "rect",
  o: "ellipse",
  l: "line",
  a: "arrow",
  t: "text",
  p: "draw",
};

export interface Viewport {
  /** Canvas coordinates of the view's top-left corner. */
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface TextEditing {
  /** The node being edited, or the id a new text node will get. */
  readonly id: string;
  readonly isNew: boolean;
  /** Where the editor sits: the node's top-left, or a shape's center for a label. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
  readonly text: string;
  readonly kind: "text" | "label";
}

export interface EditorSnapshot {
  readonly status: "loading" | "ready" | "deleted";
  readonly name: string;
  readonly nodes: ReadonlyArray<CanvasNode>;
  readonly selection: ReadonlySet<string>;
  readonly tool: CanvasTool;
  readonly viewport: Viewport;
  /** Marquee rectangle in canvas coordinates while brushing. */
  readonly marquee: Box | null;
  readonly editing: TextEditing | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  /** Whether a gesture is in progress, so the view can hide the selection handles. */
  readonly gesture: "none" | "pan" | "move" | "resize" | "marquee" | "create";
}

export interface CanvasEditorTransport {
  readonly edit: (
    batchId: string,
    ops: ReadonlyArray<CanvasOp>,
  ) => Promise<{ readonly revision: number }>;
}

export interface PointerInput {
  /** Relative to the canvas element, in CSS pixels. */
  readonly x: number;
  readonly y: number;
  readonly button: number;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaOrCtrl: boolean;
}

export interface KeyInput {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaOrCtrl: boolean;
}

type Gesture =
  | { readonly kind: "pan"; readonly last: Point }
  | {
      readonly kind: "move";
      readonly origin: Point;
      readonly started: boolean;
      readonly ids: ReadonlyArray<string>;
      /** A shift-click on a selected node deselects it unless the pointer moves. */
      readonly toggleOff: string | null;
    }
  | {
      readonly kind: "resize";
      readonly origin: Point;
      readonly handle: ResizeHandle;
      readonly from: Box;
      readonly ids: ReadonlyArray<string>;
    }
  | {
      readonly kind: "marquee";
      readonly origin: Point;
      readonly base: ReadonlySet<string>;
    }
  | {
      readonly kind: "create";
      readonly tool: "rect" | "ellipse" | "line" | "arrow";
      readonly origin: Point;
      readonly screenOrigin: Point;
    }
  | { readonly kind: "draw"; readonly origin: Point; readonly points: CanvasPoint[] };

interface PendingBatch {
  readonly batchId: string;
  readonly ops: ReadonlyArray<CanvasAppliedOp>;
  /** The revision the server answered with, once it has. */
  revision: number | null;
}

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
const HANDLE_PX = 8;
const HIT_PX = 6;
const DRAG_THRESHOLD_PX = 3;
const DEFAULT_SHAPE = { width: 160, height: 100 };

export const HANDLES: ReadonlyArray<ResizeHandle> = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

export function handlePosition(box: Box, handle: ResizeHandle): Point {
  const x = handle.includes("w")
    ? box.x
    : handle.includes("e")
      ? box.x + box.width
      : box.x + box.width / 2;
  const y = handle.includes("n")
    ? box.y
    : handle.includes("s")
      ? box.y + box.height
      : box.y + box.height / 2;
  return { x, y };
}

const clampZoom = (zoom: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

let batchCounter = 0;
// Unique per editor session; the server only echoes it back to its sender.
const nextBatchId = () => `${randomNodeId("b")}${(batchCounter++).toString(36)}`;

export class CanvasEditor {
  readonly #transport: CanvasEditorTransport;
  readonly #measure: TextMeasurer;
  readonly #onError: (error: unknown) => void;
  readonly #listeners = new Set<() => void>();
  readonly #history = new CanvasHistory();

  #confirmed: CanvasDocument | null = null;
  #deleted = false;
  #pending: PendingBatch[] = [];
  /** Confirmed plus pending. */
  #base: ReadonlyArray<CanvasNode> = [];
  /** Nodes a gesture is changing, shown in place of their base version until it commits. */
  #preview = new Map<string, CanvasNode>();
  #draft: CanvasNode | null = null;
  #selection: ReadonlySet<string> = new Set();
  #tool: CanvasTool = "select";
  #viewport: Viewport = { x: 0, y: 0, zoom: 1 };
  #viewSize = { width: 0, height: 0 };
  #gesture: Gesture | null = null;
  #marquee: Box | null = null;
  #editing: TextEditing | null = null;
  #spaceHeld = false;
  #fitOnLoad: boolean;
  /** A fit asked for before the view had a size. */
  #pendingFit: { readonly maxZoom?: number } | null = null;
  #snapshot: EditorSnapshot | null = null;

  constructor(options: {
    readonly transport: CanvasEditorTransport;
    readonly measure?: TextMeasurer;
    readonly viewport?: Viewport | null;
    readonly onError?: (error: unknown) => void;
  }) {
    this.#transport = options.transport;
    this.#measure = options.measure ?? estimateText;
    this.#onError = options.onError ?? (() => undefined);
    if (options.viewport) this.#viewport = options.viewport;
    this.#fitOnLoad = !options.viewport;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): EditorSnapshot => {
    if (this.#snapshot === null) {
      const nodes =
        this.#preview.size === 0 && this.#draft === null
          ? this.#base
          : [
              ...this.#base.map((node) => this.#preview.get(node.id) ?? node),
              ...(this.#draft ? [this.#draft] : []),
            ];
      this.#snapshot = {
        status: this.#deleted ? "deleted" : this.#confirmed === null ? "loading" : "ready",
        name: this.#confirmed?.name ?? "",
        nodes,
        selection: this.#selection,
        tool: this.#tool,
        viewport: this.#viewport,
        marquee: this.#marquee,
        editing: this.#editing,
        canUndo: this.#history.canUndo,
        canRedo: this.#history.canRedo,
        gesture:
          this.#gesture === null
            ? "none"
            : this.#gesture.kind === "draw"
              ? "create"
              : this.#gesture.kind === "move" && !this.#gesture.started
                ? "none"
                : this.#gesture.kind,
      };
    }
    return this.#snapshot;
  };

  #emit(): void {
    this.#snapshot = null;
    for (const listener of this.#listeners) listener();
  }

  receive(event: CanvasEvent): void {
    switch (event.type) {
      case "snapshot":
        this.#confirmed = event.document;
        this.#deleted = false;
        this.#dropSettledPending();
        if (this.#fitOnLoad) {
          this.#fitOnLoad = false;
          this.#rebase();
          this.#emit();
          this.zoomToFit({ maxZoom: 1 });
          return;
        }
        break;
      case "edit": {
        if (this.#confirmed === null) return;
        const result = applyOps(this.#confirmed.nodes, event.ops, {
          mode: "lenient",
          newId: randomNodeId,
        });
        if (!result.ok) return;
        this.#confirmed = {
          ...this.#confirmed,
          nodes: result.nodes,
          revision: event.revision,
          updatedAt: event.updatedAt,
        };
        const own = this.#pending.findIndex((batch) => batch.batchId === event.batchId);
        if (own !== -1) this.#pending.splice(own, 1);
        else if (event.origin.kind === "agent") {
          // An agent's batch is one undo step for the person watching it land.
          this.#history.record({ forward: result.applied, inverse: result.inverse });
        }
        this.#dropSettledPending();
        break;
      }
      case "renamed":
        if (this.#confirmed) this.#confirmed = { ...this.#confirmed, name: event.name };
        break;
      case "deleted":
        this.#deleted = true;
        break;
    }
    this.#rebase();
    this.#emit();
  }

  #dropSettledPending(): void {
    const revision = this.#confirmed?.revision ?? -1;
    this.#pending = this.#pending.filter(
      (batch) => batch.revision === null || batch.revision > revision,
    );
  }

  #rebase(): void {
    const confirmed = this.#confirmed?.nodes ?? [];
    if (this.#pending.length === 0) {
      this.#base = confirmed;
    } else {
      const result = applyOps(
        confirmed,
        this.#pending.flatMap((batch) => batch.ops),
        { mode: "lenient", newId: randomNodeId },
      );
      this.#base = result.ok ? result.nodes : confirmed;
    }
    const present = new Set(this.#base.map((node) => node.id));
    if ([...this.#selection].some((id) => !present.has(id))) {
      this.#selection = new Set([...this.#selection].filter((id) => present.has(id)));
    }
  }

  /** Applies ops locally, queues them for the server, and returns what they did. */
  #commit(ops: ReadonlyArray<CanvasOp>): HistoryEntry | null {
    if (this.#confirmed === null || this.#deleted || ops.length === 0) return null;
    const result = applyOps(this.#base, ops, { mode: "lenient", newId: randomNodeId });
    if (!result.ok || result.applied.length === 0) return null;
    const batch: PendingBatch = { batchId: nextBatchId(), ops: result.applied, revision: null };
    this.#pending.push(batch);
    this.#rebase();
    this.#transport.edit(batch.batchId, result.applied).then(
      ({ revision }) => {
        batch.revision = revision;
        const before = this.#pending.length;
        this.#dropSettledPending();
        if (this.#pending.length !== before) {
          this.#rebase();
          this.#emit();
        }
      },
      (error: unknown) => {
        this.#pending = this.#pending.filter((entry) => entry !== batch);
        this.#rebase();
        this.#emit();
        this.#onError(error);
      },
    );
    return { forward: result.applied, inverse: result.inverse };
  }

  /** A user edit: one undo step. */
  apply(ops: ReadonlyArray<CanvasOp>): void {
    const entry = this.#commit(ops);
    if (entry) this.#history.record(entry);
    this.#emit();
  }

  undo(): void {
    const ops = this.#history.takeUndo();
    if (ops === null) return;
    const entry = this.#commit(ops);
    if (entry) this.#history.settleUndo(entry);
    this.#emit();
  }

  redo(): void {
    const ops = this.#history.takeRedo();
    if (ops === null) return;
    const entry = this.#commit(ops);
    if (entry) this.#history.settleRedo(entry);
    this.#emit();
  }

  setViewSize(width: number, height: number): void {
    this.#viewSize = { width, height };
    const pending = this.#pendingFit;
    if (pending !== null && width > 0 && height > 0) {
      this.#pendingFit = null;
      this.zoomToFit(pending);
    }
  }

  toCanvas(point: Point): Point {
    const { x, y, zoom } = this.#viewport;
    return { x: point.x / zoom + x, y: point.y / zoom + y };
  }

  toScreen(point: Point): Point {
    const { x, y, zoom } = this.#viewport;
    return { x: (point.x - x) * zoom, y: (point.y - y) * zoom };
  }

  setViewport(viewport: Viewport): void {
    this.#viewport = { ...viewport, zoom: clampZoom(viewport.zoom) };
    this.#emit();
  }

  /** Zooms by `factor` keeping the canvas point under `screen` fixed. */
  zoomAt(screen: Point, factor: number): void {
    const before = this.toCanvas(screen);
    const zoom = clampZoom(this.#viewport.zoom * factor);
    this.setViewport({ x: before.x - screen.x / zoom, y: before.y - screen.y / zoom, zoom });
  }

  zoomBy(factor: number): void {
    this.zoomAt({ x: this.#viewSize.width / 2, y: this.#viewSize.height / 2 }, factor);
  }

  panBy(dx: number, dy: number): void {
    const { zoom } = this.#viewport;
    this.setViewport({
      ...this.#viewport,
      x: this.#viewport.x + dx / zoom,
      y: this.#viewport.y + dy / zoom,
    });
  }

  zoomToFit(options?: { readonly maxZoom?: number }): void {
    const box = unionBoxes(this.#base.map((node) => nodeBounds(node, this.#measure)));
    const { width, height } = this.#viewSize;
    if (width === 0 || height === 0) {
      this.#pendingFit = options ?? {};
      return;
    }
    if (box === null) {
      this.setViewport({ x: -width / 2, y: -height / 2, zoom: 1 });
      return;
    }
    const margin = 48;
    const zoom = clampZoom(
      Math.min(
        options?.maxZoom ?? MAX_ZOOM,
        (width - margin * 2) / Math.max(box.width, 1),
        (height - margin * 2) / Math.max(box.height, 1),
      ),
    );
    this.setViewport({
      x: box.x + box.width / 2 - width / zoom / 2,
      y: box.y + box.height / 2 - height / zoom / 2,
      zoom,
    });
  }

  setTool(tool: CanvasTool): void {
    if (this.#editing) this.finishEditing();
    this.#tool = tool;
    if (tool !== "select") this.#selection = new Set();
    this.#emit();
  }

  setSpaceHeld(held: boolean): void {
    this.#spaceHeld = held;
  }

  select(ids: Iterable<string>): void {
    this.#selection = new Set(ids);
    this.#emit();
  }

  selectionBox(): Box | null {
    if (this.#selection.size === 0) return null;
    const nodes = this.getSnapshot().nodes.filter((node) => this.#selection.has(node.id));
    return unionBoxes(nodes.map((node) => nodeBounds(node, this.#measure)));
  }

  #handleAt(screen: Point): ResizeHandle | null {
    const box = this.selectionBox();
    if (box === null) return null;
    for (const handle of HANDLES) {
      const position = this.toScreen(handlePosition(box, handle));
      if (
        Math.abs(position.x - screen.x) <= HANDLE_PX &&
        Math.abs(position.y - screen.y) <= HANDLE_PX
      ) {
        return handle;
      }
    }
    return null;
  }

  #nodeAt(point: Point): CanvasNode | null {
    return nodeAt(this.#base, point, HIT_PX / this.#viewport.zoom, this.#measure);
  }

  pointerDown(input: PointerInput): void {
    if (this.#editing) this.finishEditing();
    const screen = { x: input.x, y: input.y };
    const point = this.toCanvas(screen);
    if (input.button === 1 || this.#spaceHeld || this.#tool === "hand") {
      this.#gesture = { kind: "pan", last: screen };
      this.#emit();
      return;
    }
    if (input.button !== 0) return;
    switch (this.#tool) {
      case "select": {
        const handle = this.#handleAt(screen);
        const box = this.selectionBox();
        if (handle !== null && box !== null) {
          this.#gesture = {
            kind: "resize",
            origin: point,
            handle,
            from: box,
            ids: [...this.#selection],
          };
          break;
        }
        const hit = this.#nodeAt(point);
        if (hit === null) {
          const base = input.shiftKey ? this.#selection : new Set<string>();
          this.#selection = base;
          this.#gesture = { kind: "marquee", origin: point, base };
          break;
        }
        let toggleOff: string | null = null;
        if (input.shiftKey) {
          if (this.#selection.has(hit.id)) toggleOff = hit.id;
          else this.#selection = new Set([...this.#selection, hit.id]);
        } else if (!this.#selection.has(hit.id)) {
          this.#selection = new Set([hit.id]);
        }
        this.#gesture = {
          kind: "move",
          origin: point,
          started: false,
          ids: [...this.#selection],
          toggleOff,
        };
        break;
      }
      case "rect":
      case "ellipse":
      case "line":
      case "arrow":
        this.#gesture = { kind: "create", tool: this.#tool, origin: point, screenOrigin: screen };
        break;
      case "draw":
        this.#gesture = { kind: "draw", origin: point, points: [[0, 0]] };
        this.#draft = this.#drawDraft(point, [
          [0, 0],
          [0, 0],
        ]);
        break;
      case "text":
        this.#editing = {
          id: randomNodeId(),
          isNew: true,
          x: point.x,
          y: point.y,
          width: 0,
          height: 0,
          fontSize: 20,
          text: "",
          kind: "text",
        };
        this.#tool = "select";
        break;
    }
    this.#emit();
  }

  pointerMove(input: PointerInput): void {
    const gesture = this.#gesture;
    if (gesture === null) return;
    const screen = { x: input.x, y: input.y };
    const point = this.toCanvas(screen);
    switch (gesture.kind) {
      case "pan": {
        const { zoom } = this.#viewport;
        this.#viewport = {
          ...this.#viewport,
          x: this.#viewport.x - (screen.x - gesture.last.x) / zoom,
          y: this.#viewport.y - (screen.y - gesture.last.y) / zoom,
        };
        this.#gesture = { kind: "pan", last: screen };
        break;
      }
      case "move": {
        const dx = point.x - gesture.origin.x;
        const dy = point.y - gesture.origin.y;
        const started =
          gesture.started || Math.hypot(dx, dy) * this.#viewport.zoom >= DRAG_THRESHOLD_PX;
        if (!started) return;
        if (!gesture.started) this.#gesture = { ...gesture, started: true };
        this.#preview = new Map();
        for (const node of this.#base) {
          if (!gesture.ids.includes(node.id)) continue;
          this.#preview.set(node.id, { ...node, ...translatePatch(node, dx, dy) } as CanvasNode);
        }
        break;
      }
      case "resize": {
        const to = resizeBox(
          gesture.from,
          gesture.handle,
          point.x - gesture.origin.x,
          point.y - gesture.origin.y,
          input.shiftKey,
        );
        this.#preview = new Map();
        for (const node of this.#base) {
          if (!gesture.ids.includes(node.id)) continue;
          this.#preview.set(node.id, {
            ...node,
            ...resizePatch(node, gesture.from, to, this.#measure),
          } as CanvasNode);
        }
        break;
      }
      case "marquee": {
        const box = boxFromPoints(gesture.origin, point);
        this.#marquee = box;
        const hits = nodesInBox(this.#base, box, this.#measure).map((node) => node.id);
        this.#selection = new Set([...gesture.base, ...hits]);
        break;
      }
      case "create":
        this.#draft = this.#shapeDraft(gesture, point, input.shiftKey);
        break;
      case "draw": {
        const last = gesture.points[gesture.points.length - 1]!;
        const next: CanvasPoint = [point.x - gesture.origin.x, point.y - gesture.origin.y];
        if (Math.hypot(next[0] - last[0], next[1] - last[1]) * this.#viewport.zoom < 1) return;
        gesture.points.push(next);
        this.#draft = this.#drawDraft(gesture.origin, gesture.points);
        break;
      }
    }
    this.#emit();
  }

  pointerUp(input: PointerInput): void {
    const gesture = this.#gesture;
    this.#gesture = null;
    if (gesture === null) return;
    const point = this.toCanvas({ x: input.x, y: input.y });
    switch (gesture.kind) {
      case "pan":
        break;
      case "move": {
        if (!gesture.started) {
          if (gesture.toggleOff !== null) {
            this.#selection = new Set(
              [...this.#selection].filter((id) => id !== gesture.toggleOff),
            );
          }
          break;
        }
        this.#commitPreview();
        break;
      }
      case "resize":
        this.#commitPreview();
        break;
      case "marquee":
        this.#marquee = null;
        break;
      case "create": {
        const screenDistance = Math.hypot(
          input.x - gesture.screenOrigin.x,
          input.y - gesture.screenOrigin.y,
        );
        const draft =
          screenDistance >= DRAG_THRESHOLD_PX
            ? this.#shapeDraft(gesture, point, input.shiftKey)
            : gesture.tool === "rect" || gesture.tool === "ellipse"
              ? this.#shapeDraft(
                  gesture,
                  {
                    x: gesture.origin.x + DEFAULT_SHAPE.width,
                    y: gesture.origin.y + DEFAULT_SHAPE.height,
                  },
                  false,
                )
              : null;
        this.#draft = null;
        if (draft) {
          this.apply([{ op: "add", node: draft }]);
          this.#selection = new Set([draft.id]);
        }
        this.#tool = "select";
        break;
      }
      case "draw": {
        const draft = this.#draft;
        this.#draft = null;
        if (draft?.type === "draw" && gesture.points.length > 1) {
          const points = simplifyPoints(gesture.points, 0.75 / this.#viewport.zoom);
          const path = normalizePath(gesture.origin.x, gesture.origin.y, points);
          this.apply([{ op: "add", node: { ...draft, ...path } }]);
        }
        break;
      }
    }
    this.#emit();
  }

  pointerCancel(): void {
    this.#gesture = null;
    this.#preview = new Map();
    this.#draft = null;
    this.#marquee = null;
    this.#emit();
  }

  /** Double-click edits a text or a shape's label, or starts a text where there is none. */
  doubleClick(input: PointerInput): void {
    const point = this.toCanvas({ x: input.x, y: input.y });
    const hit = this.#nodeAt(point);
    if (hit === null) {
      this.#editing = {
        id: randomNodeId(),
        isNew: true,
        x: point.x,
        y: point.y,
        width: 0,
        height: 0,
        fontSize: 20,
        text: "",
        kind: "text",
      };
      this.#emit();
      return;
    }
    this.startEditing(hit.id);
  }

  wheel(input: { x: number; y: number; deltaX: number; deltaY: number; zoom: boolean }): void {
    if (input.zoom) {
      this.zoomAt({ x: input.x, y: input.y }, Math.exp(-input.deltaY * 0.01));
      return;
    }
    this.panBy(input.deltaX, input.deltaY);
  }

  #commitPreview(): void {
    const ops: CanvasOp[] = [];
    for (const [id, next] of this.#preview) {
      const before = this.#base.find((node) => node.id === id);
      if (!before) continue;
      const set: Record<string, unknown> = {};
      for (const key of ["x", "y", "width", "height", "points", "fontSize"] as const) {
        const value = (next as Record<string, unknown>)[key];
        if (value !== undefined && value !== (before as Record<string, unknown>)[key])
          set[key] = value;
      }
      if (Object.keys(set).length > 0) ops.push({ op: "update", id, set: set as CanvasNodePatch });
    }
    this.#preview = new Map();
    this.apply(ops);
  }

  #shapeDraft(
    gesture: Extract<Gesture, { kind: "create" }>,
    point: Point,
    constrain: boolean,
  ): CanvasNode {
    const id = this.#draft?.id ?? randomNodeId();
    if (gesture.tool === "line" || gesture.tool === "arrow") {
      let dx = point.x - gesture.origin.x;
      let dy = point.y - gesture.origin.y;
      if (constrain) {
        const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const length = Math.hypot(dx, dy);
        dx = Math.cos(angle) * length;
        dy = Math.sin(angle) * length;
      }
      const path = normalizePath(gesture.origin.x, gesture.origin.y, [
        [0, 0],
        [dx, dy],
      ]);
      return { id, type: "line", ...path, ...(gesture.tool === "arrow" ? { endArrow: true } : {}) };
    }
    let box = boxFromPoints(gesture.origin, point);
    if (constrain) {
      const size = Math.max(box.width, box.height);
      box = {
        x: point.x < gesture.origin.x ? gesture.origin.x - size : gesture.origin.x,
        y: point.y < gesture.origin.y ? gesture.origin.y - size : gesture.origin.y,
        width: size,
        height: size,
      };
    }
    const round = (value: number) => Math.round(value * 100) / 100;
    return {
      id,
      type: gesture.tool,
      x: round(box.x),
      y: round(box.y),
      width: round(Math.max(1, box.width)),
      height: round(Math.max(1, box.height)),
    };
  }

  #drawDraft(origin: Point, points: ReadonlyArray<CanvasPoint>): CanvasNode {
    return {
      id: this.#draft?.id ?? randomNodeId(),
      type: "draw",
      x: origin.x,
      y: origin.y,
      points: points.length >= 2 ? [...points] : [...points, ...points],
    };
  }

  startEditing(id: string): void {
    const node = this.#base.find((entry) => entry.id === id);
    if (!node || (node.type !== "text" && node.type !== "rect" && node.type !== "ellipse")) return;
    const fontSize = fontSizeOf(node);
    const bounds = nodeBounds(node, this.#measure);
    this.#selection = new Set([id]);
    this.#editing = {
      id,
      isNew: false,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      fontSize,
      text: node.text ?? "",
      kind: node.type === "text" ? "text" : "label",
    };
    // The editor draws the text while it is open.
    this.#preview = new Map([[id, { ...node, text: "" } as CanvasNode]]);
    this.#emit();
  }

  /** Keeps the live text so a commit from outside (a click elsewhere) has it. */
  updateEditingText(text: string): void {
    if (this.#editing === null) return;
    this.#editing = { ...this.#editing, text };
    this.#emit();
  }

  finishEditing(options?: { readonly cancel?: boolean }): void {
    const editing = this.#editing;
    if (editing === null) return;
    this.#editing = null;
    this.#preview = new Map();
    if (options?.cancel) {
      this.#emit();
      return;
    }
    const text = editing.text;
    if (editing.isNew) {
      if (text.trim() !== "") {
        this.apply([
          { op: "add", node: { id: editing.id, type: "text", x: editing.x, y: editing.y, text } },
        ]);
        this.#selection = new Set([editing.id]);
      }
    } else {
      const node = this.#base.find((entry) => entry.id === editing.id);
      if (node?.type === "text" && text.trim() === "") {
        this.apply([{ op: "delete", id: editing.id }]);
      } else if (
        (node?.type === "rect" || node?.type === "ellipse" || node?.type === "text") &&
        (node.text ?? "") !== text
      ) {
        this.apply([{ op: "update", id: editing.id, set: { text } }]);
      }
    }
    this.#emit();
  }

  deleteSelection(): void {
    if (this.#selection.size === 0) return;
    this.apply([...this.#selection].map((id): CanvasOp => ({ op: "delete", id })));
  }

  selectAll(): void {
    this.#tool = "select";
    this.select(this.#base.map((node) => node.id));
  }

  nudge(dx: number, dy: number): void {
    const ops = this.#base
      .filter((node) => this.#selection.has(node.id))
      .map((node): CanvasOp => ({ op: "update", id: node.id, set: translatePatch(node, dx, dy) }));
    this.apply(ops);
  }

  /** Brings the selection to the front, or sends it to the back. */
  arrangeSelection(where: "front" | "back"): void {
    const selected = this.#base.filter((node) => this.#selection.has(node.id));
    const last = this.#base.length - 1;
    const ops = (where === "front" ? selected : selected.toReversed()).map((node): CanvasOp => ({
      op: "reorder",
      id: node.id,
      index: where === "front" ? last : 0,
    }));
    this.apply(ops);
  }

  /** Returns whether the key did something, so the view can prevent its default. */
  keyDown(input: KeyInput): boolean {
    if (this.#editing) return false;
    const key = input.key.toLowerCase();
    if (input.metaOrCtrl) {
      if (key === "z") {
        if (input.shiftKey) this.redo();
        else this.undo();
        return true;
      }
      if (key === "y") {
        this.redo();
        return true;
      }
      if (key === "a") {
        this.selectAll();
        return true;
      }
      return false;
    }
    if (input.altKey) return false;
    switch (key) {
      case "delete":
      case "backspace":
        this.deleteSelection();
        return true;
      case "escape":
        if (this.#gesture) this.pointerCancel();
        else if (this.#tool !== "select") this.setTool("select");
        else this.select([]);
        return true;
      case "enter": {
        const [only] = this.#selection;
        if (this.#selection.size === 1 && only !== undefined) {
          this.startEditing(only);
          return true;
        }
        return false;
      }
      case "arrowleft":
      case "arrowright":
      case "arrowup":
      case "arrowdown": {
        if (this.#selection.size === 0) return false;
        const step = input.shiftKey ? 10 : 1;
        this.nudge(
          key === "arrowleft" ? -step : key === "arrowright" ? step : 0,
          key === "arrowup" ? -step : key === "arrowdown" ? step : 0,
        );
        return true;
      }
      case "]":
        this.arrangeSelection("front");
        return true;
      case "[":
        this.arrangeSelection("back");
        return true;
    }
    const tool = TOOL_KEYS[key];
    if (tool !== undefined && !input.shiftKey) {
      this.setTool(tool);
      return true;
    }
    return false;
  }
}
