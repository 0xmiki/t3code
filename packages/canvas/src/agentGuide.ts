import { CANVAS_ICON_NAMES } from "./icons.ts";

/** What agents read about the canvas format, in `canvas_read` results. */
export const CANVAS_AGENT_GUIDE = `Canvas format (schemaVersion 2): a tree of nodes on an infinite canvas, rendered as HTML/CSS.

NODES (every node: id, type, x, y; optional name, opacity 0..1, hidden, absolute)
- frame: a container (screen, card, button, row). width, height, children[].
    Auto layout (flexbox): layout "row"|"column" (default "none" = children at their x,y), gap, padding (n | [vertical, horizontal] | [top,right,bottom,left]),
    align (cross axis: "start"|"center"|"end"|"stretch"|"baseline"), justify ("start"|"center"|"end"|"space-between"|"space-around"), wrap.
    Sizing on each axis: widthMode / heightMode = "fixed" (use width/height), "hug" (fit content; needs a layout), "fill" (stretch to the parent).
    Style: fill (color or gradient), border {color,width,style?}, radius (n | [tl,tr,br,bl]), shadows [{x,y,blur,spread?,color,inset?}], clip (default true).
- text: text ("\\n" breaks lines), widthMode "hug" (default, no wrap) | "fixed" (wraps at width) | "fill"; fontFamily ("sans"|"serif"|"mono"|a family name),
    fontSize (16), fontWeight (100..900), lineHeight (multiple, 1.4), letterSpacing (px), color, textAlign, italic, decoration, textTransform, maxLines.
- image: src (https URL or data:image/png|jpeg|gif|webp;base64,...), width, height, widthMode, heightMode, fit ("cover"|"contain"|"fill"), radius, border, shadows.
- icon: icon (a name below), size (24), color, strokeWidth (2).
- Sketch shapes for whiteboarding, always at x,y: rect / ellipse {width, height, text?, fontSize?, cornerRadius? (rect)}, line {points [[dx,dy],...], startArrow?, endArrow?}, draw {points}; style stroke, fill (color), strokeWidth, dash.
Coordinates: canvas units (1 = 1 CSS px at 100%). x,y are relative to the parent frame's inner top-left; inside an auto-layout parent they are ignored unless absolute: true.
Colors: "ink" (theme foreground), #hex, rgb()/rgba(), hsl()/hsla(), "transparent". Gradient: {type:"linear", angle?:180, stops:[{color, at:0..1}, ...]} or {type:"radial", stops}.
Children paint in order (first at the back); in an auto layout that is also the flow order.

EDITS (canvas_edit ops, applied in order as one undo step; any invalid op fails the whole batch)
- {op:"add", node, parentId?, index?}: node may include children, so one add can build a whole screen. Omit ids to get generated ones; parentId null/omitted = the canvas.
- {op:"update", id, set:{...}}: only fields the node's type has. children are not a field; use add/move/delete.
- {op:"delete", id}
- {op:"move", id, parentId?, index?, x?, y?}: reorder, or reparent into another frame.
Give nodes you will touch again readable ids ("login-screen", "email-input", "submit-button").

WORKFLOW
1. canvas_read (this guide plus the nodes and revision). 2. canvas_edit: build each screen as one nested add of auto-layout frames.
3. canvas_inspect: computed boxes and issues (overflow, clipped, truncated text, low contrast, overlaps); fix them. 4. canvas_export to look at it (nodeId for one frame, scale 2 for detail).

DESIGN DEFAULTS (UI work)
- Screens: top-level frames, mobile 390x844, tablet 834x1194, desktop 1440x1024; place them side by side 80 apart. A screen is usually layout "column" with fixed size.
- Use auto layout for everything inside a screen; avoid absolute positions except overlays and badges. Rows: layout "row", align "center". Stretch with widthMode "fill"; buttons and chips hug.
- Spacing scale 4, 8, 12, 16, 24, 32, 48, 64. Screen padding 16-24 on mobile, 32-64 on desktop. Gap 8-16 inside groups, 24-32 between sections.
- Type ramp 12, 14, 16, 20, 24, 32, 40; body 16/1.5, labels 14 weight 500, headings weight 600-700 with lineHeight 1.2. Limit to two or three sizes per screen.
- Radius 8 (inputs, buttons), 12-16 (cards), 999 (pills). One accent color, a neutral scale (#0f172a #334155 #64748b #cbd5e1 #e2e8f0 #f1f5f9 #ffffff), text contrast >= 4.5:1.
- Inputs: frame height 44-48, padding [0,12], border {color:"#cbd5e1", width:1}, radius 8, a placeholder text in #64748b. Buttons: height 44-48, padding [0,16], align/justify center.
- Cards: fill #ffffff, radius 12, shadows [{x:0,y:1,blur:3,color:"rgba(15,23,42,0.08)"},{x:0,y:8,blur:24,color:"rgba(15,23,42,0.06)"}], padding 16-24.

ICONS: ${CANVAS_ICON_NAMES.join(", ")}`;
