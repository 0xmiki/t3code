import { CANVAS_MAX_IMAGE_SRC_LENGTH } from "@t3tools/contracts";

const MAX_SIDE = 1600;

/**
 * An image file as a data URL small enough to live in the canvas document: scaled to at most
 * 1600px on a side and re-encoded as WebP, which keeps transparency.
 */
export async function imageFileToSrc(
  file: Blob,
): Promise<{ readonly src: string; readonly width: number; readonly height: number } | null> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight, 1));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    canvas.getContext("2d")?.drawImage(image, 0, 0, width, height);
    for (const quality of [0.86, 0.7, 0.5]) {
      const src = canvas.toDataURL("image/webp", quality);
      if (src.startsWith("data:image/webp") && src.length <= CANVAS_MAX_IMAGE_SRC_LENGTH) {
        return { src, width, height };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(url);
  }
}
