import type { CanvasAppliedOp } from "@t3tools/contracts";

/** One undo step: `forward` redoes it, `inverse` undoes it. */
export interface HistoryEntry {
  readonly forward: ReadonlyArray<CanvasAppliedOp>;
  readonly inverse: ReadonlyArray<CanvasAppliedOp>;
}

const LIMIT = 200;

/**
 * A linear undo stack of applied batches. Undo and redo hand back ops to apply as a new edit;
 * the caller records what that edit actually did with `settleUndo` / `settleRedo`, so a step
 * stays correct after other clients or agents changed the canvas in between.
 */
export class CanvasHistory {
  #undo: HistoryEntry[] = [];
  #redo: HistoryEntry[] = [];

  get canUndo(): boolean {
    return this.#undo.length > 0;
  }

  get canRedo(): boolean {
    return this.#redo.length > 0;
  }

  record(entry: HistoryEntry): void {
    if (entry.forward.length === 0) return;
    this.#undo.push(entry);
    if (this.#undo.length > LIMIT) this.#undo.shift();
    this.#redo = [];
  }

  /** Ops that undo the latest step, which the caller applies and then settles. */
  takeUndo(): ReadonlyArray<CanvasAppliedOp> | null {
    return this.#undo.pop()?.inverse ?? null;
  }

  takeRedo(): ReadonlyArray<CanvasAppliedOp> | null {
    return this.#redo.pop()?.forward ?? null;
  }

  /** What applying an undo did: redo replays its inverse. */
  settleUndo(applied: HistoryEntry): void {
    if (applied.forward.length === 0) return;
    this.#redo.push({ forward: applied.inverse, inverse: applied.forward });
  }

  settleRedo(applied: HistoryEntry): void {
    if (applied.forward.length === 0) return;
    this.#undo.push(applied);
  }

  clear(): void {
    this.#undo = [];
    this.#redo = [];
  }
}
