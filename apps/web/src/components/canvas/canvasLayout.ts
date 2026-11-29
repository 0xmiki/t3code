import { isSketchNode } from "@t3tools/canvas/document";
import type { CanvasEditor, CanvasLayoutProvider } from "@t3tools/canvas/editor";
import type { Box } from "@t3tools/canvas/geometry";
import { NODE_ID_ATTRIBUTE } from "@t3tools/canvas/html";
import { sketchOverhang } from "@t3tools/canvas/sketch";

const nodeSelector = (id: string) => `[${NODE_ID_ATTRIBUTE}="${CSS.escape(id)}"]`;

/**
 * Measures the nodes the view drew, in canvas coordinates. `world` is the element the nodes
 * render into, inside the surface the viewport is measured from.
 */
export function domLayout(
  editor: CanvasEditor,
  getWorld: () => HTMLElement | null,
): CanvasLayoutProvider {
  const viewportRect = (world: HTMLElement) =>
    (world.parentElement ?? world).getBoundingClientRect();
  return {
    box(id): Box | null {
      const world = getWorld();
      const element = world?.querySelector(nodeSelector(id));
      if (!world || !element) return null;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0 && getComputedStyle(element).display === "none") {
        return null;
      }
      const origin = viewportRect(world);
      const { zoom } = editor.getSnapshot().viewport;
      const topLeft = editor.toCanvas({ x: rect.left - origin.left, y: rect.top - origin.top });
      const box = {
        x: topLeft.x,
        y: topLeft.y,
        width: rect.width / zoom,
        height: rect.height / zoom,
      };
      const node = editor.getSnapshot().index.get(id)?.node;
      if (!node || !isSketchNode(node)) return box;
      // Sketch shapes draw past their box for strokes and arrowheads.
      const overhang = sketchOverhang(node as Parameters<typeof sketchOverhang>[0]);
      return {
        x: box.x + overhang,
        y: box.y + overhang,
        width: Math.max(0, box.width - overhang * 2),
        height: Math.max(0, box.height - overhang * 2),
      };
    },
    hitChain(point) {
      const world = getWorld();
      if (!world) return [];
      const origin = viewportRect(world);
      const screen = editor.toScreen(point);
      const hit = world.ownerDocument
        .elementsFromPoint(origin.left + screen.x, origin.top + screen.y)
        .find((element) => world.contains(element) && element.closest(`[${NODE_ID_ATTRIBUTE}]`));
      const chain: string[] = [];
      for (
        let element = hit?.closest(`[${NODE_ID_ATTRIBUTE}]`) ?? null;
        element !== null && world.contains(element);
        element = element.parentElement?.closest(`[${NODE_ID_ATTRIBUTE}]`) ?? null
      ) {
        const id = element.getAttribute(NODE_ID_ATTRIBUTE);
        if (id) chain.push(id);
      }
      return chain;
    },
  };
}
