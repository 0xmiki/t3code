# @t3tools/canvas

The canvas editor's core: the node tree and edit ops, one HTML/CSS renderer shared by the editor
and exports, the export page and layout inspector agents use, undo history, and a framework-free
editor store. The wire schema lives in [`packages/contracts/src/canvas.ts`](../contracts/src/canvas.ts);
this package is pure logic over it, used by the server (`apps/server/src/canvas`, MCP tools) and the
web client (`apps/web/src/components/canvas`).

## Why HTML/CSS

Design nodes render as HTML: a frame is a flexbox `div`, so auto layout, text wrapping, fonts,
shadows and gradients are the browser's, not ours to reimplement. The editor measures what it
drew (`CanvasLayoutProvider`) for selection and hit-testing, and agents get the same measurements
from headless Chrome (`exportPage` + `INSPECT_EXPRESSION`), so what an agent inspects is what the
user sees. Sketch shapes (rect, ellipse, line, draw) are positioned SVG inside that tree.

## Storage

A canvas belongs to a project and is one JSON file:

```
<stateDir>/canvases/<projectId>/<canvasId>.json
<stateDir>/canvases/<projectId>/.trash/<canvasId>-<ms>.json   # deleted canvases
```

Project ids that are not plain `[A-Za-z0-9_-]` are stored as `x-<base64url>`. Files are written
atomically (temp file, then rename). The server holds the authoritative copy in memory and writes
through on every edit; hand-editing a file while the server runs is not picked up.

## Document schema, version 2

```jsonc
{
  "schemaVersion": 2,
  "id": "cnvk3j9x0a2q1",
  "projectId": "…",
  "name": "Login flow",
  "createdAt": "2026-11-29T10:00:00.000Z",
  "updatedAt": "2026-11-29T10:05:00.000Z",
  "revision": 12, // +1 per applied edit
  "nodes": [
    {
      "id": "login",
      "type": "frame",
      "name": "Login · mobile",
      "x": 0,
      "y": 0,
      "width": 390,
      "height": 844,
      "layout": "column",
      "gap": 16,
      "padding": 24,
      "fill": "#ffffff",
      "children": [
        {
          "id": "title",
          "type": "text",
          "x": 0,
          "y": 0,
          "text": "Welcome back",
          "fontSize": 32,
          "fontWeight": 700,
        },
        {
          "id": "submit",
          "type": "frame",
          "x": 0,
          "y": 0,
          "width": 0,
          "height": 48,
          "widthMode": "fill",
          "layout": "row",
          "align": "center",
          "justify": "center",
          "radius": 8,
          "fill": "#4f46e5",
          "children": [
            {
              "id": "submit-label",
              "type": "text",
              "x": 0,
              "y": 0,
              "text": "Sign in",
              "color": "#ffffff",
            },
          ],
        },
      ],
    },
  ],
}
```

Every node has `id`, `type`, `x`, `y`, and optional `name`, `opacity`, `hidden`, `absolute`.
`x`/`y` are relative to the parent frame's inner top-left, and ignored inside an auto-layout parent
unless `absolute` is set. Children paint in order (first at the back), which is also flow order.

| type               | fields                                                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `frame`            | `width`, `height`, `widthMode`/`heightMode` (`fixed`·`hug`·`fill`), `children`; auto layout: `layout` (`none`·`row`·`column`), `gap`, `padding`, `align`, `justify`, `wrap`; style: `fill` (color or gradient), `border`, `radius`, `shadows`, `clip` |
| `text`             | `text`, `width` + `widthMode` (`hug` doesn't wrap), `fontFamily`, `fontSize`, `fontWeight`, `lineHeight`, `letterSpacing`, `color`, `textAlign`, `italic`, `decoration`, `textTransform`, `maxLines`                                                  |
| `image`            | `src` (https or a base64 `data:image/…` URL), `width`, `height`, sizing modes, `fit`, `radius`, `border`, `shadows`                                                                                                                                   |
| `icon`             | `icon` (a name from `src/icons.ts`, a curated lucide subset), `size`, `color`, `strokeWidth`                                                                                                                                                          |
| `rect` / `ellipse` | sketch shapes: `width`, `height`, `text` label, `fontSize`, `cornerRadius` (rect)                                                                                                                                                                     |
| `line` / `draw`    | sketch paths: `points` relative to `x`,`y`; lines take `startArrow`/`endArrow`                                                                                                                                                                        |

Sketch shapes style with `stroke`, `fill` (a plain color), `strokeWidth`, `dash`. Colors are
`"ink"` (the theme's foreground), hex, `rgb[a]()`, `hsl[a]()` or `transparent`; the pattern admits
no quotes or semicolons, so colors are safe in inline styles. An absent field means its default
(`CANVAS_DEFAULTS` in `src/document.ts`), so files only carry what differs.

## Edits

Every change, from a user or an agent, is a batch of ops applied in order as one revision:

```ts
{ op: "add", node, parentId?, index? }          // node may carry children; ids optional on input
{ op: "update", id, set: { ... } }              // only fields the node's type has
{ op: "delete", id }
{ op: "move", id, parentId?, index?, x?, y? }   // reorder, or reparent into another frame
```

`applyOps` returns the ops as applied (ids, parents and indexes filled in) and their inverse, which
is what undo applies. It works on a normalized copy of the tree and rebuilds only the changed
branches, so untouched subtrees keep their object identity and the editor skips re-rendering them.
Agents' batches are strict (any bad op fails the batch); clients' batches are lenient (ops on nodes
another client deleted are skipped), because a client reapplies its unconfirmed batches over newer
server state. Ops address nodes by id and set fields last-writer-wins, so that needs no transform.

Undo history is per client. A batch an agent makes becomes one undo step for every client that
has the canvas open when it lands.

## Changing the schema

Add optional fields freely: older documents stay valid and an absent field reads as its default.
Anything else bumps `CANVAS_SCHEMA_VERSION` and extends `migrateCanvasDocument` in
`src/document.ts`, which the server runs on load (version 1, a flat list whose text kept its color
in `stroke`, is upgraded there); the next save writes the new version.

Icons come from `scripts/generate-icons.mjs`, which copies a curated list out of lucide-react
(ISC) into `src/icons.ts`; edit the list there and rerun it to add icons.
