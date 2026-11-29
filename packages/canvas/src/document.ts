import {
  CANVAS_MAX_NODES,
  CANVAS_SCHEMA_VERSION,
  type CanvasAppliedOp,
  type CanvasDocument,
  type CanvasId,
  type CanvasNode,
  type CanvasNodePatch,
  type CanvasOp,
  type ProjectId,
} from "@t3tools/contracts";

export type PatchKey = keyof CanvasNodePatch;

const STYLE_KEYS = ["stroke", "fill", "strokeWidth", "opacity", "dash"] as const;

/** Which patch fields each node type has. */
export const PATCHABLE_KEYS: Readonly<Record<CanvasNode["type"], ReadonlySet<PatchKey>>> = {
  rect: new Set<PatchKey>([
    "x",
    "y",
    "width",
    "height",
    "text",
    "fontSize",
    "cornerRadius",
    ...STYLE_KEYS,
  ]),
  ellipse: new Set<PatchKey>(["x", "y", "width", "height", "text", "fontSize", ...STYLE_KEYS]),
  line: new Set<PatchKey>(["x", "y", "points", "startArrow", "endArrow", ...STYLE_KEYS]),
  text: new Set<PatchKey>(["x", "y", "text", "fontSize", "align", ...STYLE_KEYS]),
  draw: new Set<PatchKey>(["x", "y", "points", ...STYLE_KEYS]),
};

/** What an absent optional field means. An undo writes these back explicitly. */
export const CANVAS_DEFAULTS = {
  stroke: "ink",
  fill: null,
  strokeWidth: 2,
  opacity: 1,
  dash: "solid",
  text: "",
  fontSize: 20,
  labelFontSize: 16,
  align: "left",
  cornerRadius: 0,
  startArrow: false,
  endArrow: false,
} as const;

const defaultFor = (node: CanvasNode, key: PatchKey): unknown => {
  if (key === "fontSize") {
    return node.type === "text" ? CANVAS_DEFAULTS.fontSize : CANVAS_DEFAULTS.labelFontSize;
  }
  return key in CANVAS_DEFAULTS ? CANVAS_DEFAULTS[key as keyof typeof CANVAS_DEFAULTS] : undefined;
};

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
      /** The ops as applied, with ids and indexes filled in. */
      readonly applied: ReadonlyArray<CanvasAppliedOp>;
      /** Ops that undo `applied`, in the order to apply them. */
      readonly inverse: ReadonlyArray<CanvasAppliedOp>;
    }
  | { readonly ok: false; readonly error: string };

const clampIndex = (index: number | undefined, length: number) =>
  index === undefined ? length : Math.max(0, Math.min(length, Math.trunc(index)));

const describe = (index: number, op: CanvasOp, message: string) =>
  `ops[${index}] (${op.op}): ${message}`;

export function applyOps(
  current: ReadonlyArray<CanvasNode>,
  ops: ReadonlyArray<CanvasOp | CanvasAppliedOp>,
  options: ApplyOptions,
): ApplyResult {
  const nodes = [...current];
  const applied: CanvasAppliedOp[] = [];
  const inverse: CanvasAppliedOp[] = [];
  const indexOf = (id: string) => nodes.findIndex((node) => node.id === id);

  for (const [opIndex, op] of ops.entries()) {
    const fail = (message: string): ApplyResult | null =>
      options.mode === "strict" ? { ok: false, error: describe(opIndex, op, message) } : null;

    switch (op.op) {
      case "add": {
        const id = op.node.id ?? options.newId();
        if (indexOf(id) !== -1) {
          const failure = fail(`a node with id "${id}" already exists`);
          if (failure) return failure;
          continue;
        }
        if (nodes.length >= CANVAS_MAX_NODES) {
          const failure = fail(`the canvas already has ${CANVAS_MAX_NODES} nodes`);
          if (failure) return failure;
          continue;
        }
        const node = { ...op.node, id } as CanvasNode;
        const index = clampIndex(op.index, nodes.length);
        nodes.splice(index, 0, node);
        applied.push({ op: "add", node, index });
        inverse.push({ op: "delete", id });
        break;
      }
      case "update": {
        const index = indexOf(op.id);
        const node = nodes[index];
        if (node === undefined) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        const allowed = PATCHABLE_KEYS[node.type];
        const set: Record<string, unknown> = {};
        const previous: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(op.set)) {
          if (value === undefined) continue;
          if (!allowed.has(key as PatchKey)) {
            const failure = fail(`a ${node.type} node has no "${key}"`);
            if (failure) return failure;
            continue;
          }
          set[key] = value;
          const before = (node as Record<string, unknown>)[key];
          previous[key] = before === undefined ? defaultFor(node, key as PatchKey) : before;
        }
        if (Object.keys(set).length === 0) continue;
        nodes[index] = { ...node, ...set } as CanvasNode;
        applied.push({ op: "update", id: op.id, set: set as CanvasNodePatch });
        inverse.push({ op: "update", id: op.id, set: previous as CanvasNodePatch });
        break;
      }
      case "delete": {
        const index = indexOf(op.id);
        const node = nodes[index];
        if (node === undefined) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        nodes.splice(index, 1);
        applied.push({ op: "delete", id: op.id });
        inverse.push({ op: "add", node, index });
        break;
      }
      case "reorder": {
        const from = indexOf(op.id);
        const node = nodes[from];
        if (node === undefined) {
          const failure = fail(`no node with id "${op.id}"`);
          if (failure) return failure;
          continue;
        }
        nodes.splice(from, 1);
        const to = clampIndex(op.index, nodes.length);
        nodes.splice(to, 0, node);
        if (to === from) continue;
        applied.push({ op: "reorder", id: op.id, index: to });
        inverse.push({ op: "reorder", id: op.id, index: from });
        break;
      }
    }
  }
  return { ok: true, nodes, applied, inverse: inverse.toReversed() };
}

/** A short random id: 10 base-36 characters. */
export function randomNodeId(prefix = "n"): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  let id = "";
  for (const byte of bytes) id += (byte % 36).toString(36);
  return `${prefix}${id}`;
}
