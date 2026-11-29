/** What agents read about the canvas format, in `canvas_read` results and tool descriptions. */
export const CANVAS_AGENT_GUIDE = `Canvas format (schemaVersion 1)
Coordinates are canvas units (1 unit = 1 CSS px at 100% zoom); +x right, +y down. The view is infinite.
nodes[] is paint order: the first node is at the back.

Node types (all have id, type, x, y):
- rect    { width, height, cornerRadius?, text?, fontSize? }   text is a centered label
- ellipse { width, height, text?, fontSize? }                  x,y is the top-left of its box
- line    { points: [[dx,dy], ...] (2+), startArrow?, endArrow? }  points are relative to x,y. An arrow is a line with endArrow: true.
- text    { text, fontSize? (20), align? ("left"|"center"|"right") }  x,y is the top-left; "\\n" breaks lines; it does not wrap
- draw    { points: [[dx,dy], ...] }   freehand ink, relative to x,y
Style (any node, optional): stroke (outline, line and text color), fill (shape fill, null = none), strokeWidth (2), opacity (0..1), dash ("solid"|"dashed"|"dotted").
Colors are "ink" (the theme's foreground, the default) or hex like "#1971c2". Good fills are light tints such as "#a5d8ff", "#b2f2bb", "#ffec99", "#ffc9c9", "#d0bfff".

Edits (canvas_edit ops, applied in order as one undo step; the whole batch fails if any op is invalid):
- { op: "add", node: {...}, index? }    omit id to get a generated one; omit index to put it in front
- { op: "update", id, set: { field: value, ... } }   only fields the node type has
- { op: "delete", id }
- { op: "reorder", id, index }   0 is the back
Pick readable ids for nodes you will refer to again ("api-box", "arrow-api-db").

Layout tips: leave 40+ units between shapes; a label of n characters at fontSize 16 needs about n*9 units of width; connect boxes with lines whose endpoints touch the box edges; check your work with canvas_export.`;
