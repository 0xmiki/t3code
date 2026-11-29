# Canvas

A canvas is an infinite sketch board that belongs to a project. You and your agents draw on the same canvas, and changes from either side appear live.

## Open one

Open the right panel's **Open a surface** menu and choose **Canvas** (`C`), or run **Open canvas** from the command palette. The first time, choose **New canvas**. The menu at the top of the panel switches between a project's canvases, creates more, and renames or deletes the current one. A deleted canvas moves to a trash folder on the server (`<T3 home>/userdata/canvases/<project>/.trash`).

## Draw

| Key               | Tool or action                              |
| ----------------- | ------------------------------------------- |
| `V`               | Select: click, Shift-click, or drag a box   |
| `H` or hold Space | Pan (or scroll; Ctrl/⌘ + scroll zooms)      |
| `R` / `O`         | Rectangle / ellipse (Shift keeps it square) |
| `L` / `A`         | Line / arrow (Shift snaps to 45°)           |
| `T`               | Text; double-click a shape to label it      |
| `P`               | Pen                                         |
| Delete            | Delete the selection                        |
| ⌘/Ctrl+Z, ⇧⌘Z     | Undo, redo                                  |
| `[` / `]`         | Send to back / bring to front               |
| Arrow keys        | Nudge (Shift: 10 units)                     |

Everything saves as you go. Undo covers your own edits and each batch an agent makes while you have the canvas open.

## Agents

Agents in any provider that uses T3 Code's tools can list, read, create, edit, and export canvases (`canvas_list`, `canvas_read`, `canvas_create`, `canvas_edit`, `canvas_export`). Without a canvas named, they work on the one you have open. Try "sketch the request flow on my canvas" or "read the canvas and turn it into a plan".

Canvases are not available in the mobile app yet.
