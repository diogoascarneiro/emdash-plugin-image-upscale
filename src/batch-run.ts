import type { BatchCounts, BatchItemResult, LibraryFilter } from "./batch";
import { LIBRARY_FILTERS, OUTPUT_FORMATS, UPSCALERS, type UpscaleChoice } from "./plan";

export interface BatchImage {
  id: string;
  filename: string;
}

/** What the library hands to the run tab: picked images, or every image matching a search and filter. */
export interface BrowserRunPlan {
  selection: { images: BatchImage[] } | { matching: LibraryFilter };
  deleteOriginals: boolean;
  /** Also upscale images with transparent areas, instead of skipping them. */
  allowTransparent: boolean;
  /** What was confirmed, so changing Settings during the run doesn't change it. Missing on plans saved before this. */
  targetMegapixels?: number;
  upscale?: UpscaleChoice;
  label: string;
  createdAt: number;
}

const RUN_KEY_PREFIX = "image-upscale:batch-run:";
const RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Hand-written so the admin bundle doesn't need zod; batch.ts validates again when the run starts.
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSelection(value: unknown): value is BrowserRunPlan["selection"] {
  if (!isRecord(value)) return false;
  if (Array.isArray(value.images)) {
    return value.images.every((image) => isRecord(image) && typeof image.id === "string" && typeof image.filename === "string");
  }
  const { matching } = value;
  return (
    isRecord(matching) &&
    typeof matching.search === "string" &&
    LIBRARY_FILTERS.some((filter) => filter === matching.filter) &&
    ["newest", "oldest", "smallest"].includes(String(matching.sort))
  );
}

/** A plan saved before an upscaler was removed would otherwise name one the admin can't show. */
function isUpscaleChoice(value: unknown): value is UpscaleChoice {
  return (
    isRecord(value) &&
    UPSCALERS.some((upscaler) => upscaler === value.upscaler) &&
    OUTPUT_FORMATS.some((format) => format === value.outputFormat) &&
    typeof value.enhanceDetails === "boolean" &&
    typeof value.aiGateway === "string"
  );
}

function readStoredPlan(raw: string | null): BrowserRunPlan | null {
  if (raw === null) return null;
  try {
    const plan: unknown = JSON.parse(raw);
    if (!isRecord(plan) || !isSelection(plan.selection)) return null;
    const { deleteOriginals, label, createdAt } = plan;
    if (typeof deleteOriginals !== "boolean" || typeof label !== "string" || typeof createdAt !== "number") return null;
    return {
      selection: plan.selection,
      deleteOriginals,
      allowTransparent: plan.allowTransparent === true,
      targetMegapixels: typeof plan.targetMegapixels === "number" ? plan.targetMegapixels : undefined,
      upscale: isUpscaleChoice(plan.upscale) ? plan.upscale : undefined,
      label,
      createdAt,
    };
  } catch {
    return null;
  }
}

/** Stores the plan for the run tab (localStorage is shared across tabs) and drops plans older than a day. */
export function saveBrowserRun(plan: BrowserRunPlan, storage: Storage = window.localStorage): string {
  for (let index = storage.length - 1; index >= 0; index--) {
    const key = storage.key(index);
    if (key === null || !key.startsWith(RUN_KEY_PREFIX)) continue;
    const stale = readStoredPlan(storage.getItem(key));
    if (stale === null || plan.createdAt - stale.createdAt > RUN_MAX_AGE_MS) storage.removeItem(key);
  }
  const id = crypto.randomUUID();
  storage.setItem(RUN_KEY_PREFIX + id, JSON.stringify(plan));
  return id;
}

export function readBrowserRun(id: string, storage: Storage = window.localStorage): BrowserRunPlan | null {
  return readStoredPlan(storage.getItem(RUN_KEY_PREFIX + id));
}

/** Reads the plan and removes it, so a run only starts once. */
export function takeBrowserRun(id: string, storage: Storage = window.localStorage): BrowserRunPlan | null {
  const plan = readBrowserRun(id, storage);
  storage.removeItem(RUN_KEY_PREFIX + id);
  return plan;
}

/** The URL of one of the plugin's admin pages, such as "/cleanup", from the current page's path. */
export function pluginPageUrl(pathname: string, page: string): string {
  const pluginRoot = "/plugins/image-upscale";
  const index = pathname.lastIndexOf(pluginRoot);
  const base = index === -1 ? pathname.replace(/\/+$/, "") : pathname.slice(0, index + pluginRoot.length);
  return `${base}${page}`;
}

/** The run tab's address: this plugin's admin path with `/batch-run` in place of the page path. */
export function browserRunUrl(pathname: string, id: string): string {
  return `${pluginPageUrl(pathname, "/batch-run")}?run=${encodeURIComponent(id)}`;
}

export const NAMED_IMAGES = 2;

/** Names the first picked images ("a.png, b.png and 3 more"), or counts them when no names are given. */
export function pickedImagesLabel(filenames: string[], total: number): string {
  if (filenames.length === 0) return `${total} selected image${total === 1 ? "" : "s"}`;
  const named = filenames.slice(0, NAMED_IMAGES);
  const rest = total - named.length;
  return rest > 0 ? `${named.join(", ")} and ${rest} more` : named.join(", ");
}

export function countResults(results: Iterable<BatchItemResult>): BatchCounts {
  const counts: BatchCounts = { replaced: 0, copied: 0, skipped: 0, failed: 0 };
  for (const result of results) counts[result.outcome] += 1;
  return counts;
}
