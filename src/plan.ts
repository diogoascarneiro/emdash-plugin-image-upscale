export type UpscaleMode = "replace" | "new";
export type OutputFormat = "webp" | "png";
export type Upscaler = "cloudflare-images" | "pruna";

export interface UpscaleSettings {
  autoUpscale: boolean;
  upscaler: Upscaler;
  targetMegapixels: number;
  outputFormat: OutputFormat;
  autoDeleteOriginal: boolean;
  enhanceDetails: boolean;
  /** The AI Gateway Pruna requests go through; "default" is created on first use. */
  aiGateway: string;
  /** How many images a batch upscales at once, in the browser and on the server queue. */
  imagesAtATime: number;
}

export const DEFAULT_SETTINGS: UpscaleSettings = {
  autoUpscale: false,
  upscaler: "cloudflare-images",
  targetMegapixels: 2,
  outputFormat: "webp",
  autoDeleteOriginal: false,
  enhanceDetails: true,
  aiGateway: "default",
  imagesAtATime: 4,
};

/** AI Gateway ids: letters, numbers, dashes and underscores, up to 64 characters. */
export const AI_GATEWAY_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const MAX_IMAGES_AT_A_TIME = 4;
// Also bounds the ids one batch/start request queues.
export const MAX_BATCH_IMAGES = 5000;

export const LIBRARY_FILTERS = ["candidates", "all", "unused", "used-with-copy", "unused-with-copy"] as const;
export type LibraryFilterName = (typeof LIBRARY_FILTERS)[number];
/** Views for tidying up: their selection deletes images instead of upscaling them. */
export const CLEANUP_FILTERS: ReadonlySet<LibraryFilterName> = new Set(["unused", "unused-with-copy"]);
/** What a library selection does in each view; a picked set never carries over to a view with a different action. */
export function selectionAction(filter: LibraryFilterName): "upscale" | "replace" | "delete" {
  if (CLEANUP_FILTERS.has(filter)) return "delete";
  return filter === "used-with-copy" ? "replace" : "upscale";
}
/** Unused images have no content to belong to, so the unused views have no content type filter. */
export function hasTypeFilter(filter: LibraryFilterName): boolean {
  return filter !== "unused" && filter !== "unused-with-copy";
}
/** Views that need EmDash's media usage index to know which images are unused. */
export const USAGE_INDEX_FILTERS: ReadonlySet<LibraryFilterName> = new Set(["unused", "used-with-copy", "unused-with-copy"]);

export const MAX_TARGET_MEGAPIXELS = 4;
export const MAX_SCALE = 4;
export const MIN_SCALE = 1.25;
// /_image rejects transforms above 4000px and falls back to the full original.
export const MAX_OUTPUT_SIDE = 4000;
// Cloudflare Images won't encode a WebP past 2560 px per side and quietly returns JPEG instead (not in its docs).
export const CLOUDFLARE_WEBP_MAX_SIDE = 2560;

export function maxOutputSide(upscaler: Upscaler): number {
  return upscaler === "cloudflare-images" ? CLOUDFLARE_WEBP_MAX_SIDE : MAX_OUTPUT_SIDE;
}
// Inputs are under 4 MP, so 10 MiB covers them; the base64 request body roughly triples memory use.
export const MAX_INPUT_BYTES = 10 * 1024 * 1024;
// A 4000px-per-side PNG stays well under this; anything larger is not an image we asked for.
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
// Leaves room inside the 120 s cron task timeout for the upload and swap.
export const UPSCALE_TIMEOUT_MS = 90_000;

const PIXELS_PER_MEGAPIXEL = 1_000_000;
const SUPPORTED_INPUT_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

export const OUTPUT_MIME_TYPES: Record<OutputFormat, string> = {
  webp: "image/webp",
  png: "image/png",
};

export interface UpscaleCandidate {
  mimeType: string;
  width?: number | null;
  height?: number | null;
  size?: number | null;
  /** Set once an upscale attempt found see-through pixels. */
  transparent?: boolean;
}

export type SkipReason =
  "unsupported-type" | "missing-dimensions" | "too-large-file" | "has-transparency" | "already-at-target" | "too-small" | "gain-too-small";

export type UpscalePlan =
  | { upscale: false; reason: SkipReason }
  | { upscale: true; targetMegapixels: number; scale: number; outputWidth: number; outputHeight: number };

export const SKIP_REASON_LABELS: Record<SkipReason, string> = {
  "unsupported-type": "Only PNG, JPEG and WebP images can be upscaled.",
  "missing-dimensions": "The image has no stored dimensions.",
  "too-large-file": "The file is larger than 10 MB.",
  "has-transparency": "The image has transparent areas, which AI upscaling turns black.",
  "already-at-target": "The image already meets the target resolution.",
  "too-small": `Reaching 1 MP would need more than ${MAX_SCALE}× upscaling or exceed the upscaler's size limit.`,
  "gain-too-small": `The resolution gain would be under ${MIN_SCALE}×.`,
};

/**
 * Picks the largest whole-megapixel target (the model only accepts integers) that stays
 * within the settings target, MAX_SCALE and MAX_OUTPUT_SIDE, assuming aspect ratio is kept.
 */
// Keep upscaleCandidateFilter in upscale.ts in sync: it repeats these checks in SQL for the library filter.
export function planUpscale(image: UpscaleCandidate, settingsTargetMegapixels: number, upscaler: Upscaler): UpscalePlan {
  if (!SUPPORTED_INPUT_TYPES.has(image.mimeType)) return { upscale: false, reason: "unsupported-type" };
  const { width, height } = image;
  if (!width || !height) return { upscale: false, reason: "missing-dimensions" };
  if (image.size && image.size > MAX_INPUT_BYTES) return { upscale: false, reason: "too-large-file" };
  if (image.transparent) return { upscale: false, reason: "has-transparency" };

  const inputPixels = width * height;
  const requestedMegapixels = clampTargetMegapixels(settingsTargetMegapixels);
  if (inputPixels >= requestedMegapixels * PIXELS_PER_MEGAPIXEL) return { upscale: false, reason: "already-at-target" };

  const maxMegapixelsByScale = (inputPixels * MAX_SCALE ** 2) / PIXELS_PER_MEGAPIXEL;
  const maxMegapixelsBySide = (inputPixels * (maxOutputSide(upscaler) / Math.max(width, height)) ** 2) / PIXELS_PER_MEGAPIXEL;
  const wholeMegapixels = Math.floor(Math.min(requestedMegapixels, maxMegapixelsByScale));
  // Cloudflare Images takes exact pixel sizes, so a wide image goes right up to the side limit instead of rounding down.
  const targetMegapixels =
    upscaler === "cloudflare-images" && maxMegapixelsBySide < wholeMegapixels
      ? maxMegapixelsBySide
      : Math.floor(Math.min(wholeMegapixels, maxMegapixelsBySide));
  if (targetMegapixels < 1) return { upscale: false, reason: "too-small" };

  const scale = Math.sqrt((targetMegapixels * PIXELS_PER_MEGAPIXEL) / inputPixels);
  if (scale < MIN_SCALE) return { upscale: false, reason: "gain-too-small" };

  return {
    upscale: true,
    targetMegapixels,
    scale,
    outputWidth: Math.round(width * scale),
    outputHeight: Math.round(height * scale),
  };
}

export const MIN_OUTPUT_AREA_RATIO = 0.9;
export const MAX_ASPECT_DRIFT = 0.02;

/** Guards against the model returning a placeholder, a smaller image, or a crop. */
export function isExpectedOutput(
  input: { width: number; height: number },
  plan: { outputWidth: number; outputHeight: number },
  output: { width?: number | null; height?: number | null } | null,
): boolean {
  if (!output?.width || !output.height) return false;
  const inputAspect = input.width / input.height;
  const aspectDrift = Math.abs(output.width / output.height - inputAspect) / inputAspect;
  return output.width * output.height >= plan.outputWidth * plan.outputHeight * MIN_OUTPUT_AREA_RATIO && aspectDrift <= MAX_ASPECT_DRIFT;
}

// ponytail: filename heuristic; track archived ids in ctx.kv if editors rename these.
export function isArchivedOriginal(filename: string): boolean {
  return / \(original\)(\.[^.]+)?$/.test(filename);
}

function clampTargetMegapixels(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SETTINGS.targetMegapixels;
  return Math.min(Math.max(Math.floor(value), 1), MAX_TARGET_MEGAPIXELS);
}

function clampImagesAtATime(value: unknown): number {
  const count = Number(value);
  if (value == null || !Number.isFinite(count)) return DEFAULT_SETTINGS.imagesAtATime;
  return Math.min(Math.max(Math.floor(count), 1), MAX_IMAGES_AT_A_TIME);
}

/** Applies defaults because EmDash returns null for settings that were never saved. */
export function resolveSettings(raw: Partial<Record<keyof UpscaleSettings, unknown>>): UpscaleSettings {
  const targetMegapixels = Number(raw.targetMegapixels);
  return {
    autoUpscale: typeof raw.autoUpscale === "boolean" ? raw.autoUpscale : DEFAULT_SETTINGS.autoUpscale,
    upscaler: raw.upscaler === "pruna" ? "pruna" : DEFAULT_SETTINGS.upscaler,
    targetMegapixels: raw.targetMegapixels == null ? DEFAULT_SETTINGS.targetMegapixels : clampTargetMegapixels(targetMegapixels),
    outputFormat: raw.outputFormat === "png" || raw.outputFormat === "webp" ? raw.outputFormat : DEFAULT_SETTINGS.outputFormat,
    autoDeleteOriginal: typeof raw.autoDeleteOriginal === "boolean" ? raw.autoDeleteOriginal : DEFAULT_SETTINGS.autoDeleteOriginal,
    enhanceDetails: typeof raw.enhanceDetails === "boolean" ? raw.enhanceDetails : DEFAULT_SETTINGS.enhanceDetails,
    aiGateway: typeof raw.aiGateway === "string" && AI_GATEWAY_ID_PATTERN.test(raw.aiGateway) ? raw.aiGateway : DEFAULT_SETTINGS.aiGateway,
    imagesAtATime: clampImagesAtATime(raw.imagesAtATime),
  };
}

/** Cloudflare Images' AI upscale can't return PNG. */
export function effectiveOutputFormat(settings: Pick<UpscaleSettings, "upscaler" | "outputFormat">): OutputFormat {
  return settings.upscaler === "cloudflare-images" ? "webp" : settings.outputFormat;
}

export function outputFilename(originalFilename: string, format: OutputFormat): string {
  const dotIndex = originalFilename.lastIndexOf(".");
  const basename = dotIndex > 0 ? originalFilename.slice(0, dotIndex) : originalFilename;
  return `${basename}-upscaled.${format}`;
}

export function archivedOriginalFilename(originalFilename: string): string {
  const dotIndex = originalFilename.lastIndexOf(".");
  if (dotIndex <= 0) return `${originalFilename} (original)`;
  return `${originalFilename.slice(0, dotIndex)} (original)${originalFilename.slice(dotIndex)}`;
}

/** An error whose message is written for the people using the admin, so it can be shown to them as is. */
export class UpscaleError extends Error {}

const GENERIC_ERROR_MESSAGE = "Something went wrong. The details are in the Worker logs.";

/** What the admin may see of an error; anything not written for people stays in the logs. */
export function publicErrorMessage(error: unknown): string {
  return error instanceof UpscaleError ? error.message : GENERIC_ERROR_MESSAGE;
}

/** Reads a response body as an ArrayBuffer, refusing bodies over MAX_OUTPUT_BYTES. */
export async function readCappedBody(response: Response, source: string): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get("content-length"));
  if (declared > MAX_OUTPUT_BYTES) throw new UpscaleError(`${source} returned ${declared} bytes, over the ${MAX_OUTPUT_BYTES}-byte limit`);
  const body = await response.arrayBuffer();
  if (body.byteLength > MAX_OUTPUT_BYTES)
    throw new UpscaleError(`${source} returned ${body.byteLength} bytes, over the ${MAX_OUTPUT_BYTES}-byte limit`);
  return body;
}
