# @t3tools/canvas

The canvas editor's core: the document model, edit ops, geometry, the shared SVG renderer, undo
history, and a framework-free editor store. The wire schema lives in
[`packages/contracts/src/canvas.ts`](../contracts/src/canvas.ts); this package is pure logic over it,
used by the server (`apps/server/src/canvas`, MCP tools) and the web client
(`apps/web/src/components/canvas`).

## Storage

A canvas belongs to a project and is one JSON file:

```
<stateDir>/canvases/<projectId>/<canvasId>.json
<stateDir>/canvases/<projectId>/.trash/<canvasId>-<ms>.json   # deleted canvases
```

Project ids that are not plain `[A-Za-z0-9_-]` are stored as `x-<base64url>`. Files are written
atomically (temp file, then rename). The server holds the authoritative copy in memory and writes
through on every edit; hand-editing a file while the server runs is not picked up.

## Document schema, version 1

```jsonc
{
  "schemaVersion": 1,
  "id": "cnvk3j9x0a2q1",
  "projectId": "…",
  "name": "Architecture",
  "createdAt": "2026-11-29T10:00:00.000Z",
  "updatedAt": "2026-11-29T10:05:00.000Z",
  "revision": 12, // +1 per applied edit
  "nodes": [
    // paint order: first is at the back
    {
      "id": "api",
      "type": "rect",
      "x": 0,
      "y": 0,
      "width": 160,
      "height": 80,
      "text": "API",
      "fill": "#a5d8ff",
    },
    { "id": "db", "type": "ellipse", "x": 260, "y": 0, "width": 120, "height": 80, "text": "DB" },
    {
      "id": "a1",
      "type": "line",
      "x": 160,
      "y": 40,
      "points": [
        [0, 0],
        [100, 0],
      ],
      "endArrow": true,
    },
    { "id": "t1", "type": "text", "x": 0, "y": 120, "text": "Requests flow right", "fontSize": 16 },
    {
      "id": "ink",
      "type": "draw",
      "x": 10,
      "y": 200,
      "points": [
        [0, 0],
        [4, 2],
        [9, 7],
      ],
    },
  ],
}
```

Every node has `id`, `type`, `x`, `y` (canvas units, +y down). Per type:

| type      | fields                                                                    |
| --------- | ------------------------------------------------------------------------- |
| `rect`    | `width`, `height`, `cornerRadius?`, `text?` (centered label), `fontSize?` |
| `ellipse` | `width`, `height` (its box), `text?`, `fontSize?`                         |
| `line`    | `points` (2+, relative to `x`,`y`), `startArrow?`, `endArrow?`            |
| `text`    | `text` (`\n` breaks lines, no wrapping), `fontSize?`, `align?`            |
| `draw`    | `points` (freehand, relative to `x`,`y`)                                  |

Style fields, optional on every node: `stroke` (outline, line and text color), `fill` (`null` is
none), `strokeWidth`, `opacity`, `dash` (`solid` | `dashed` | `dotted`). Colors are `"ink"` (the
theme's foreground) or hex. An absent field means its default (`CANVAS_DEFAULTS` in
`src/document.ts`), so files only carry what differs.

## Edits

Every change, from a user or an agent, is a batch of ops applied in order as one revision:

```ts
{ op: "add", node, index? }          // id optional on input; index = paint position, default front
{ op: "update", id, set: { ... } }   // only fields the node's type has
{ op: "delete", id }
{ op: "reorder", id, index }
```

`applyOps` returns the ops as applied (ids and indexes filled in) and their inverse, which is what
undo applies. Agents' batches are strict (any bad op fails the batch); clients' batches are lenient
(ops on nodes another client deleted are skipped), because a client reapplies its unconfirmed
batches over newer server state. Ops address nodes by id and set fields last-writer-wins, so that
needs no transform.

Undo history is per client. A batch an agent makes becomes one undo step for every client that
has the canvas open when it lands.

## Changing the schema

Add optional fields freely: older documents stay valid and an absent field reads as its default.
Anything else (renaming a field, changing a meaning, structure like frames or groups) bumps
`CANVAS_SCHEMA_VERSION` and adds a migration on load in `apps/server/src/canvas/CanvasService.ts`
that rewrites version N-1 documents; the server then saves them in the new version.
