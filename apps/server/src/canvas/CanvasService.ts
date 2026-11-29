import {
  CanvasDocument,
  CanvasError,
  type CanvasAppliedOp,
  type CanvasEditOrigin,
  type CanvasEvent,
  type CanvasId,
  type CanvasOp,
  type CanvasSummary,
  type ProjectId,
} from "@t3tools/contracts";
import {
  applyOps,
  countNodes,
  createCanvasDocument,
  migrateCanvasDocument,
  randomNodeId,
} from "@t3tools/canvas/document";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";

const parseJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeDocument = Schema.decodeUnknownEffect(CanvasDocument);
const encodeDocument = Schema.encodeEffect(fromJsonStringPretty(CanvasDocument));

export interface CanvasEditResult {
  readonly revision: number;
  readonly applied: ReadonlyArray<CanvasAppliedOp>;
}

export class CanvasService extends Context.Service<
  CanvasService,
  {
    readonly list: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<CanvasSummary>, CanvasError>;
    readonly read: (target: CanvasTarget) => Effect.Effect<CanvasDocument, CanvasError>;
    readonly create: (input: {
      readonly projectId: ProjectId;
      readonly name?: string | undefined;
    }) => Effect.Effect<CanvasSummary, CanvasError>;
    readonly rename: (
      input: CanvasTarget & { readonly name: string },
    ) => Effect.Effect<CanvasSummary, CanvasError>;
    readonly remove: (target: CanvasTarget) => Effect.Effect<void, CanvasError>;
    /**
     * Applies ops as one revision. `strict` fails the batch on the first op that does not fit;
     * `lenient` skips such ops, for clients whose edits race other clients'.
     */
    readonly edit: (
      input: CanvasTarget & {
        readonly batchId: string;
        readonly ops: ReadonlyArray<CanvasOp>;
        readonly origin: CanvasEditOrigin;
        readonly mode: "strict" | "lenient";
      },
    ) => Effect.Effect<CanvasEditResult, CanvasError>;
    /** The document, then every change to it. Counts as the canvas being open while it runs. */
    readonly subscribe: (target: CanvasTarget) => Stream.Stream<CanvasEvent, CanvasError>;
    readonly subscribeList: (
      projectId: ProjectId,
    ) => Stream.Stream<{ readonly canvases: ReadonlyArray<CanvasSummary> }, CanvasError>;
    /** The canvas a client opened most recently and still has open, if any. */
    readonly openCanvasId: (projectId: ProjectId) => Effect.Effect<CanvasId | null>;
  }
>()("t3/canvas/CanvasService") {}

export interface CanvasTarget {
  readonly projectId: ProjectId;
  readonly canvasId: CanvasId;
}

/** A path segment for a project id: ids are free-form strings, directory names are not. */
const projectSegment = (projectId: string) =>
  /^[A-Za-z0-9_-]{1,128}$/.test(projectId)
    ? projectId
    : `x-${Buffer.from(projectId, "utf8").toString("base64url")}`;

const keyOf = (target: CanvasTarget) => `${target.projectId}\u0000${target.canvasId}`;

const storageError = (cause: unknown) => new CanvasError({ reason: "storage", cause });

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const rootDir = path.join(config.stateDir, "canvases");
  const writes = yield* Semaphore.make(1);
  const events = yield* PubSub.unbounded<{ readonly key: string; readonly event: CanvasEvent }>();
  const listChanges = yield* PubSub.unbounded<ProjectId>();
  const cache = new Map<string, CanvasDocument>();
  /** Open subscriptions per canvas, and when the latest one opened. */
  const viewers = new Map<string, { count: number; openedAt: number }>();

  const projectDir = (projectId: ProjectId) => path.join(rootDir, projectSegment(projectId));
  const fileOf = (target: CanvasTarget) =>
    path.join(projectDir(target.projectId), `${target.canvasId}.json`);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const summarize = (document: CanvasDocument): CanvasSummary => ({
    id: document.id,
    name: document.name,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
    revision: document.revision,
    nodeCount: countNodes(document.nodes),
    open:
      (viewers.get(keyOf({ projectId: document.projectId, canvasId: document.id }))?.count ?? 0) >
      0,
  });

  const readFile = Effect.fn("CanvasService.readFile")(function* (file: string) {
    if (!(yield* fs.exists(file))) return null;
    // Older files upgrade in memory; the next save writes the current version.
    return yield* decodeDocument(
      migrateCanvasDocument(yield* parseJson(yield* fs.readFileString(file))),
    );
  }, Effect.mapError(storageError));

  const load = Effect.fn("CanvasService.load")(function* (target: CanvasTarget) {
    const cached = cache.get(keyOf(target));
    if (cached) return cached;
    const document = yield* readFile(fileOf(target));
    if (document === null) return yield* new CanvasError({ reason: "not-found" });
    if (document.id !== target.canvasId || document.projectId !== target.projectId) {
      return yield* new CanvasError({ reason: "storage", detail: "file does not match its path" });
    }
    cache.set(keyOf(target), document);
    return document;
  });

  // The temp name never ends in .json, so a listing never sees a half-written file.
  const save = Effect.fn("CanvasService.save")(function* (document: CanvasDocument) {
    const target = { projectId: document.projectId, canvasId: document.id };
    const file = fileOf(target);
    const staging = `${file}.tmp-${process.pid}`;
    const contents = yield* encodeDocument(document);
    yield* fs.makeDirectory(projectDir(document.projectId), { recursive: true }).pipe(
      Effect.andThen(fs.writeFileString(staging, contents)),
      Effect.andThen(fs.rename(staging, file)),
      Effect.tapError(() => fs.remove(staging, { force: true }).pipe(Effect.ignore)),
    );
    cache.set(keyOf(target), document);
  }, Effect.mapError(storageError));

  const list = Effect.fn("CanvasService.list")(function* (projectId: ProjectId) {
    const dir = projectDir(projectId);
    if (!(yield* fs.exists(dir).pipe(Effect.mapError(storageError)))) return [];
    const entries = yield* fs.readDirectory(dir).pipe(Effect.mapError(storageError));
    const summaries: CanvasSummary[] = [];
    for (const entry of entries) {
      const match = /^([A-Za-z0-9_-]{1,64})\.json$/.exec(entry);
      if (!match) continue;
      const document = yield* load({ projectId, canvasId: match[1] as CanvasId }).pipe(
        // One unreadable file should not hide the others.
        Effect.catchTags({
          CanvasError: (error) =>
            Effect.logWarning("Skipping unreadable canvas file", {
              entry,
              reason: error.reason,
            }).pipe(Effect.as(null)),
        }),
      );
      if (document) summaries.push(summarize(document));
    }
    return summaries.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  });

  const create = Effect.fn("CanvasService.create")(function* (input: {
    readonly projectId: ProjectId;
    readonly name?: string | undefined;
  }) {
    const document = createCanvasDocument({
      id: randomNodeId("cnv") as CanvasId,
      projectId: input.projectId,
      name: input.name?.trim() || "Untitled canvas",
      now: yield* nowIso,
    });
    yield* writes.withPermits(1)(save(document));
    yield* PubSub.publish(listChanges, input.projectId);
    return summarize(document);
  });

  const rename = Effect.fn("CanvasService.rename")(function* (
    input: CanvasTarget & { readonly name: string },
  ) {
    const name = input.name.trim();
    if (name === "")
      return yield* new CanvasError({ reason: "invalid-edit", detail: "name is empty" });
    const next = yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const document = yield* load(input);
        const renamed = { ...document, name, updatedAt: yield* nowIso };
        yield* save(renamed);
        return renamed;
      }),
    );
    yield* PubSub.publish(events, { key: keyOf(input), event: { type: "renamed", name } });
    yield* PubSub.publish(listChanges, input.projectId);
    return summarize(next);
  });

  // Moves the file into .trash rather than deleting it, so a mistaken delete can be recovered.
  const remove = Effect.fn("CanvasService.remove")(function* (target: CanvasTarget) {
    yield* writes.withPermits(1)(
      Effect.gen(function* () {
        yield* load(target);
        const trash = path.join(projectDir(target.projectId), ".trash");
        const stamp = yield* Clock.currentTimeMillis;
        yield* fs
          .makeDirectory(trash, { recursive: true })
          .pipe(
            Effect.andThen(
              fs.rename(fileOf(target), path.join(trash, `${target.canvasId}-${stamp}.json`)),
            ),
            Effect.mapError(storageError),
          );
        cache.delete(keyOf(target));
      }),
    );
    yield* PubSub.publish(events, { key: keyOf(target), event: { type: "deleted" } });
    yield* PubSub.publish(listChanges, target.projectId);
  });

  const edit = Effect.fn("CanvasService.edit")(function* (
    input: CanvasTarget & {
      readonly batchId: string;
      readonly ops: ReadonlyArray<CanvasOp>;
      readonly origin: CanvasEditOrigin;
      readonly mode: "strict" | "lenient";
    },
  ) {
    yield* Effect.annotateCurrentSpan({ opCount: input.ops.length, mode: input.mode });
    const outcome = yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const document = yield* load(input);
        const result = applyOps(document.nodes, input.ops, {
          mode: input.mode,
          newId: () => randomNodeId(),
        });
        if (!result.ok) {
          return yield* new CanvasError({ reason: "invalid-edit", detail: result.error });
        }
        if (result.applied.length === 0) {
          return { revision: document.revision, applied: [], updatedAt: document.updatedAt };
        }
        const next: CanvasDocument = {
          ...document,
          nodes: result.nodes,
          revision: document.revision + 1,
          updatedAt: yield* nowIso,
        };
        yield* save(next);
        return { revision: next.revision, applied: result.applied, updatedAt: next.updatedAt };
      }),
    );
    if (outcome.applied.length > 0) {
      yield* PubSub.publish(events, {
        key: keyOf(input),
        event: {
          type: "edit",
          revision: outcome.revision,
          batchId: input.batchId,
          origin: input.origin,
          ops: outcome.applied,
          updatedAt: outcome.updatedAt,
        },
      });
      yield* PubSub.publish(listChanges, input.projectId);
    }
    return { revision: outcome.revision, applied: outcome.applied } satisfies CanvasEditResult;
  });

  const trackViewer = (target: CanvasTarget) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const key = keyOf(target);
        const current = viewers.get(key);
        viewers.set(key, {
          count: (current?.count ?? 0) + 1,
          openedAt: yield* Clock.currentTimeMillis,
        });
        if (current === undefined || current.count === 0) {
          yield* PubSub.publish(listChanges, target.projectId);
        }
      }),
      () =>
        Effect.gen(function* () {
          const key = keyOf(target);
          const current = viewers.get(key);
          if (current === undefined) return;
          if (current.count <= 1) {
            viewers.delete(key);
            yield* PubSub.publish(listChanges, target.projectId);
          } else {
            viewers.set(key, { ...current, count: current.count - 1 });
          }
        }),
    );

  const subscribe = (target: CanvasTarget): Stream.Stream<CanvasEvent, CanvasError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const key = keyOf(target);
        // Subscribe before reading so no edit falls between the snapshot and the live events.
        const subscription = yield* PubSub.subscribe(events);
        const document = yield* load(target);
        yield* trackViewer(target);
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((entry) => entry.key === key),
          Stream.map((entry) => entry.event),
          // Edits already in the snapshot arrive here too.
          Stream.filter((event) => event.type !== "edit" || event.revision > document.revision),
        );
        const snapshot: CanvasEvent = { type: "snapshot", document };
        return Stream.concat(Stream.succeed(snapshot), live);
      }),
    );

  const subscribeList = (projectId: ProjectId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(listChanges);
        const initial = yield* list(projectId);
        const live = Stream.fromSubscription(subscription).pipe(
          Stream.filter((changed) => changed === projectId),
          Stream.mapEffect(() => list(projectId)),
        );
        return Stream.concat(Stream.succeed(initial), live).pipe(
          Stream.map((canvases) => ({ canvases })),
        );
      }),
    );

  const openCanvasId = (projectId: ProjectId) =>
    Effect.sync(() => {
      let best: { id: CanvasId; openedAt: number } | null = null;
      for (const [key, viewer] of viewers) {
        const [owner, canvasId] = key.split("\u0000") as [string, CanvasId];
        if (owner !== projectId || viewer.count === 0) continue;
        if (best === null || viewer.openedAt > best.openedAt)
          best = { id: canvasId, openedAt: viewer.openedAt };
      }
      return best?.id ?? null;
    });

  return CanvasService.of({
    list,
    read: load,
    create,
    rename,
    remove,
    edit,
    subscribe,
    subscribeList,
    openCanvasId,
  });
});

export const layer = Layer.effect(CanvasService, make);
