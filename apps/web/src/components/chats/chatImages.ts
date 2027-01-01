// T5 Code: images attached to a plain chat, made small before they are sent and stored. Vision models
// scale larger ones down anyway, and local ones need seconds longer for every extra megapixel.
const MAX_EDGE = 1280;
const JPEG_QUALITY = 0.85;
export const MAX_CHAT_IMAGES = 4;

/** The size an image gets: as it is, or its longer edge at the limit. */
export function fittedSize(
  width: number,
  height: number,
  maxEdge: number = MAX_EDGE,
): { readonly width: number; readonly height: number } {
  const scale = Math.min(1, maxEdge / Math.max(width, height, 1));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The image as a JPEG data URL; null for a file the browser cannot read. */
export async function chatImageOf(file: Blob): Promise<string | null> {
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    const size = fittedSize(bitmap.width, bitmap.height);
    canvas.width = size.width;
    canvas.height = size.height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    // JPEG has no transparency; without this it would turn black.
    context.fillStyle = "#fff";
    context.fillRect(0, 0, size.width, size.height);
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    bitmap.close();
    return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  } catch {
    return null;
  }
}
