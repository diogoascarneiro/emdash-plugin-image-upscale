import { PluginRouteError, type PluginContext, type PluginRoute, type PluginStorageConfig, type StorageCollection } from "emdash";
import { z } from "astro/zod";
import {
  AI_GATEWAY_ID_PATTERN,
  LIBRARY_FILTERS,
  MAX_BATCH_IMAGES,
  MAX_TARGET_MEGAPIXELS,
  OUTPUT_FORMATS,
  planUpscale,
  publicErrorMessage,
  SETTINGS_CHANGED_CODE,
  SKIP_REASON_LABELS,
  upscaleChoice,
  UPSCALERS,
  USAGE_INDEX_FILTERS,
  type LibraryFilterName,
  type UpscaleChoice,
  type UpscaleSettings,
  hasTypeFilter,
} from "./plan";
import { NAMED_IMAGES, pickedImagesLabel } from "./batch-run";
import { readSettings } from "./settings";
import {
  errorFields,
  isUsageIndexComplete,
  listLibraryImages,
  TransparentImageError,
  UpscaledCopyExistsError,
  upscaleMedia,
  type LibraryQuery,
  type MediaPreview,
  type MediaUsage,
} from "./upscale";

export const QUEUE_BINDING = "IMAGE_UPSCALE_QUEUE";
// Cloudflare Queues accept at most 100 messages per sendBatch call.
const QUEUE_SEND_LIMIT = 100;
const JOBS_SHOWN = 20;
const RESULTS_PAGE_SIZE = 50;
const STORAGE_PAGE_LIMIT = 100;
const JOB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
// A few per call keeps the polled jobs listing fast; older backlogs drain over later calls.
const EXPIRED_JOBS_PER_CALL = 3;
// After a day a cancelled job's last in-flight images have long finished, so its counts can be stored.
const CANCELLED_COUNTS_SETTLE_MS = 24 * 60 * 60 * 1000;
const RESULT_SAVE_ATTEMPTS = 3;
const RESULT_SAVE_BACKOFF_MS = 100;

export const BATCH_STORAGE = {
  batch_jobs: { indexes: ["createdAt"] },
  batch_results: { indexes: ["jobId", ["jobId", "outcome"]] },
} satisfies PluginStorageConfig;

export const BATCH_OUTCOMES = ["replaced", "copied", "skipped", "failed"] as const;
export type BatchOutcome = (typeof BATCH_OUTCOMES)[number];
export type BatchCounts = Record<BatchOutcome, number>;

export interface BatchItemResult {
  mediaId: string;
  filename: string;
  outcome: BatchOutcome;
  message: string | null;
  /** The upscaled media item, for replaced and copied images. */
  resultMediaId: string | null;
  /** The original file's media item after the upscale; null once deleted. Missing on results stored before it existed. */
  before?: MediaPreview | null;
  after?: MediaPreview | null;
  /** Content that used the image, for copies (capped at 20 per collection). */
  usedIn?: MediaUsage["entries"];
}

const queueMessageSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("batch"), jobId: z.string().min(1), mediaId: z.string().min(1) }),
  z.object({ kind: z.literal("auto"), mediaId: z.string().min(1) }),
]);
export type QueueMessage = z.infer<typeof queueMessageSchema>;

export function readQueueMessage(body: unknown): QueueMessage | null {
  const parsed = queueMessageSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export const targetSchema = z.number().int().min(1).max(MAX_TARGET_MEGAPIXELS);
const upscaleChoiceSchema = z.object({
  upscaler: z.enum(UPSCALERS),
  outputFormat: z.enum(OUTPUT_FORMATS),
  enhanceDetails: z.boolean(),
  aiGateway: z.string().regex(AI_GATEWAY_ID_PATTERN),
}) satisfies z.ZodType<UpscaleChoice>;

/** The settings to upscale with: the current ones, with what the batch fixed when it was confirmed. */
function batchSettings(current: UpscaleSettings, fixed: { targetMegapixels?: number; upscale?: UpscaleChoice }): UpscaleSettings {
  return { ...current, ...fixed.upscale, targetMegapixels: fixed.targetMegapixels ?? current.targetMegapixels };
}

const countsSchema = z.object({ replaced: z.number(), copied: z.number(), skipped: z.number(), failed: z.number() });

const storedJobSchema = z.object({
  status: z.enum(["running", "finished", "cancelled"]),
  total: z.number().int().min(0),
  label: z.string(),
  targetMegapixels: z.number(),
  deleteOriginals: z.boolean(),
  /** Jobs from before this option skipped transparent images. */
  allowTransparent: z.boolean().default(false),
  /** Jobs from before this used the settings at the time each image ran. */
  upscale: upscaleChoiceSchema.optional(),
  createdAt: z.string(),
  createdBy: z.string().nullable(),
  retryOf: z.string().nullable(),
  /** Stored once the job finishes, so finished jobs don't need counting again. */
  counts: countsSchema.nullable(),
});
export type StoredJob = z.infer<typeof storedJobSchema>;

const mediaPreviewSchema = z.object({
  id: z.string(),
  filename: z.string(),
  fileUrl: z.string(),
  mimeType: z.string(),
  width: z.number().nullable(),
  height: z.number().nullable(),
});

const storedResultSchema = z.object({
  jobId: z.string(),
  mediaId: z.string(),
  filename: z.string(),
  outcome: z.enum(BATCH_OUTCOMES),
  message: z.string().nullable(),
  resultMediaId: z.string().nullable(),
  before: mediaPreviewSchema.nullable().optional(),
  after: mediaPreviewSchema.nullable().optional(),
  usedIn: z.array(z.object({ collection: z.string(), id: z.string(), title: z.string().nullable() })).optional(),
  updatedAt: z.string(),
});
export type StoredResult = z.infer<typeof storedResultSchema>;

export type BatchJobView = StoredJob & { id: string; counts: BatchCounts };

function batchStorage(ctx: PluginContext): { jobs: StorageCollection; results: StorageCollection } {
  const jobs = ctx.storage.batch_jobs;
  const results = ctx.storage.batch_results;
  if (!jobs || !results) throw PluginRouteError.internal("image-upscale batch storage is not declared");
  return { jobs, results };
}

function resultId(jobId: string, mediaId: string): string {
  return JSON.stringify([jobId, mediaId]);
}

interface QueueBinding {
  sendBatch(messages: Array<{ body: QueueMessage }>): Promise<unknown>;
}

function isQueueBinding(value: unknown): value is QueueBinding {
  return typeof value === "object" && value !== null && "sendBatch" in value && typeof value.sendBatch === "function";
}

async function getQueue(): Promise<QueueBinding | null> {
  const { env } = await import("cloudflare:workers");
  const queue: unknown = Reflect.get(env, QUEUE_BINDING);
  return isQueueBinding(queue) ? queue : null;
}

export async function sendToQueue(messages: QueueMessage[]): Promise<void> {
  const queue = await getQueue();
  if (!queue) throw new PluginRouteError("QUEUE_UNAVAILABLE", `The ${QUEUE_BINDING} binding is not configured for this Worker`, 503);
  for (let start = 0; start < messages.length; start += QUEUE_SEND_LIMIT) {
    await queue.sendBatch(messages.slice(start, start + QUEUE_SEND_LIMIT).map((body) => ({ body })));
  }
}

/**
 * Upscales one image of a batch. Never throws for a failed upscale, so the caller records it instead
 * of retrying (each retry is a billed upscale). Skips images that already have an upscaled copy, so
 * running a batch again, or a duplicate queue delivery, doesn't copy a used image twice.
 */
export async function upscaleBatchItem(
  ctx: PluginContext,
  mediaId: string,
  options: { settings: UpscaleSettings; deleteOriginal: boolean; allowTransparent: boolean },
): Promise<BatchItemResult> {
  const item = await ctx.media?.get(mediaId);
  const result = (outcome: BatchOutcome, message: string | null, resultMediaId: string | null = null): BatchItemResult => ({
    mediaId,
    filename: item?.filename ?? mediaId,
    outcome,
    message,
    resultMediaId,
  });
  if (!item) return result("skipped", "The image no longer exists.");
  const plan = planUpscale(item, options.settings.targetMegapixels, options.settings.upscaler);
  if (!plan.upscale) return result("skipped", SKIP_REASON_LABELS[plan.reason]);
  try {
    const upscaled = await upscaleMedia(ctx, mediaId, {
      deleteOriginal: options.deleteOriginal,
      settings: options.settings,
      skipIfCopyExists: true,
      allowTransparent: options.allowTransparent,
    });
    return {
      ...result(
        upscaled.mode === "replace" ? "replaced" : "copied",
        upscaled.originalDeleted ? "The original was deleted." : null,
        upscaled.mediaId,
      ),
      before: upscaled.original,
      after: upscaled.upscaled,
      usedIn: upscaled.mode === "new" ? upscaled.usage.entries : [],
    };
  } catch (error) {
    if (error instanceof UpscaledCopyExistsError || error instanceof TransparentImageError) return result("skipped", error.message);
    ctx.log.error("image_upscale_batch_item_failed", { mediaId, ...errorFields(error) });
    return result("failed", publicErrorMessage(error));
  }
}

async function countOutcomes(results: StorageCollection, jobId: string): Promise<BatchCounts> {
  const counts = await Promise.all(BATCH_OUTCOMES.map((outcome) => results.count({ jobId, outcome })));
  return Object.fromEntries(BATCH_OUTCOMES.map((outcome, index) => [outcome, counts[index] ?? 0])) as BatchCounts;
}

function doneCount(counts: BatchCounts): number {
  return BATCH_OUTCOMES.reduce((sum, outcome) => sum + counts[outcome], 0);
}

/**
 * Running and recently cancelled jobs are counted live. A running job that's done is stored as
 * finished, and a day-old cancelled job keeps its final counts.
 */
async function viewJob(jobs: StorageCollection, results: StorageCollection, id: string, job: StoredJob): Promise<BatchJobView> {
  if (job.counts) return { ...job, id, counts: job.counts };
  const counts = await countOutcomes(results, id);
  const finished = job.status === "running" && doneCount(counts) >= job.total;
  const settled = job.status === "cancelled" && Date.now() - Date.parse(job.createdAt) > CANCELLED_COUNTS_SETTLE_MS;
  if (finished || settled) {
    const next: StoredJob = { ...job, status: finished ? "finished" : "cancelled", counts };
    const stored = await jobs.getVersioned(id);
    // A cancel that lands first wins; the job is then shown as cancelled with live counts.
    if (stored && storedJobSchema.safeParse(stored.value).data?.status === job.status) {
      if ((await jobs.compareAndSet(id, stored.revision, next)).applied) return { ...next, id, counts };
    }
  }
  return { ...job, id, counts };
}

/** The consumer calls routes through the runtime without a user; an admin calling over HTTP has one. */
export function requireQueueConsumer(ctx: { user?: unknown }): void {
  if (ctx.user) throw PluginRouteError.forbidden("Only the image upscale queue consumer calls this route");
}

/** Retried in place: retrying the queue message would find the image already upscaled and record it as skipped. */
async function saveResult(ctx: PluginContext, results: StorageCollection, id: string, row: StoredResult): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await results.put(id, row);
    } catch (error) {
      if (attempt >= RESULT_SAVE_ATTEMPTS) throw error;
      ctx.log.warn("image_upscale_result_save_retry", { jobId: row.jobId, mediaId: row.mediaId, attempt, ...errorFields(error) });
      const delayMs = RESULT_SAVE_BACKOFF_MS * 2 ** (attempt - 1) + Math.random() * RESULT_SAVE_BACKOFF_MS;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

async function deleteJob(jobs: StorageCollection, results: StorageCollection, jobId: string): Promise<void> {
  for (;;) {
    const page = await results.query({ where: { jobId }, limit: STORAGE_PAGE_LIMIT });
    if (page.items.length === 0 || (await results.deleteMany(page.items.map(({ id }) => id))) === 0) break;
  }
  await jobs.delete(jobId);
}

/** Queue messages live at most 14 days, so nothing can still record into a 30-day-old job. */
async function deleteExpiredJobs(jobs: StorageCollection, results: StorageCollection): Promise<void> {
  const cutoff = new Date(Date.now() - JOB_MAX_AGE_MS).toISOString();
  const expired = await jobs.query({ where: { createdAt: { lt: cutoff } }, limit: EXPIRED_JOBS_PER_CALL });
  for (const { id } of expired.items) await deleteJob(jobs, results, id);
}

async function readJob(jobs: StorageCollection, jobId: string): Promise<StoredJob | null> {
  return storedJobSchema.safeParse(await jobs.get(jobId)).data ?? null;
}

async function startJob(
  ctx: PluginContext & { user?: { email: string } },
  mediaIds: string[],
  options: {
    label: string;
    targetMegapixels: number;
    upscale: UpscaleChoice;
    deleteOriginals: boolean;
    allowTransparent: boolean;
    retryOf: string | null;
  },
): Promise<BatchJobView> {
  if (mediaIds.length === 0) throw PluginRouteError.badRequest("There are no images to upscale");
  const { jobs } = batchStorage(ctx);
  const jobId = crypto.randomUUID();
  const job: StoredJob = {
    status: "running",
    total: mediaIds.length,
    label: options.label,
    targetMegapixels: options.targetMegapixels,
    deleteOriginals: options.deleteOriginals,
    allowTransparent: options.allowTransparent,
    upscale: options.upscale,
    createdAt: new Date().toISOString(),
    createdBy: ctx.user?.email ?? null,
    retryOf: options.retryOf,
    counts: null,
  };
  await jobs.put(jobId, job);
  try {
    await sendToQueue(mediaIds.map((mediaId) => ({ kind: "batch", jobId, mediaId })));
  } catch (error) {
    // Messages already sent find no job and are dropped.
    await jobs.delete(jobId);
    throw error;
  }
  ctx.log.info("image_upscale_batch_started", { jobId, total: job.total, retryOf: job.retryOf });
  return { ...job, id: jobId, counts: { replaced: 0, copied: 0, skipped: 0, failed: 0 } };
}

const mediaIdSchema = z.string().min(1).max(64);
export const libraryFilterSchema = z.object({
  search: z.string().trim().max(200).default(""),
  /** Only images used in this collection; the admin offers it when there's more than one. */
  collection: z
    .string()
    .regex(/^[a-z0-9_]+$/)
    .max(64)
    .optional(),
  filter: z.enum(LIBRARY_FILTERS).default("candidates"),
  sort: z.enum(["newest", "oldest", "smallest"]).default("newest"),
});
export type LibraryFilter = z.infer<typeof libraryFilterSchema>;

/** The listLibraryImages options behind each library view. */
export function libraryFilterOptions(
  filter: LibraryFilterName,
  settings: Pick<UpscaleSettings, "targetMegapixels" | "upscaler">,
): Pick<LibraryQuery, "candidatesFor" | "usage" | "withCopyOnly"> {
  return {
    candidatesFor: filter === "candidates" ? { targetMegapixels: settings.targetMegapixels, upscaler: settings.upscaler } : undefined,
    usage: filter === "used-with-copy" ? "used" : filter === "unused" || filter === "unused-with-copy" ? "unused" : undefined,
    withCopyOnly: filter === "used-with-copy" || filter === "unused-with-copy",
  };
}

const startSchema = z.object({
  selection: z.union([
    z.object({ mediaIds: z.array(mediaIdSchema).min(1).max(MAX_BATCH_IMAGES) }),
    z.object({ matching: libraryFilterSchema }),
  ]),
  deleteOriginals: z.boolean(),
  allowTransparent: z.boolean().default(false),
  /** What the admin showed when the batch was confirmed, with its cost; the batch doesn't start if Settings changed since. */
  expectedSettings: z.object({ upscaler: z.enum(UPSCALERS), targetMegapixels: targetSchema }).optional(),
});
const jobIdSchema = z.object({ jobId: z.string().min(1).max(64) });
const resultsSchema = z.object({
  jobId: z.string().min(1).max(64),
  outcome: z.enum(BATCH_OUTCOMES).optional(),
  cursor: z.string().max(2048).optional(),
});
const itemSchema = z.object({ jobId: z.string().min(1).max(64), mediaId: mediaIdSchema });
const recordFailureSchema = itemSchema.extend({ message: z.string().max(1000) });
/** A browser run sends what was confirmed with each image; runs opened before this use the current settings. */
const fixedSettingsSchema = z.object({ targetMegapixels: targetSchema.optional(), upscale: upscaleChoiceSchema.optional() });
const upscaleOneSchema = fixedSettingsSchema.extend({
  mediaId: mediaIdSchema,
  deleteOriginal: z.boolean(),
  allowTransparent: z.boolean().default(false),
});
const matchingSchema = libraryFilterSchema.extend(fixedSettingsSchema.shape);

/** Every image the library shows for this search and filter, up to MAX_BATCH_IMAGES. */
async function listMatching(ctx: PluginContext, filter: LibraryFilter, fixed: z.infer<typeof fixedSettingsSchema> = {}) {
  const settings = batchSettings(await readSettings(ctx), fixed);
  // Same rule as the library route: without a complete index, images look unused that aren't.
  if (USAGE_INDEX_FILTERS.has(filter.filter) && !(await isUsageIndexComplete())) return { items: [], total: 0, settings };
  const page = await listLibraryImages({
    search: filter.search,
    collection: hasTypeFilter(filter.filter) ? filter.collection : undefined,
    sort: filter.sort,
    page: 1,
    perPage: MAX_BATCH_IMAGES,
    ...libraryFilterOptions(filter.filter, settings),
  });
  return { items: page.items.map(({ id, filename }) => ({ id, filename })), total: page.total, settings };
}

const MATCHING_KINDS: Record<LibraryFilterName, string> = {
  candidates: "images that can be upscaled",
  all: "images",
  unused: "unused images",
  "used-with-copy": "used images with an upscaled copy",
  "unused-with-copy": "unused images with an upscaled copy",
};

function matchingLabel(filter: LibraryFilter, count: number): string {
  const kind = MATCHING_KINDS[filter.filter];
  return `All ${count} ${kind}${filter.collection && hasTypeFilter(filter.filter) ? ` in ${filter.collection}` : ""}${filter.search ? ` matching "${filter.search}"` : ""}`;
}

/** Names the first picked images, falling back to the count when one can't be looked up. */
async function pickedLabel(ctx: PluginContext, mediaIds: string[]): Promise<string> {
  try {
    const items = await Promise.all(mediaIds.slice(0, NAMED_IMAGES).map((id) => ctx.media?.get(id)));
    const filenames = items.flatMap((item) => (item?.filename ? [item.filename] : []));
    if (filenames.length === items.length) return pickedImagesLabel(filenames, mediaIds.length);
  } catch (error) {
    ctx.log.warn("image_upscale_batch_label_lookup_failed", errorFields(error));
  }
  return pickedImagesLabel([], mediaIds.length);
}

async function failedMediaIds(results: StorageCollection, jobId: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await results.query({ where: { jobId, outcome: "failed" }, limit: STORAGE_PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
    for (const { data } of page.items) {
      const row = storedResultSchema.safeParse(data).data;
      if (row) ids.push(row.mediaId);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor && ids.length < MAX_BATCH_IMAGES);
  return ids.slice(0, MAX_BATCH_IMAGES);
}

// Like the other routes, these keep EmDash's default `plugins:manage` permission. The queue consumer
// calls the consumer-only routes through the runtime, which doesn't check permissions or set a user.
export const batchRoutes: Record<string, PluginRoute> = {
  "library/matching": {
    input: matchingSchema,
    handler: async (ctx) => {
      const { targetMegapixels, upscale, ...filter } = matchingSchema.parse(ctx.input);
      const { items, total } = await listMatching(ctx, filter, { targetMegapixels, upscale });
      return { items, total, truncated: total > items.length };
    },
  },
  "batch/upscale-one": {
    input: upscaleOneSchema,
    handler: async (ctx) => {
      const { mediaId, deleteOriginal, allowTransparent, ...fixed } = upscaleOneSchema.parse(ctx.input);
      return upscaleBatchItem(ctx, mediaId, { settings: batchSettings(await readSettings(ctx), fixed), deleteOriginal, allowTransparent });
    },
  },
  "batch/jobs": {
    // Explicit because an MCP tool uses it; same as the default.
    permission: "plugins:manage",
    handler: async (ctx) => {
      const { jobs, results } = batchStorage(ctx);
      await deleteExpiredJobs(jobs, results);
      const page = await jobs.query({ orderBy: { createdAt: "desc" }, limit: JOBS_SHOWN });
      const views = await Promise.all(
        page.items.flatMap(({ id, data }) => {
          const job = storedJobSchema.safeParse(data).data;
          return job ? [viewJob(jobs, results, id, job)] : [];
        }),
      );
      return { queueEnabled: (await getQueue()) !== null, jobs: views };
    },
  },
  "batch/start": {
    input: startSchema,
    handler: async (ctx) => {
      const { selection, deleteOriginals, allowTransparent, expectedSettings } = startSchema.parse(ctx.input);
      const settings = await readSettings(ctx);
      if (
        expectedSettings &&
        (expectedSettings.upscaler !== settings.upscaler || expectedSettings.targetMegapixels !== settings.targetMegapixels)
      ) {
        throw new PluginRouteError(
          SETTINGS_CHANGED_CODE,
          "The upscaler or target changed in Settings since this page loaded. Reload the page to see the new cost, then start again.",
          409,
        );
      }
      const fixed = { targetMegapixels: settings.targetMegapixels, upscale: upscaleChoice(settings) };
      const options = { ...fixed, deleteOriginals, allowTransparent, retryOf: null };
      if ("mediaIds" in selection) {
        const mediaIds = [...new Set(selection.mediaIds)];
        return startJob(ctx, mediaIds, { ...options, label: await pickedLabel(ctx, mediaIds) });
      }
      // The ids are listed now: upscaled images drop out of the candidate filter, which would shift any later paging.
      const { items } = await listMatching(ctx, selection.matching, fixed);
      const label = matchingLabel(selection.matching, items.length);
      return startJob(
        ctx,
        items.map(({ id }) => id),
        { ...options, label },
      );
    },
  },
  "batch/results": {
    input: resultsSchema,
    handler: async (ctx) => {
      const { jobId, outcome, cursor } = resultsSchema.parse(ctx.input);
      const { results } = batchStorage(ctx);
      const page = await results.query({
        where: outcome ? { jobId, outcome } : { jobId },
        limit: RESULTS_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      const items = page.items.flatMap(({ data }) => storedResultSchema.safeParse(data).data ?? []);
      return { items, nextCursor: page.hasMore ? (page.cursor ?? null) : null };
    },
  },
  "batch/cancel": {
    input: jobIdSchema,
    handler: async (ctx) => {
      const { jobId } = jobIdSchema.parse(ctx.input);
      const { jobs } = batchStorage(ctx);
      const stored = await jobs.getVersioned(jobId);
      const job = stored ? storedJobSchema.safeParse(stored.value).data : undefined;
      if (!stored || !job) throw PluginRouteError.notFound("Batch job not found");
      if (job.status !== "running") throw PluginRouteError.conflict("Only a running job can be cancelled");
      const cancelled: StoredJob = { ...job, status: "cancelled" };
      if (!(await jobs.compareAndSet(jobId, stored.revision, cancelled)).applied) {
        throw PluginRouteError.conflict("The job changed meanwhile; reload and try again");
      }
      return { cancelled: true };
    },
  },
  "batch/clear": {
    input: jobIdSchema,
    handler: async (ctx) => {
      const { jobId } = jobIdSchema.parse(ctx.input);
      const { jobs, results } = batchStorage(ctx);
      const job = await readJob(jobs, jobId);
      if (!job) throw PluginRouteError.notFound("Batch job not found");
      // Queue messages for a running job would recreate its results after the clear.
      if (job.status === "running") throw PluginRouteError.conflict("Cancel the job before clearing it");
      await deleteJob(jobs, results, jobId);
      return { cleared: true };
    },
  },
  "batch/retry": {
    input: jobIdSchema,
    handler: async (ctx) => {
      const { jobId } = jobIdSchema.parse(ctx.input);
      const { jobs, results } = batchStorage(ctx);
      const job = await readJob(jobs, jobId);
      if (!job) throw PluginRouteError.notFound("Batch job not found");
      if (job.status === "running") throw PluginRouteError.conflict("Wait for the job to finish, or cancel it, before retrying");
      const mediaIds = await failedMediaIds(results, jobId);
      const label = `Retry of ${mediaIds.length} failed image${mediaIds.length === 1 ? "" : "s"}`;
      return startJob(ctx, mediaIds, {
        label,
        targetMegapixels: job.targetMegapixels,
        upscale: job.upscale ?? upscaleChoice(await readSettings(ctx)),
        deleteOriginals: job.deleteOriginals,
        allowTransparent: job.allowTransparent,
        retryOf: jobId,
      });
    },
  },
  // Queue consumer only. Throws only for storage errors, which the consumer retries.
  "batch/item": {
    input: itemSchema,
    handler: async (ctx) => {
      requireQueueConsumer(ctx);
      const { jobId, mediaId } = itemSchema.parse(ctx.input);
      const { jobs, results } = batchStorage(ctx);
      const job = await readJob(jobs, jobId);
      const id = resultId(jobId, mediaId);
      // Cancelled or expired jobs, and duplicate deliveries, do nothing.
      if (!job || job.status === "cancelled" || (await results.exists(id))) return { ran: false };
      const result = await upscaleBatchItem(ctx, mediaId, {
        settings: batchSettings(await readSettings(ctx), job),
        deleteOriginal: job.deleteOriginals,
        allowTransparent: job.allowTransparent,
      });
      await saveResult(ctx, results, id, { ...result, jobId, updatedAt: new Date().toISOString() });
      return { ran: true, outcome: result.outcome };
    },
  },
  // Queue consumer only: a message out of retries is recorded as failed, so its job can still finish.
  "batch/record-failure": {
    input: recordFailureSchema,
    handler: async (ctx) => {
      requireQueueConsumer(ctx);
      const { jobId, mediaId, message } = recordFailureSchema.parse(ctx.input);
      const { jobs, results } = batchStorage(ctx);
      const id = resultId(jobId, mediaId);
      if (!(await readJob(jobs, jobId)) || (await results.exists(id))) return { recorded: false };
      const item = await ctx.media?.get(mediaId);
      const row: StoredResult = {
        jobId,
        mediaId,
        filename: item?.filename ?? mediaId,
        outcome: "failed",
        message,
        resultMediaId: null,
        updatedAt: new Date().toISOString(),
      };
      await results.put(id, row);
      return { recorded: true };
    },
  },
};
