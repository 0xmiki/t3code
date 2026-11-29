# Canvas

A canvas is a design board that belongs to a project: screens and components built from frames with auto layout, plus sketch shapes for quick notes. You and your agents work on the same canvas, and changes from either side appear live.

## Open one

Open the right panel's **Open a surface** menu and choose **Canvas** (`C`), or run **Open canvas** from the command palette. The first time, choose **New canvas**. The menu at the top of the panel switches between a project's canvases, creates more, and renames or deletes the current one. A deleted canvas moves to a trash folder on the server (`<T3 home>/userdata/canvases/<project>/.trash`).

## Design

- **Frames** (`F`) are screens, cards and buttons. Turn on auto layout in the properties panel to stack children in a row or column with a gap and padding; set each side to **Fixed**, **Hug** (fit content) or **Fill** (stretch to the parent).
- **Selecting** works like Figma: inside a top-level frame, a click picks its children; double-click goes one level deeper, and `⌘`/`Ctrl`-click picks the deepest layer. `Enter` selects the first child, `Shift+Enter` the parent. Drag a frame's name to move it.
- **Dragging** a child of an auto layout reorders it; dragging a layer over another frame drops it inside. Drag a selection's edges or corners to resize it; the cursor shows the direction.
- `Shift+A` wraps the selection in an auto-layout frame; `⌘`/`Ctrl`+`Alt`+`G` wraps it in a plain frame.
- **Text** (`T`): click to type; double-click any text to edit it in place.
- **Images**: paste or drop an image, or use the image button. Images are stored in the canvas, scaled to at most 1600 px.
- Copy, cut and paste work on layers, including into the selected frame.

| Key             | Tool or action                          |
| --------------- | --------------------------------------- |
| `V` / `H`       | Select / pan (or hold Space, or scroll) |
| `F` / `T`       | Frame / text                            |
| `R` / `O`       | Sketch rectangle / ellipse              |
| `L` / `A` / `P` | Line / arrow / pen                      |
| Delete          | Delete the selection                    |
| ⌘/Ctrl+Z, ⇧⌘Z   | Undo, redo                              |
| `[` / `]`       | Send to back / bring to front           |
| Arrow keys      | Nudge (Shift: 10 units)                 |
| Ctrl/⌘ + scroll | Zoom                                    |
| Shift + scroll  | Pan sideways                            |

Everything saves as you go. Undo covers your own edits and each batch an agent makes while you have the canvas open.

## Agents

Agents in any provider that uses T3 Code's tools can list, read, create, edit, inspect, and export canvases (`canvas_list`, `canvas_read`, `canvas_create`, `canvas_edit`, `canvas_inspect`, `canvas_export`). They build screens as frame trees with auto layout, check them for overflow, clipped or truncated text, low contrast and overlaps, and look at a PNG of the result. Without a canvas named, they work on the one you have open. Try "design a sign-in screen and a settings screen on my canvas" or "tidy the spacing on the dashboard frame".

Canvases are not available in the mobile app yet.
