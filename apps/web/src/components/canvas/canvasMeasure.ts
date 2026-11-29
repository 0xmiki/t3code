import {
  CANVAS_FONT_FAMILY,
  estimateText,
  LINE_HEIGHT,
  type TextMeasurer,
} from "@t3tools/canvas/geometry";

const cache = new Map<string, { readonly width: number; readonly height: number }>();
let context: CanvasRenderingContext2D | null | undefined;

/** Measures with the font the canvas draws in, so selection boxes fit the rendered text. */
export const measureCanvasText: TextMeasurer = (text, fontSize) => {
  const key = `${fontSize}\u0000${text}`;
  const cached = cache.get(key);
  if (cached) return cached;
  if (context === undefined) context = document.createElement("canvas").getContext("2d");
  if (context === null) return estimateText(text, fontSize);
  context.font = `${fontSize}px ${CANVAS_FONT_FAMILY}`;
  const lines = text.split("\n");
  const width = Math.max(...lines.map((line) => context!.measureText(line).width), fontSize * 0.3);
  const size = { width, height: lines.length * fontSize * LINE_HEIGHT };
  if (cache.size > 2_000) cache.clear();
  cache.set(key, size);
  return size;
};
