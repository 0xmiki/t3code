/**
 * Framework-free editor state: a view feeds it screen-space input and renders getSnapshot().
 * The view also measures what it drew (`CanvasLayoutProvider`), since layout is the browser's.
 * Pending local batches are reapplied over the last confirmed server document; see README.md.
 */
import type {
  CanvasAppliedOp,
  CanvasDocument,
  CanvasEvent,
  CanvasFrame,
  CanvasNode,
  CanvasNodeInput,
  CanvasNodePatch,
  CanvasOp,
  CanvasPoint,
} from "@t3tools/contracts";

import { applyOps, isSketchNode, randomNodeId, walkNodes } from "./document.ts";
import {
  type Box,
  boxContains,
  boxesIntersect,
  boxFromPoints,
  normalizePath,
  type Point,
  type ResizeHandle,
  resizeBox,
  resizePatch,
  round,
  type SketchNode,
  simplifyPoints,
  sketchBounds,
  unionBoxes,
} from "./geometry.ts";
import { CanvasHistory, type HistoryEntry } from "./history.ts";

export type CanvasTool =
  | "select"
  | "hand"
  | "frame"
  | "rect"
  | "ellipse"
  | "line"
  | "arrow"
  | "text"
  | "draw";

export const TOOL_KEYS: Readonly<Record<string, CanvasTool>> = {
  v: "select",
  h: "hand",
  f: "frame",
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

/** What the view measured: boxes in canvas coordinates, as drawn. */
export interface CanvasLayoutProvider {
  /** A sketch shape's box is its geometry, without stroke overhang. */
  readonly box: (id: string) => Box | null;
  /** Node ids under a canvas point, deepest first. */
  readonly hitChain: (point: Point) => ReadonlyArray<string>;
}

export interface TextEditing {
  readonly id: string;
  readonly isNew: boolean;
  /** Text nodes edit in place; sketch shape labels edit in an overlay. */
  readonly kind: "text" | "label";
  readonly text: string;
}

export interface NodeEntry {
  readonly node: CanvasNode;
  readonly parent: CanvasFrame | null;
}

export interface EditorSnapshot {
  readonly status: "loading" | "ready" | "deleted";
  readonly name: string;
  readonly nodes: ReadonlyArray<CanvasNode>;
  readonly index: ReadonlyMap<string, NodeEntry>;
  readonly selection: ReadonlySet<string>;
  readonly hover: string | null;
  readonly tool: CanvasTool;
  readonly viewport: Viewport;
  /** Marquee rectangle in canvas coordinates while brushing. */
  readonly marquee: Box | null;
  /** The frame a drag would drop into, when that is not the node's current parent. */
  readonly dropTarget: string | null;
  readonly editing: TextEditing | null;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly gesture: "none" | "pan" | "move" | "resize" | "marquee" | "create";
  /** The resize handle being dragged, or under the pointer, for the view's cursor. */
  readonly resizeHandle: ResizeHandle | null;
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
      /** Each node's drawn box when the drag began. */
      readonly boxes: ReadonlyMap<string, Box>;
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
      /** The artboard whose children it selects, or null for the canvas. */
      readonly within: string | null;
    }
  | {
      readonly kind: "create";
      readonly tool: "frame" | "rect" | "ellipse" | "line" | "arrow";
      readonly origin: Point;
      readonly screenOrigin: Point;
      readonly parent: string | null;
      readonly parentOrigin: Point;
    }
  | {
      readonly kind: "draw";
      readonly origin: Point;
      readonly points: CanvasPoint[];
      readonly parent: string | null;
      readonly parentOrigin: Point;
    };

interface PendingBatch {
  readonly batchId: string;
  readonly ops: ReadonlyArray<CanvasAppliedOp>;
  /** The revision the server answered with, once it has. */
  revision: number | null;
}

const MIN_ZOOM = 0.05;
const MAX_ZOOM = 16;
const HANDLE_PX = 8;
const EDGE_PX = 4;
const DRAG_THRESHOLD_PX = 3;
const EMPTY: Box = { x: 0, y: 0, width: 0, height: 0 };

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

const NO_LAYOUT: CanvasLayoutProvider = { box: () => null, hitChain: () => [] };

/** A copy of a subtree with fresh ids, for paste. */
export function withNewIds(node: CanvasNode): CanvasNode {
  const id = randomNodeId();
  return node.type === "frame"
    ? { ...node, id, children: node.children.map(withNewIds) }
    : ({ ...node, id } as CanvasNode);
}

const isFlowLayout = (frame: CanvasFrame | null | undefined): frame is CanvasFrame =>
  frame !== null && frame !== undefined && frame.layout !== undefined && frame.layout !== "none";

/** A node that joins its parent's auto layout rather than sitting at x, y. */
const flows = (node: CanvasNode, parent: CanvasFrame | null) =>
  isFlowLayout(parent) && !node.absolute && !isSketchNode(node);

export class CanvasEditor {
  readonly #transport: CanvasEditorTransport;
  readonly #onError: (error: unknown) => void;
  readonly #listeners = new Set<() => void>();
  readonly #history = new CanvasHistory();

  #layout: CanvasLayoutProvider = NO_LAYOUT;
  #confirmed: CanvasDocument | null = null;
  #deleted = false;
  #pending: PendingBatch[] = [];
  /** Confirmed plus pending. */
  #base: ReadonlyArray<CanvasNode> = [];
  #baseIndex: ReadonlyMap<string, NodeEntry> = new Map();
  /** What a gesture would do, shown over the base until it commits. */
  #previewOps: ReadonlyArray<CanvasOp> = [];
  #selection: ReadonlySet<string> = new Set();
  #hover: string | null = null;
  #hoverHandle: ResizeHandle | null = null;
  #tool: CanvasTool = "select";
  #viewport: Viewport = { x: 0, y: 0, zoom: 1 };
  #viewSize = { width: 0, height: 0 };
  #gesture: Gesture | null = null;
  #marquee: Box | null = null;
  #dropTarget: string | null = null;
  #editing: TextEditing | null = null;
  #spaceHeld = false;
  #fitOnLoad: boolean;
  #pendingFit: { readonly maxZoom?: number } | null = null;
  #snapshot: EditorSnapshot | null = null;

  constructor(options: {
    readonly transport: CanvasEditorTransport;
    readonly viewport?: Viewport | null;
    readonly onError?: (error: unknown) => void;
  }) {
    this.#transport = options.transport;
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
      let nodes = this.#base;
      let index = this.#baseIndex;
      if (this.#previewOps.length > 0) {
        const result = applyOps(this.#base, this.#previewOps, {
          mode: "lenient",
          newId: randomNodeId,
        });
        if (result.ok) {
          nodes = result.nodes;
          index = indexNodes(nodes);
        }
      }
      const gesture = this.#gesture;
      this.#snapshot = {
        status: this.#deleted ? "deleted" : this.#confirmed === null ? "loading" : "ready",
        name: this.#confirmed?.name ?? "",
        nodes,
        index,
        selection: this.#selection,
        hover: this.#hover,
        resizeHandle: gesture?.kind === "resize" ? gesture.handle : this.#hoverHandle,
        tool: this.#tool,
        viewport: this.#viewport,
        marquee: this.#marquee,
        dropTarget: this.#dropTarget,
        editing: this.#editing,
        canUndo: this.#history.canUndo,
        canRedo: this.#history.canRedo,
        gesture:
          gesture === null
            ? "none"
            : gesture.kind === "draw"
              ? "create"
              : gesture.kind === "move" && !gesture.started
                ? "none"
                : gesture.kind,
      };
    }
    return this.#snapshot;
  };

  #emit(): void {
    this.#snapshot = null;
    for (const listener of this.#listeners) listener();
  }

  setLayout(layout: CanvasLayoutProvider): void {
    this.#layout = layout;
  }

  /** A node's drawn box in canvas coordinates, as the view measured it. */
  boxOf(id: string): Box | null {
    return this.#layout.box(id);
  }

  // Server sync.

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
    this.#baseIndex = indexNodes(this.#base);
    if ([...this.#selection].some((id) => !this.#baseIndex.has(id))) {
      this.#selection = new Set([...this.#selection].filter((id) => this.#baseIndex.has(id)));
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

  // View.

  setViewSize(width: number, height: number): void {
    this.#viewSize = { width, height };
    this.layoutReady();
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

  /** Fits the selection, or everything when nothing is selected. */
  zoomToFit(options?: { readonly maxZoom?: number }): void {
    const ids = this.#selection.size > 0 ? [...this.#selection] : this.#base.map((node) => node.id);
    const box = unionBoxes(ids.map((id) => this.#layout.box(id)).filter((entry) => entry !== null));
    const { width, height } = this.#viewSize;
    // Before the view has a size or has drawn the nodes, fit once it has.
    if (width === 0 || height === 0 || (box === null && ids.length > 0)) {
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
        options?.maxZoom ?? 2,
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

  /** Re-runs a fit asked for before the view had a size or had drawn the nodes. */
  layoutReady(): void {
    const pending = this.#pendingFit;
    if (pending === null || this.#viewSize.width === 0 || this.#viewSize.height === 0) return;
    this.#pendingFit = null;
    this.zoomToFit(pending);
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

  setHover(id: string | null): void {
    if (this.#hover === id) return;
    this.#hover = id;
    this.#emit();
  }

  /** Selected ids without those inside another selected node, in paint order. */
  #topSelection(): string[] {
    const index = this.#baseIndex;
    const ids = [...this.#selection].filter((id) => {
      if (!index.has(id)) return false;
      for (
        let parent = index.get(id)?.parent;
        parent;
        parent = index.get(parent.id)?.parent ?? null
      ) {
        if (this.#selection.has(parent.id)) return false;
      }
      return true;
    });
    const order = new Map<string, number>();
    let position = 0;
    for (const id of index.keys()) order.set(id, position++);
    return ids.toSorted((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
  }

  selectionBox(): Box | null {
    return unionBoxes(
      [...this.#selection].map((id) => this.#layout.box(id)).filter((box) => box !== null),
    );
  }

  /** Whether handles can resize the selection: one node, or free siblings. */
  canResize(): boolean {
    const ids = this.#topSelection();
    if (ids.length === 1) return true;
    const parents = new Set(ids.map((id) => this.#baseIndex.get(id)?.parent ?? null));
    const [parent] = parents;
    return ids.length > 1 && parents.size === 1 && !isFlowLayout(parent);
  }

  #handleAt(screen: Point): ResizeHandle | null {
    const box = this.selectionBox();
    if (box === null || !this.canResize() || this.#editing) return null;
    for (const handle of HANDLES) {
      const position = this.toScreen(handlePosition(box, handle));
      if (
        Math.abs(position.x - screen.x) <= HANDLE_PX &&
        Math.abs(position.y - screen.y) <= HANDLE_PX
      ) {
        return handle;
      }
    }
    // The edges between handles resize too, as in other design tools.
    const topLeft = this.toScreen(box);
    const bottomRight = this.toScreen({ x: box.x + box.width, y: box.y + box.height });
    const near = (a: number, b: number) => Math.abs(a - b) <= EDGE_PX;
    const withinX = screen.x >= topLeft.x && screen.x <= bottomRight.x;
    const withinY = screen.y >= topLeft.y && screen.y <= bottomRight.y;
    if (withinX && near(screen.y, topLeft.y)) return "n";
    if (withinX && near(screen.y, bottomRight.y)) return "s";
    if (withinY && near(screen.x, topLeft.x)) return "w";
    if (withinY && near(screen.x, bottomRight.x)) return "e";
    return null;
  }

  /**
   * Which node a click picks, as in Figma: a top-level frame is an artboard whose children are
   * directly clickable; siblings of the selection stay clickable; meta-click goes deepest.
   */
  #pick(chain: ReadonlyArray<string>, deepest: boolean): string | null {
    if (chain.length === 0) return null;
    if (deepest) return chain[0]!;
    const index = this.#baseIndex;
    const contextParents = new Set(
      [...this.#selection].map((id) => index.get(id)?.parent?.id ?? null),
    );
    for (const id of chain) {
      const parent = index.get(id)?.parent?.id ?? null;
      if (parent !== null && contextParents.has(parent)) return id;
    }
    const top = chain.at(-1)!;
    if (index.get(top)?.node.type === "frame" && chain.length > 1) return chain.at(-2)!;
    return top;
  }

  /** The deepest frame under `point`, outside `excluding` and their children. */
  #containerAt(point: Point, excluding: ReadonlySet<string> = new Set()): string | null {
    const index = this.#baseIndex;
    for (const id of this.#layout.hitChain(point)) {
      const entry = index.get(id);
      if (entry?.node.type !== "frame" || excluding.has(id)) continue;
      let inside = false;
      for (let parent = entry.parent; parent; parent = index.get(parent.id)?.parent ?? null) {
        if (excluding.has(parent.id)) inside = true;
      }
      if (!inside) return id;
    }
    return null;
  }

  /** Where a frame's children are measured from: its inner top-left corner. */
  #originOf(parent: string | null): Point {
    if (parent === null) return { x: 0, y: 0 };
    const box = this.#layout.box(parent);
    const frame = this.#baseIndex.get(parent)?.node;
    const border = frame?.type === "frame" && frame.border ? frame.border.width : 0;
    return box ? { x: box.x + border, y: box.y + border } : { x: 0, y: 0 };
  }

  /** Where `point` falls among an auto-layout frame's children, by their drawn centers. */
  #flowIndex(parent: CanvasFrame, point: Point, excluding: ReadonlySet<string>): number {
    const row = parent.layout === "row";
    let index = 0;
    for (const child of parent.children) {
      if (excluding.has(child.id) || !flows(child, parent)) continue;
      const box = this.#layout.box(child.id);
      if (!box) continue;
      const center = row ? box.x + box.width / 2 : box.y + box.height / 2;
      if ((row ? point.x : point.y) > center) index += 1;
    }
    return index;
  }

  // Pointer.

  pointerDown(input: PointerInput): void {
    if (this.#editing) this.finishEditing();
    // A drag that is not a resize must not keep a resize cursor.
    this.#hoverHandle = null;
    const screen = { x: input.x, y: input.y };
    const point = this.toCanvas(screen);
    if (input.button === 1 || this.#spaceHeld || this.#tool === "hand") {
      this.#gesture = { kind: "pan", last: screen };
      this.#emit();
      return;
    }
    if (input.button !== 0) return;
    switch (this.#tool) {
      case "select":
        this.#pointerDownSelect(input, screen, point);
        break;
      case "frame":
      case "rect":
      case "ellipse":
      case "line":
      case "arrow": {
        const parent = this.#containerAt(point);
        this.#gesture = {
          kind: "create",
          tool: this.#tool,
          origin: point,
          screenOrigin: screen,
          parent,
          parentOrigin: this.#originOf(parent),
        };
        break;
      }
      case "draw": {
        const parent = this.#containerAt(point);
        this.#gesture = {
          kind: "draw",
          origin: point,
          points: [[0, 0]],
          parent,
          parentOrigin: this.#originOf(parent),
        };
        break;
      }
      case "text":
        this.#startNewText(point);
        this.#tool = "select";
        break;
    }
    this.#emit();
  }

  /** Starts moving a node picked outside the canvas hit-test, such as an artboard's label. */
  pointerDownOn(id: string, input: PointerInput): void {
    if (this.#editing) this.finishEditing();
    this.#tool = "select";
    if (input.shiftKey) {
      const next = new Set(this.#selection);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      this.#selection = next;
    } else if (!this.#selection.has(id)) {
      this.#selection = new Set([id]);
    }
    this.#startMove(this.toCanvas(input), null);
    this.#emit();
  }

  #pointerDownSelect(input: PointerInput, screen: Point, point: Point): void {
    const handle = this.#handleAt(screen);
    const box = this.selectionBox();
    if (handle !== null && box !== null) {
      this.#gesture = {
        kind: "resize",
        origin: point,
        handle,
        from: box,
        ids: this.#topSelection(),
      };
      return;
    }
    const chain = this.#layout.hitChain(point);
    const picked = this.#pick(chain, input.metaOrCtrl);
    const base = input.shiftKey ? this.#selection : new Set<string>();
    if (picked === null) {
      this.#selection = base;
      this.#gesture = { kind: "marquee", origin: point, base, within: null };
      return;
    }
    const entry = this.#baseIndex.get(picked);
    // A press on an artboard's empty area brushes its children; a plain click selects it.
    if (
      entry?.node.type === "frame" &&
      entry.parent === null &&
      entry.node.children.length > 0 &&
      chain[0] === picked &&
      !this.#selection.has(picked)
    ) {
      this.#selection = base;
      this.#gesture = { kind: "marquee", origin: point, base, within: picked };
      return;
    }
    let toggleOff: string | null = null;
    if (input.shiftKey) {
      if (this.#selection.has(picked)) toggleOff = picked;
      else this.#selection = new Set([...this.#selection, picked]);
    } else if (!this.#selection.has(picked)) {
      this.#selection = new Set([picked]);
    }
    this.#startMove(point, toggleOff);
  }

  #startMove(point: Point, toggleOff: string | null): void {
    const ids = this.#topSelection();
    const boxes = new Map<string, Box>();
    for (const id of ids) {
      const box = this.#layout.box(id);
      if (box) boxes.set(id, box);
    }
    this.#gesture = { kind: "move", origin: point, started: false, ids, boxes, toggleOff };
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
        this.#previewOps = this.#moveOps(gesture, point, false);
        break;
      }
      case "resize":
        this.#previewOps = this.#resizeOps(gesture, point, input.shiftKey);
        break;
      case "marquee": {
        const box = boxFromPoints(gesture.origin, point);
        this.#marquee = box;
        const within = gesture.within === null ? null : this.#baseIndex.get(gesture.within)?.node;
        const candidates =
          gesture.within === null ? this.#base : within?.type === "frame" ? within.children : [];
        const hits = candidates
          .filter((node) => {
            const nodeBox = this.#layout.box(node.id);
            return nodeBox !== null && boxesIntersect(box, nodeBox);
          })
          .map((node) => node.id);
        this.#selection = new Set([...gesture.base, ...hits]);
        break;
      }
      case "create":
        this.#previewOps = [
          {
            op: "add",
            node: this.#shapeDraft(gesture, point, input.shiftKey),
            parentId: gesture.parent,
          },
        ];
        break;
      case "draw": {
        const last = gesture.points.at(-1)!;
        const next: CanvasPoint = [point.x - gesture.origin.x, point.y - gesture.origin.y];
        if (Math.hypot(next[0] - last[0], next[1] - last[1]) * this.#viewport.zoom < 1) return;
        gesture.points.push(next);
        this.#previewOps = [
          { op: "add", node: this.#drawDraft(gesture), parentId: gesture.parent },
        ];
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
          this.#previewOps = [];
          if (gesture.toggleOff !== null) {
            this.#selection = new Set(
              [...this.#selection].filter((id) => id !== gesture.toggleOff),
            );
          }
          break;
        }
        const ops = this.#moveOps(gesture, point, true);
        this.#previewOps = [];
        this.#dropTarget = null;
        this.apply(ops);
        break;
      }
      case "resize": {
        const ops = this.#resizeOps(gesture, point, input.shiftKey);
        this.#previewOps = [];
        this.apply(ops);
        break;
      }
      case "marquee":
        this.#marquee = null;
        if (
          gesture.within !== null &&
          Math.hypot(point.x - gesture.origin.x, point.y - gesture.origin.y) * this.#viewport.zoom <
            DRAG_THRESHOLD_PX
        ) {
          this.#selection = new Set([gesture.within]);
        }
        break;
      case "create": {
        const clicked =
          Math.hypot(input.x - gesture.screenOrigin.x, input.y - gesture.screenOrigin.y) <
          DRAG_THRESHOLD_PX;
        const draft = !clicked
          ? this.#shapeDraft(gesture, point, input.shiftKey)
          : gesture.tool === "line" || gesture.tool === "arrow"
            ? null
            : this.#shapeDraft(gesture, this.#defaultCorner(gesture), false);
        this.#previewOps = [];
        if (draft) {
          this.apply([{ op: "add", node: draft, parentId: gesture.parent }]);
          this.#selection = new Set([draft.id]);
        }
        this.#tool = "select";
        break;
      }
      case "draw":
        this.#previewOps = [];
        if (gesture.points.length > 1) {
          const points = simplifyPoints(gesture.points, 0.75 / this.#viewport.zoom);
          this.apply([
            {
              op: "add",
              node: { ...this.#drawDraft(gesture), ...this.#localPath(gesture, points) },
              parentId: gesture.parent,
            },
          ]);
        }
        break;
    }
    this.#emit();
  }

  pointerCancel(): void {
    this.#gesture = null;
    this.#previewOps = [];
    this.#marquee = null;
    this.#dropTarget = null;
    this.#emit();
  }

  /** Hover highlights what a click would pick. */
  pointerHover(input: PointerInput): void {
    const handle = this.#gesture === null && this.#tool === "select" ? this.#handleAt(input) : null;
    if (handle !== this.#hoverHandle) {
      this.#hoverHandle = handle;
      this.#emit();
    }
    if (this.#gesture !== null || this.#tool !== "select" || handle !== null) {
      this.setHover(null);
      return;
    }
    this.setHover(this.#pick(this.#layout.hitChain(this.toCanvas(input)), input.metaOrCtrl));
  }

  /** Double-click goes one level into the selection, or edits text. */
  doubleClick(input: PointerInput): void {
    const point = this.toCanvas({ x: input.x, y: input.y });
    const chain = this.#layout.hitChain(point);
    if (chain.length === 0) {
      this.#startNewText(point);
      this.#emit();
      return;
    }
    const selected = chain.find((id) => this.#selection.has(id));
    const current = selected ?? this.#pick(chain, false);
    const node = current === null ? undefined : this.#baseIndex.get(current)?.node;
    if (
      current !== null &&
      (node?.type === "text" || node?.type === "rect" || node?.type === "ellipse")
    ) {
      this.startEditing(current);
      return;
    }
    const at = current === null ? -1 : chain.indexOf(current);
    const deeper = at > 0 ? chain[at - 1] : undefined;
    if (deeper !== undefined) {
      this.select([deeper]);
      if (this.#baseIndex.get(deeper)?.node.type === "text") this.startEditing(deeper);
    }
  }

  wheel(input: {
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    zoom: boolean;
    /** Shift turns a vertical wheel into a sideways pan. */
    horizontal?: boolean;
  }): void {
    if (input.zoom) {
      this.zoomAt({ x: input.x, y: input.y }, Math.exp(-input.deltaY * 0.01));
      return;
    }
    // macOS already swaps the axes for Shift; other platforms send the wheel as deltaY.
    if (input.horizontal && input.deltaX === 0) {
      this.panBy(input.deltaY, 0);
      return;
    }
    this.panBy(input.deltaX, input.deltaY);
  }

  /**
   * A drag reorders a node inside its auto layout, moves a free node, or, once the pointer is
   * over another frame, drops the node into it. Before the drop, a leaving node follows the
   * pointer where it can and `dropTarget` names the frame it would land in.
   */
  #moveOps(gesture: Extract<Gesture, { kind: "move" }>, point: Point, final: boolean): CanvasOp[] {
    const dx = point.x - gesture.origin.x;
    const dy = point.y - gesture.origin.y;
    const moving = new Set(gesture.ids);
    const target = this.#containerAt(point, moving);
    const ops: CanvasOp[] = [];
    let dropTarget: string | null = null;
    for (const id of gesture.ids) {
      const entry = this.#baseIndex.get(id);
      if (!entry) continue;
      const { node, parent } = entry;
      const parentId = parent?.id ?? null;
      const flowing = flows(node, parent);
      const stillInside =
        flowing && parent !== null && boxContains(this.#layout.box(parent.id) ?? EMPTY, point);
      if (target !== parentId && !stillInside) {
        dropTarget = target;
        if (!final) {
          if (!flowing) ops.push(this.#translate(node, dx, dy));
          continue;
        }
        const targetFrame = target === null ? null : (this.#baseIndex.get(target)?.node ?? null);
        if (targetFrame?.type === "frame" && flows(node, targetFrame)) {
          ops.push({
            op: "move",
            id,
            parentId: target,
            index: this.#flowIndex(targetFrame, point, moving),
          });
          continue;
        }
        const origin = this.#originOf(target);
        const drawn = gesture.boxes.get(id) ?? { x: node.x, y: node.y, width: 0, height: 0 };
        // A sketch shape's x, y is its points' origin, which need not be its box corner.
        const bounds = isSketchNode(node) ? sketchBounds(node as SketchNode) : null;
        const shift = bounds ? { x: bounds.x - node.x, y: bounds.y - node.y } : { x: 0, y: 0 };
        ops.push({
          op: "move",
          id,
          parentId: target,
          x: round(drawn.x + dx - origin.x - shift.x),
          y: round(drawn.y + dy - origin.y - shift.y),
        });
        continue;
      }
      if (flowing && gesture.ids.length === 1) {
        ops.push({ op: "move", id, index: this.#flowIndex(parent!, point, moving) });
      } else if (!flowing) {
        ops.push(this.#translate(node, dx, dy));
      }
    }
    this.#dropTarget = final ? null : dropTarget;
    return ops;
  }

  #translate(node: CanvasNode, dx: number, dy: number): CanvasOp {
    return { op: "update", id: node.id, set: { x: round(node.x + dx), y: round(node.y + dy) } };
  }

  #resizeOps(
    gesture: Extract<Gesture, { kind: "resize" }>,
    point: Point,
    keepAspect: boolean,
  ): CanvasOp[] {
    const to = resizeBox(
      gesture.from,
      gesture.handle,
      point.x - gesture.origin.x,
      point.y - gesture.origin.y,
      keepAspect,
    );
    const horizontal = gesture.handle.includes("e") || gesture.handle.includes("w");
    const vertical = gesture.handle.includes("n") || gesture.handle.includes("s");
    const ops: CanvasOp[] = [];
    for (const id of gesture.ids) {
      const entry = this.#baseIndex.get(id);
      if (!entry) continue;
      const { node, parent } = entry;
      const flowing = flows(node, parent);
      // Boxes are measured in canvas coordinates; nodes store them relative to the parent.
      const origin = this.#originOf(parent?.id ?? null);
      const local = (box: Box): Box => ({ ...box, x: box.x - origin.x, y: box.y - origin.y });
      const set: Record<string, unknown> = {};
      if (gesture.ids.length > 1) {
        const drawn = this.#layout.box(id);
        const placed =
          isSketchNode(node) || drawn === null
            ? node
            : ({ ...node, x: drawn.x - origin.x, y: drawn.y - origin.y } as CanvasNode);
        Object.assign(set, resizePatch(placed, local(gesture.from), local(to)));
      } else {
        const target = local(to);
        const position = flowing ? {} : { x: round(target.x), y: round(target.y) };
        if (isSketchNode(node)) {
          Object.assign(set, resizePatch(node, sketchBounds(node as SketchNode), target));
        } else if (node.type === "text") {
          if (horizontal) Object.assign(set, { width: round(target.width), widthMode: "fixed" });
          Object.assign(set, position);
        } else if (node.type === "icon") {
          set.size = round(Math.max(4, Math.min(1_024, Math.max(target.width, target.height))));
          Object.assign(set, position);
        } else {
          if (horizontal) Object.assign(set, { width: round(target.width), widthMode: "fixed" });
          if (vertical) Object.assign(set, { height: round(target.height), heightMode: "fixed" });
          Object.assign(set, position);
        }
      }
      if (Object.keys(set).length > 0) ops.push({ op: "update", id, set: set as CanvasNodePatch });
    }
    return ops;
  }

  #defaultCorner(gesture: Extract<Gesture, { kind: "create" }>): Point {
    const size =
      gesture.tool === "frame"
        ? gesture.parent === null
          ? { width: 390, height: 844 }
          : { width: 120, height: 80 }
        : { width: 160, height: 100 };
    return { x: gesture.origin.x + size.width, y: gesture.origin.y + size.height };
  }

  #draftId(): string {
    const existing = this.#previewOps[0];
    return existing?.op === "add" && existing.node.id ? existing.node.id : randomNodeId();
  }

  #shapeDraft(
    gesture: Extract<Gesture, { kind: "create" }>,
    point: Point,
    constrain: boolean,
  ): CanvasNodeInput & { readonly id: string } {
    const id = this.#draftId();
    const ox = gesture.parentOrigin.x;
    const oy = gesture.parentOrigin.y;
    if (gesture.tool === "line" || gesture.tool === "arrow") {
      let dx = point.x - gesture.origin.x;
      let dy = point.y - gesture.origin.y;
      if (constrain) {
        const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
        const length = Math.hypot(dx, dy);
        dx = Math.cos(angle) * length;
        dy = Math.sin(angle) * length;
      }
      const path = normalizePath(gesture.origin.x - ox, gesture.origin.y - oy, [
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
    const geometry = {
      // Drawn shapes land on whole units, as designers expect to read them back.
      x: Math.round(box.x - ox),
      y: Math.round(box.y - oy),
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
    };
    if (gesture.tool === "frame") {
      const frames = [...this.#baseIndex.values()].filter((entry) => entry.node.type === "frame");
      return {
        id,
        type: "frame",
        name: `Frame ${frames.length + 1}`,
        ...geometry,
        fill: "#ffffff",
        children: [],
      };
    }
    return { id, type: gesture.tool, ...geometry };
  }

  #localPath(gesture: Extract<Gesture, { kind: "draw" }>, points: ReadonlyArray<CanvasPoint>) {
    return normalizePath(
      gesture.origin.x - gesture.parentOrigin.x,
      gesture.origin.y - gesture.parentOrigin.y,
      points,
    );
  }

  #drawDraft(gesture: Extract<Gesture, { kind: "draw" }>): CanvasNodeInput & { id: string } {
    const points =
      gesture.points.length >= 2 ? gesture.points : [...gesture.points, ...gesture.points];
    return { id: this.#draftId(), type: "draw", ...this.#localPath(gesture, points) };
  }

  // Text.

  #startNewText(point: Point): void {
    const parent = this.#containerAt(point);
    const origin = this.#originOf(parent);
    const id = randomNodeId();
    this.#previewOps = [
      {
        op: "add",
        node: {
          id,
          type: "text",
          x: round(point.x - origin.x),
          y: round(point.y - origin.y),
          text: "",
        },
        parentId: parent,
      },
    ];
    this.#selection = new Set([id]);
    this.#editing = { id, isNew: true, kind: "text", text: "" };
  }

  startEditing(id: string): void {
    const node = this.#baseIndex.get(id)?.node;
    if (!node || (node.type !== "text" && node.type !== "rect" && node.type !== "ellipse")) return;
    this.#selection = new Set([id]);
    this.#editing = {
      id,
      isNew: false,
      kind: node.type === "text" ? "text" : "label",
      text: node.text ?? "",
    };
    this.#emit();
  }

  /** Keeps the live text so a commit from outside (a click elsewhere) has it. */
  updateEditingText(text: string): void {
    if (this.#editing === null) return;
    this.#editing = { ...this.#editing, text };
    // In-place text edits paint themselves; only the label overlay re-renders from state.
    if (this.#editing.kind === "label") this.#emit();
  }

  finishEditing(options?: { readonly cancel?: boolean; readonly text?: string }): void {
    const editing = this.#editing;
    if (editing === null) return;
    this.#editing = null;
    const text = options?.text ?? editing.text;
    if (editing.isNew) {
      const draft = this.#previewOps[0];
      this.#previewOps = [];
      if (!options?.cancel && text.trim() !== "" && draft?.op === "add") {
        this.apply([{ ...draft, node: { ...draft.node, text } as CanvasNodeInput }]);
        this.#selection = new Set([editing.id]);
      } else {
        this.#selection = new Set();
      }
      this.#emit();
      return;
    }
    const node = this.#baseIndex.get(editing.id)?.node;
    if (options?.cancel) {
      this.#emit();
    } else if (node?.type === "text" && text.trim() === "") {
      this.apply([{ op: "delete", id: editing.id }]);
    } else if (
      (node?.type === "rect" || node?.type === "ellipse" || node?.type === "text") &&
      (node.text ?? "") !== text
    ) {
      this.apply([{ op: "update", id: editing.id, set: { text } }]);
    } else {
      this.#emit();
    }
  }

  // Commands.

  deleteSelection(): void {
    const ids = this.#topSelection();
    if (ids.length === 0) return;
    this.apply(ids.map((id): CanvasOp => ({ op: "delete", id })));
  }

  selectAll(): void {
    this.#tool = "select";
    const parents = new Set(
      [...this.#selection].map((id) => this.#baseIndex.get(id)?.parent ?? null),
    );
    const [parent] = parents;
    const scope = parents.size === 1 && parent ? parent.children : this.#base;
    this.select(scope.map((node) => node.id));
  }

  /** Selects the parent frame of the selection. */
  selectParent(): boolean {
    const [first] = this.#selection;
    const parent = first === undefined ? null : this.#baseIndex.get(first)?.parent;
    if (!parent) return false;
    this.select([parent.id]);
    return true;
  }

  selectFirstChild(): boolean {
    const [first] = this.#selection;
    const node = first === undefined ? undefined : this.#baseIndex.get(first)?.node;
    if (node?.type !== "frame" || node.children.length === 0) return false;
    this.select([node.children[0]!.id]);
    return true;
  }

  nudge(dx: number, dy: number): void {
    const ops = this.#topSelection().flatMap((id) => {
      const entry = this.#baseIndex.get(id);
      if (!entry || flows(entry.node, entry.parent)) return [];
      return [this.#translate(entry.node, dx, dy)];
    });
    this.apply(ops);
  }

  /** Brings the selection to the front, or sends it to the back, within its parent. */
  arrangeSelection(where: "front" | "back"): void {
    const ids = this.#topSelection();
    const ordered = where === "front" ? ids : ids.toReversed();
    this.apply(
      ordered.map((id): CanvasOp => {
        const siblings = this.#baseIndex.get(id)?.parent?.children ?? this.#base;
        return { op: "move", id, index: where === "front" ? siblings.length - 1 : 0 };
      }),
    );
  }

  /** Wraps the selected siblings in a new frame; "auto" picks a row or column layout. */
  wrapSelection(layout: "none" | "auto"): void {
    const ids = this.#topSelection();
    if (ids.length === 0) return;
    const parent = this.#baseIndex.get(ids[0]!)?.parent ?? null;
    if (ids.some((id) => (this.#baseIndex.get(id)?.parent ?? null) !== parent)) return;
    const origin = this.#originOf(parent?.id ?? null);
    const placed = ids.map((id) => {
      const node = this.#baseIndex.get(id)!.node;
      const box = this.#layout.box(id);
      // Children of an auto layout have no meaningful x, y: use where they were drawn.
      const position =
        box && flows(node, parent) ? { x: box.x - origin.x, y: box.y - origin.y } : node;
      return { id, box, x: position.x, y: position.y };
    });
    const union = unionBoxes(placed.map((entry) => entry.box).filter((box) => box !== null));
    if (union === null) return;
    const local = { x: round(union.x - origin.x), y: round(union.y - origin.y) };
    const direction = layout === "none" ? "none" : union.width >= union.height ? "row" : "column";
    const siblings = parent?.children ?? this.#base;
    const firstIndex = Math.min(...ids.map((id) => siblings.findIndex((node) => node.id === id)));
    const frameId = randomNodeId();
    const ordered =
      direction === "none"
        ? placed
        : placed.toSorted((a, b) => (direction === "row" ? a.x - b.x : a.y - b.y));
    this.apply([
      {
        op: "add",
        parentId: parent?.id ?? null,
        index: firstIndex,
        node: {
          id: frameId,
          type: "frame",
          name: direction === "none" ? "Frame" : "Auto layout",
          ...local,
          width: round(union.width),
          height: round(union.height),
          clip: false,
          ...(direction === "none"
            ? {}
            : { layout: direction, gap: 8, widthMode: "hug", heightMode: "hug" }),
          children: [],
        },
      },
      ...ordered.map((entry): CanvasOp =>
        direction === "none"
          ? {
              op: "move",
              id: entry.id,
              parentId: frameId,
              x: round(entry.x - local.x),
              y: round(entry.y - local.y),
            }
          : { op: "move", id: entry.id, parentId: frameId },
      ),
    ]);
    this.#selection = new Set([frameId]);
    this.#emit();
  }

  /** The selection as clipboard JSON. */
  copySelection(): string | null {
    const nodes = this.#topSelection()
      .map((id) => this.#baseIndex.get(id)?.node)
      .filter((node) => node !== undefined);
    return nodes.length === 0 ? null : JSON.stringify({ version: 2, nodes });
  }

  /** Pastes clipboard JSON beside the original, or into the selected frame. */
  paste(json: string): boolean {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch {
      return false;
    }
    const nodes = (parsed as { nodes?: unknown } | null)?.nodes;
    if (!Array.isArray(nodes) || nodes.length === 0) return false;
    const [only] = this.#selection;
    const selected = only === undefined ? undefined : this.#baseIndex.get(only);
    const parentId =
      this.#selection.size === 1 && selected?.node.type === "frame"
        ? selected.node.id
        : (selected?.parent?.id ?? null);
    const copies = (nodes as CanvasNode[]).map((node) => {
      const copy = withNewIds(node);
      return { ...copy, x: round(copy.x + 24), y: round(copy.y + 24) } as CanvasNode;
    });
    this.apply(copies.map((node): CanvasOp => ({ op: "add", node, parentId })));
    this.#selection = new Set(copies.map((node) => node.id));
    this.#emit();
    return true;
  }

  /** Adds an image at the view's center, or into the selected frame. */
  insertImage(src: string, size: { readonly width: number; readonly height: number }): void {
    const [only] = this.#selection;
    const target = only === undefined ? undefined : this.#baseIndex.get(only)?.node;
    const parentId = target?.type === "frame" ? target.id : null;
    const scale = Math.min(1, 480 / Math.max(size.width, size.height, 1));
    const width = round(size.width * scale);
    const height = round(size.height * scale);
    const center = this.toCanvas({ x: this.#viewSize.width / 2, y: this.#viewSize.height / 2 });
    const id = randomNodeId();
    this.apply([
      {
        op: "add",
        parentId,
        node: {
          id,
          type: "image",
          src,
          width,
          height,
          x: parentId === null ? round(center.x - width / 2) : 0,
          y: parentId === null ? round(center.y - height / 2) : 0,
        },
      },
    ]);
    this.#selection = new Set([id]);
    this.#emit();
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
      if ((key === "g" || key === "©") && input.altKey) {
        this.wrapSelection("none");
        return true;
      }
      return false;
    }
    if (input.altKey) return false;
    if (key === "a" && input.shiftKey && this.#selection.size > 0) {
      this.wrapSelection("auto");
      return true;
    }
    switch (key) {
      case "delete":
      case "backspace":
        this.deleteSelection();
        return true;
      case "escape":
        if (this.#gesture) this.pointerCancel();
        else if (this.#tool !== "select") this.setTool("select");
        else if (!this.selectParent()) this.select([]);
        return true;
      case "enter": {
        if (input.shiftKey) return this.selectParent();
        const [only] = this.#selection;
        const node = only === undefined ? undefined : this.#baseIndex.get(only)?.node;
        if (this.#selection.size !== 1 || only === undefined || !node) return false;
        if (node.type === "frame") return this.selectFirstChild();
        this.startEditing(only);
        return true;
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

function indexNodes(nodes: ReadonlyArray<CanvasNode>): ReadonlyMap<string, NodeEntry> {
  const index = new Map<string, NodeEntry>();
  for (const entry of walkNodes(nodes)) index.set(entry.node.id, entry);
  return index;
}
