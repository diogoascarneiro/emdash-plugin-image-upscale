import type { PluginContext, PluginStorageConfig } from "emdash";
import UPNG, { type Image } from "upng-js";
import { UpscaleError } from "./plan";

/** Media ids found to have transparency, so the library stops offering them. */
export const TRANSPARENT_COLLECTION = "transparent_images";

export const TRANSPARENT_STORAGE = {
  [TRANSPARENT_COLLECTION]: { indexes: [] },
} satisfies PluginStorageConfig;

// Untyped part of upng-js: converts one frame's decoded rows to RGBA.
const toRgba = (UPNG.toRGBA8 as unknown as { decodeImage(data: Uint8Array, width: number, height: number, image: Image): Uint8Array })
  .decodeImage;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// PNG colour types with an alpha channel, and the bytes per 8-bit pixel: greyscale + alpha, and RGBA.
const PNG_ALPHA_PIXEL_BYTES: Record<number, number> = { 4: 2, 6: 4 };

const ascii = (bytes: Uint8Array, start: number) => String.fromCharCode(...bytes.subarray(start, start + 4));
const isPng = (bytes: Uint8Array) => PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
const isWebp = (bytes: Uint8Array) => ascii(bytes, 0) === "RIFF" && ascii(bytes, 8) === "WEBP";

/** The decoder unpacks every frame of an animated PNG up front, which could exhaust a Worker's memory. */
function isAnimatedPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = PNG_SIGNATURE.length; offset + 8 <= bytes.length; offset += 12 + view.getUint32(offset)) {
    const type = ascii(bytes, offset + 4);
    if (type === "acTL") return true;
    if (type === "IDAT") return false;
  }
  return false;
}

/** Many PNGs store an alpha channel that's fully opaque (most screenshots), so the pixels are checked. */
function pngHasTransparency(bytes: Uint8Array): boolean {
  const whole = bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength;
  const image = UPNG.decode(whole ? bytes.buffer : bytes.slice().buffer);
  const pixelBytes = PNG_ALPHA_PIXEL_BYTES[image.ctype];
  if (pixelBytes === undefined && image.tabs.tRNS === undefined) return false;
  // Typed as an ArrayBuffer, but upng-js hands back the inflated Uint8Array; wrapping it again would copy it.
  const decoded: unknown = image.data;
  const rows = decoded instanceof Uint8Array ? decoded : new Uint8Array(image.data);
  // 8-bit alpha can be read from the decoded rows, which saves a full RGBA copy.
  const direct = pixelBytes !== undefined && image.depth === 8;
  const pixels = direct ? rows : toRgba(rows, image.width, image.height, image);
  const step = direct ? pixelBytes : 4;
  const end = image.width * image.height * step;
  for (let alpha = step - 1; alpha < end; alpha += step) if ((pixels[alpha] ?? 255) < 255) return true;
  return false;
}

/**
 * Reads the alpha flag in the VP8X or VP8L header.
 * shortcut: trusts the flag; libwebp only sets it when a pixel is see-through. Decode if other encoders matter.
 */
function webpHasAlpha(bytes: Uint8Array): boolean {
  const chunk = ascii(bytes, 12);
  if (chunk === "VP8X") return ((bytes[20] ?? 0) & 0x10) !== 0;
  // After the 0x2f signature: 14 bits width, 14 bits height, then the alpha bit.
  if (chunk === "VP8L") return bytes[20] === 0x2f && ((bytes[24] ?? 0) & 0x10) !== 0;
  return false;
}

/**
 * The AI upscaler drops transparency and turns see-through areas black. The format comes from the
 * file's first bytes, since a stored MIME type can be wrong.
 */
export function hasTransparency(bytes: Uint8Array): boolean {
  if (isWebp(bytes)) return webpHasAlpha(bytes);
  if (!isPng(bytes)) return false;
  if (isAnimatedPng(bytes)) throw new UpscaleError("Animated PNGs can't be upscaled.");
  try {
    return pngHasTransparency(bytes);
  } catch (error) {
    // Upscaling anyway could turn see-through areas black, so an unreadable file stops here.
    throw new UpscaleError("Couldn't read this image to check it for transparency.", { cause: error });
  }
}

export function mightHaveTransparency(mimeType: string): boolean {
  return mimeType === "image/png" || mimeType === "image/webp";
}

export async function isKnownTransparent(ctx: PluginContext, mediaId: string): Promise<boolean> {
  return Boolean(await ctx.storage[TRANSPARENT_COLLECTION]?.get(mediaId));
}

/** Best effort: the upscale is skipped either way, this only stops the library offering the image again. */
export async function rememberTransparent(ctx: PluginContext, mediaId: string): Promise<void> {
  try {
    await ctx.storage[TRANSPARENT_COLLECTION]?.put(mediaId, { detectedAt: new Date().toISOString() });
  } catch (error) {
    ctx.log.warn("image_upscale_remember_transparent_failed", { mediaId, error: error instanceof Error ? error.message : String(error) });
  }
}

/** After an in-place upscale the transparent file is on the archived item, and the original id has the opaque one. */
export async function moveTransparentMark(ctx: PluginContext, from: string, to: string): Promise<void> {
  try {
    const marks = ctx.storage[TRANSPARENT_COLLECTION];
    await marks?.put(to, { detectedAt: new Date().toISOString() });
    await marks?.delete(from);
  } catch (error) {
    ctx.log.warn("image_upscale_move_transparent_failed", { from, to, error: error instanceof Error ? error.message : String(error) });
  }
}
