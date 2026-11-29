import {
  CANVAS_MAX_DEPTH,
  CANVAS_MAX_NODES,
  CANVAS_SCHEMA_VERSION,
  type CanvasAppliedOp,
  type CanvasDocument,
  type CanvasFrame,
  type CanvasId,
  type CanvasNode,
  type CanvasNodeInput,
  type CanvasNodePatch,
  type CanvasNodeType,
  type CanvasOp,
  type ProjectId,
} from "@t3tools/contracts";

import { CANVAS_ICONS } from "./icons.ts";

export type PatchKey = keyof CanvasNodePatch;

const COMMON = ["name", "x", "y", "opacity", "hidden", "absolute"] as const;
const BOX = [
  "width",
  "height",
  "widthMode",
  "heightMode",
  "fill",
  "border",
  "radius",
  "shadows",
] as const;
const SKETCH = ["stroke", "fill", "strokeWidth", "dash"] as const;

/** Which patch fields each node type has. */
export const PATCHABLE_KEYS: Readonly<Record<CanvasNodeType, ReadonlySet<PatchKey>>> = {
  frame: new Set<PatchKey>([
    ...COMMON,
    ...BOX,
    "layout",
    "gap",
    "padding",
    "align",
    "justify",
    "wrap",
    "clip",
  ]),
  text: new Set<PatchKey>([
    ...COMMON,
    "text",
    "width",
    "widthMode",
    "fontFamily",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "letterSpacing",
    "color",
    "textAlign",
    "italic",
    "decoration",
    "textTransform",
    "maxLines",
  ]),
  image: new Set<PatchKey>([...COMMON, ...BOX, "src", "fit"]),
  icon: new Set<PatchKey>([...COMMON, "icon", "size", "color", "strokeWidth"]),
  rect: new Set<PatchKey>([
    ...COMMON,
    ...SKETCH,
    "width",
    "height",
    "text",
    "fontSize",
    "cornerRadius",
  ]),
  ellipse: new Set<PatchKey>([...COMMON, ...SKETCH, "width", "height", "text", "fontSize"]),
  line: new Set<PatchKey>([...COMMON, ...SKETCH, "points", "startArrow", "endArrow"]),
  draw: new Set<PatchKey>([...COMMON, ...SKETCH, "points"]),
};

const SKETCH_TYPES: ReadonlySet<CanvasNodeType> = new Set(["rect", "ellipse", "line", "draw"]);
export const isSketchNode = (node: CanvasNode): boolean => SKETCH_TYPES.has(node.type);

/** What an absent optional field means. An undo writes these back explicitly. */
export const CANVAS_DEFAULTS = {
  name: "",
  opacity: 1,
  hidden: false,
  absolute: false,
  fill: null,
  border: null,
  radius: 0,
  shadows: [],
  layout: "none",
  gap: 0,
  padding: 0,
  align: "start",
  justify: "start",
  wrap: false,
  clip: true,
  fontFamily: "sans",
  fontSize: 16,
  sketchFontSize: 20,
  labelFontSize: 16,
  fontWeight: 400,
  lineHeight: 1.4,
  letterSpacing: 0,
  color: "ink",
  textAlign: "left",
  italic: false,
  decoration: "none",
  textTransform: "none",
  maxLines: null,
  fit: "cover",
  size: 24,
  iconStrokeWidth: 2,
  stroke: "ink",
  strokeWidth: 2,
  dash: "solid",
  text: "",
  cornerRadius: 0,
  startArrow: false,
  endArrow: false,
  width: 0,
} as const;

export function defaultFor(node: CanvasNode, key: PatchKey): unknown {
  switch (key) {
    case "widthMode":
      return node.type === "text" ? "hug" : "fixed";
    case "heightMode":
      return "fixed";
    case "fontSize":
      return node.type === "text" ? CANVAS_DEFAULTS.fontSize : CANVAS_DEFAULTS.labelFontSize;
    case "strokeWidth":
      return node.type === "icon" ? CANVAS_DEFAULTS.iconStrokeWidth : CANVAS_DEFAULTS.strokeWidth;
    default:
      return key in CANVAS_DEFAULTS
        ? CANVAS_DEFAULTS[key as keyof typeof CANVAS_DEFAULTS]
        : undefined;
  }
}

export function createCanvasDocument(input: {
  readonly id: CanvasId;
  readonly projectId: ProjectId;
  readonly name: string;
  readonly now: string;
}): CanvasDocument {
  return {
    schemaVersion: CANVAS_SCHEMA_VERSION,
    id: input.id,
    projectId: input.projectId,
    name: input.name,
    createdAt: input.now,
    updatedAt: input.now,
    revision: 0,
    nodes: [],
  };
}

/**
 * Upgrades a parsed document of an older schema version to the current one, before decoding.
 * Version 1 was a flat list; its `text` nodes kept their color in `stroke`.
 */
export function migrateCanvasDocument(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const document = raw as { schemaVersion?: unknown; nodes?: unknown };
  if (document.schemaVersion !== 1 || !Array.isArray(document.nodes)) return raw;
  const nodes = document.nodes.map((node: Record<string, unknown>) => {
    if (node?.type !== "text") return node;
    const { stroke, align, fill: _fill, strokeWidth: _width, dash: _dash, ...rest } = node;
    return {
      ...rest,
      fontSize: rest.fontSize ?? CANVAS_DEFAULTS.sketchFontSize,
      ...(stroke === undefined ? {} : { color: stroke }),
      ...(align === undefined ? {} : { textAlign: align }),
    };
  });
  return { ...document, schemaVersion: CANVAS_SCHEMA_VERSION, nodes };
}

export function* walkNodes(
  nodes: ReadonlyArray<CanvasNode>,
  parent: CanvasFrame | null = null,
): Generator<{ readonly node: CanvasNode; readonly parent: CanvasFrame | null }> {
  for (const node of nodes) {
    yield { node, parent };
    if (node.type === "frame") yield* walkNodes(node.children, node);
  }
}

export const countNodes = (nodes: ReadonlyArray<CanvasNode>): number => {
  let count = 0;
  for (const _ of walkNodes(nodes)) count += 1;
  return count;
};

export function findNode(nodes: ReadonlyArray<CanvasNode>, id: string): CanvasNode | null {
  for (const { node } of walkNodes(nodes)) if (node.id === id) return node;
  return null;
}

/** The chain of frames from the canvas down to `id`'s parent, outermost first. */
export function ancestorsOf(nodes: ReadonlyArray<CanvasNode>, id: string): CanvasFrame[] | null {
  for (const node of nodes) {
    if (node.id === id) return [];
    if (node.type === "frame") {
      const below = ancestorsOf(node.children, id);
      if (below !== null) return [node, ...below];
    }
  }
  return null;
}

/**
 * A mutable view of the tree for one batch. Untouched subtrees keep their object identity when
 * the tree is rebuilt, so views can skip re-rendering them.
 */
class WorkingTree {
  readonly #entries = new Map<
    string,
    { node: CanvasNode; parent: string | null; children: string[] | null }
  >();
  readonly #roots: string[] = [];
  readonly #dirty = new Set<string>();

  constructor(nodes: ReadonlyArray<CanvasNode>) {
    for (const { node, parent } of walkNodes(nodes)) {
      this.#entries.set(node.id, {
        node,
        parent: parent?.id ?? null,
        children: node.type === "frame" ? node.children.map((child) => child.id) : null,
      });
      if (parent === null) this.#roots.push(node.id);
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  has(id: string): boolean {
    return this.#entries.has(id);
  }

  get(id: string): CanvasNode | undefined {
    return this.#entries.get(id)?.node;
  }

  parentOf(id: string): string | null {
    return this.#entries.get(id)?.parent ?? null;
  }

  siblings(parent: string | null): string[] | null {
    return parent === null ? this.#roots : (this.#entries.get(parent)?.children ?? null);
  }

  depthOf(id: string | null): number {
    let depth = 0;
    for (let current = id; current !== null; current = this.parentOf(current)) depth += 1;
    return depth;
  }

  isWithin(id: string, ancestor: string): boolean {
    for (let current: string | null = id; current !== null; current = this.parentOf(current)) {
      if (current === ancestor) return true;
    }
    return false;
  }

  #touch(id: string | null): void {
    for (let current = id; current !== null && !this.#dirty.has(current);) {
      this.#dirty.add(current);
      current = this.parentOf(current);
    }
  }

  setNode(id: string, node: CanvasNode): void {
    const entry = this.#entries.get(id);
    if (!entry) return;
    entry.node = node;
    this.#touch(id);
  }

  /** Inserts a subtree whose ids the caller already checked. */
  insert(node: CanvasNode, parent: string | null, index: number): void {
    const list = this.siblings(parent);
    if (list === null) return;
    for (const { node: entry, parent: owner } of walkNodes([node])) {
      this.#entries.set(entry.id, {
        node: entry,
        parent: owner?.id ?? parent,
        children: entry.type === "frame" ? entry.children.map((child) => child.id) : null,
      });
      this.#dirty.add(entry.id);
    }
    list.splice(index, 0, node.id);
    this.#touch(parent);
  }

  remove(id: string): void {
    const parent = this.parentOf(id);
    const list = this.siblings(parent);
    const node = this.build(id);
    if (list === null || node === null) return;
    list.splice(list.indexOf(id), 1);
    for (const { node: entry } of walkNodes([node])) this.#entries.delete(entry.id);
    this.#touch(parent);
  }

  relocate(id: string, parent: string | null, index: number): void {
    const entry = this.#entries.get(id);
    const from = this.siblings(entry?.parent ?? null);
    const to = this.siblings(parent);
    if (!entry || from === null || to === null) return;
    this.#touch(entry.parent);
    from.splice(from.indexOf(id), 1);
    to.splice(Math.min(index, to.length), 0, id);
    entry.parent = parent;
    // Dirty nodes have dirty ancestors; the new ones are not yet.
    this.#dirty.add(id);
    this.#touch(parent);
  }

  build(id: string): CanvasNode | null {
    const entry = this.#entries.get(id);
    if (!entry) return null;
    if (!this.#dirty.has(id) || entry.children === null) return entry.node;
    const children = entry.children
      .map((child) => this.build(child))
      .filter((child) => child !== null);
    return { ...(entry.node as CanvasFrame), children };
  }

  roots(): CanvasNode[] {
    return this.#roots.map((id) => this.build(id)).filter((node) => node !== null);
  }
}

export interface ApplyOptions {
  /**
   * Strict rejects the whole batch on the first op that does not fit (agents, which should hear
   * about their mistakes). Lenient skips such ops, which is what concurrent clients need: a node
   * another client deleted, or a pending add the server already has.
   */
  readonly mode: "strict" | "lenient";
  readonly newId: () => string;
}

export type ApplyResult =
  | {
      readonly ok: true;
      readonly nodes: ReadonlyArray<CanvasNode>;
      /** The ops as applied, with ids, parents and indexes filled in. */
      readonly applied: ReadonlyArray<CanvasAppliedOp>;
      /** Ops that undo `applied`, in the order to apply them. */
      readonly inverse: ReadonlyArray<CanvasAppliedOp>;
    }
  | { readonly ok: false; readonly error: string };

const clampIndex = (index: number | undefined, length: number) =>
  index === undefined ? length : Math.max(0, Math.min(length, Math.trunc(index)));

const subtreeDepth = (node: CanvasNodeInput): number =>
  node.type === "frame" && node.children && node.children.length > 0
    ? 1 + Math.max(...node.children.map(subtreeDepth))
    : 1;

/** Assigns ids and fills in `children`, rejecting ids already used here or in the tree. */
function materialize(
  input: CanvasNodeInput,
  tree: WorkingTree,
  seen: Set<string>,
  newId: () => string,
): CanvasNode | string {
  const id = input.id ?? newId();
  if (tree.has(id) || seen.has(id)) return `a node with id "${id}" already exists`;
  seen.add(id);
  if (input.type === "icon" && !(input.icon in CANVAS_ICONS)) {
    return `unknown icon "${input.icon}"; canvas_read's guide lists the icon names`;
  }
  if (isSketchNode(input as CanvasNode) && typeof (input as { fill?: unknown }).fill === "object") {
    if ((input as { fill?: unknown }).fill !== null) {
      return `a ${input.type} node's fill is a color, not a gradient`;
    }
  }
  if (input.type !== "frame") return { ...input, id } as CanvasNode;
  const children: CanvasNode[] = [];
  for (const child of input.children ?? []) {
    const built = materialize(child, tree, seen, newId);
    if (typeof built === "string") return built;
    children.push(built);
  }
  return { ...input, id, children };
}

const describe = (index: number, op: CanvasOp | CanvasAppliedOp, message: string) =>
  `ops[${index}] (${op.op}): ${message}`;

export function applyOps(
  current: ReadonlyArray<CanvasNode>,
  ops: ReadonlyArray<CanvasOp | CanvasAppliedOp>,
  options: ApplyOptions,
): ApplyResult {
  const tree = new WorkingTree(current);
  const applied: CanvasAppliedOp[] = [];
  const inverse: CanvasAppliedOp[] = [];

  const asParent = (parentId: string | null | undefined): string | null | "invalid" => {
    if (parentId === undefined || parentId === null) return null;
    return tree.get(parentId)?.type === "frame" ? parentId : "invalid";
  };

  for (const [opIndex, op] of ops.entries()) {
    const fail = (message: string): ApplyResult | null =>
      options.mode === "strict" ? { ok: false, error: describe(opIndex, op, message) } : null;

    switch (op.op) {
      case "add": {
        const parent = asParent(op.parentId);
        if (parent === "invalid") {
          const failure = fail(`parent "${op.parentId}" is not a frame on this canvas`);
          if (failure) return failure;
          continue;
        }
        if (tree.depthOf(parent) + subtreeDepth(op.node) > CANVAS_MAX_DEPTH) {
          const failure = fail(`frames nest at most ${CANVAS_MAX_DEPTH} deep`);
          if (failure) return failure;
          continue;
        }
        const node = materialize(op.node, tree, new Set(), options.newId);
        if (typeof node === "string") {
          const failure = fail(node);
          if (failure) return failure;
          continue;
        }
        if (tree.size + countNodes([node]) > CANVAS_MAX_NODES) {
          const failure = fail(`a canvas holds at most ${CANVAS_MAX_NODES} nodes`);
          if (failure) return failure;
          continue;
        }
        const index = clampIndex(op.index, tree.siblings(parent)?.length ?? 0);
        tree.insert(node, parent, index);
        applied.push({ op: "add", node, parentId: parent, index });
        inverse.push({ op: "delete", id: node.id });
        break;
      }
      case "update": {
        const node = tree.get(op.id);
        if (node === undefined) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        const allowed = PATCHABLE_KEYS[node.type];
        const set: Record<string, unknown> = {};
        const previous: Record<string, unknown> = {};
        let problem: string | null = null;
        for (const [key, value] of Object.entries(op.set)) {
          if (value === undefined) continue;
          if (!allowed.has(key as PatchKey)) {
            problem = `a ${node.type} node has no "${key}"`;
          } else if (key === "icon" && !((value as string) in CANVAS_ICONS)) {
            problem = `unknown icon "${String(value)}"; canvas_read's guide lists the icon names`;
          } else if (
            key === "fill" &&
            isSketchNode(node) &&
            typeof value === "object" &&
            value !== null
          ) {
            problem = `a ${node.type} node's fill is a color, not a gradient`;
          }
          if (problem !== null) {
            const failure = fail(problem);
            if (failure) return failure;
            problem = null;
            continue;
          }
          set[key] = value;
          const before = (node as unknown as Record<string, unknown>)[key];
          previous[key] = before === undefined ? defaultFor(node, key as PatchKey) : before;
        }
        if (Object.keys(set).length === 0) continue;
        tree.setNode(op.id, { ...node, ...set } as CanvasNode);
        applied.push({ op: "update", id: op.id, set: set as CanvasNodePatch });
        inverse.push({ op: "update", id: op.id, set: previous as CanvasNodePatch });
        break;
      }
      case "delete": {
        if (!tree.has(op.id)) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        const parent = tree.parentOf(op.id);
        const index = tree.siblings(parent)?.indexOf(op.id) ?? 0;
        const node = tree.build(op.id)!;
        tree.remove(op.id);
        applied.push({ op: "delete", id: op.id });
        inverse.push({ op: "add", node, parentId: parent, index });
        break;
      }
      case "move": {
        const node = tree.get(op.id);
        if (node === undefined) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        const fromParent = tree.parentOf(op.id);
        const fromIndex = tree.siblings(fromParent)?.indexOf(op.id) ?? 0;
        const target = op.parentId === undefined ? fromParent : asParent(op.parentId);
        if (target === "invalid") {
          const failure = fail(`parent "${op.parentId}" is not a frame on this canvas`);
          if (failure) return failure;
          continue;
        }
        if (target !== null && tree.isWithin(target, op.id)) {
          const failure = fail("a frame cannot move into itself or its children");
          if (failure) return failure;
          continue;
        }
        const built = tree.build(op.id)!;
        if (tree.depthOf(target) + subtreeDepth(built) > CANVAS_MAX_DEPTH) {
          const failure = fail(`frames nest at most ${CANVAS_MAX_DEPTH} deep`);
          if (failure) return failure;
          continue;
        }
        const length = (tree.siblings(target)?.length ?? 0) - (target === fromParent ? 1 : 0);
        const index = clampIndex(op.index, length);
        const position = {
          ...(op.x === undefined ? {} : { x: op.x }),
          ...(op.y === undefined ? {} : { y: op.y }),
        };
        if (target === fromParent && index === fromIndex && Object.keys(position).length === 0) {
          continue;
        }
        tree.relocate(op.id, target, index);
        if (Object.keys(position).length > 0) tree.setNode(op.id, { ...node, ...position });
        applied.push({ op: "move", id: op.id, parentId: target, index, ...position });
        inverse.push({
          op: "move",
          id: op.id,
          parentId: fromParent,
          index: fromIndex,
          ...(op.x === undefined ? {} : { x: node.x }),
          ...(op.y === undefined ? {} : { y: node.y }),
        });
        break;
      }
    }
  }
  return { ok: true, nodes: tree.roots(), applied, inverse: inverse.toReversed() };
}

/** A short random id: a prefix and 10 base-36 characters. */
export function randomNodeId(prefix = "n"): string {
  const bytes = new Uint8Array(10);
  globalThis.crypto.getRandomValues(bytes);
  let id = "";
  for (const byte of bytes) id += (byte % 36).toString(36);
  return `${prefix}${id}`;
}
