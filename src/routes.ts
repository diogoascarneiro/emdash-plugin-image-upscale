import { PluginRouteError, type PluginRoute } from "emdash";
import { z } from "astro/zod";
import { runAutoUpscale } from "./auto-upscale";
import { batchRoutes, libraryFilterOptions, libraryFilterSchema, requireQueueConsumer } from "./batch";
import {
  AI_GATEWAY_ID_PATTERN,
  MAX_BATCH_IMAGES,
  MAX_IMAGES_AT_A_TIME,
  MAX_TARGET_MEGAPIXELS,
  publicErrorMessage,
  TRANSPARENT_IMAGE_CODE,
  UPSCALERS,
  USAGE_INDEX_FILTERS,
} from "./plan";
import { recordCopies } from "./copies";
import { readSettings } from "./settings";
import {
  checkImagesReachable,
  deleteMediaIfUnused,
  errorFields,
  findLinkedFileKeys,
  findEntryInfo,
  findMediaUsage,
  findUnlinkedCopies,
  readSiteInfo,
  hasAiBinding,
  isUsageIndexComplete,
  countLibraryImages,
  listLibraryImages,
  upscaleMedia,
  AI_BINDING_MISSING,
  TransparentImageError,
} from "./upscale";

export const LIBRARY_PAGE_SIZE = 25;
const MAX_USAGE_ENTRIES = 500;
const REACHABILITY_KV_KEY = "images-reachable";
const OLDER_COPIES_KV_KEY = "older-copies-checked";
const CLEANUP_STEPS = ["used-with-copy", "unused-with-copy", "unused"] as const;
const REACHABILITY_CACHE_MS = 10 * 60 * 1000;
// Shorter for "not reachable", so the banner goes soon after Access is fixed.
const UNREACHABLE_CACHE_MS = 60 * 1000;

const mediaIdSchema = z.string().min(1).max(64);
const targetSchema = z.number().int().min(1).max(MAX_TARGET_MEGAPIXELS);

const librarySchema = libraryFilterSchema.extend({ page: z.number().int().min(1).default(1) });

const usageSchema = z.object({
  mediaId: mediaIdSchema,
  /** false: content is only checked for links to the file, for callers that read EmDash's usage index. */
  includeContent: z.boolean().default(true),
  // Replacing an image in posts needs every post, not just the first few.
  entriesPerCollection: z.number().int().min(1).max(MAX_USAGE_ENTRIES).default(20),
});

const deleteSchema = z.object({ mediaId: mediaIdSchema });
const imageSchema = z.object({ mediaId: mediaIdSchema });
const entryInfoSchema = z.object({
  entries: z
    .array(
      z.object({
        collection: z
          .string()
          .regex(/^[a-z0-9_]+$/)
          .max(64),
        id: z.string().min(1).max(64),
      }),
    )
    .max(500),
});

const upscaleSchema = z.object({
  mediaId: mediaIdSchema,
  targetMegapixels: targetSchema,
  deleteOriginal: z.boolean(),
  /** Someone confirmed upscaling an image with transparent areas. */
  allowTransparent: z.boolean().optional(),
});

const mcpUpscaleSchema = z.object({
  mediaId: mediaIdSchema,
  /** Defaults to the target in Settings. */
  targetMegapixels: targetSchema.optional(),
  allowTransparent: z
    .boolean()
    .optional()
    .describe("Upscale even if the image has transparent areas, which will probably turn black or a solid colour. Off by default."),
});

const mcpBatchStartSchema = z
  .object({
    mediaIds: z.array(mediaIdSchema).min(1).max(MAX_BATCH_IMAGES).optional(),
    // filter has no default here, so an agent can't start a batch of every candidate by leaving it out.
    matching: libraryFilterSchema.extend({ filter: libraryFilterSchema.shape.filter.unwrap() }).optional(),
  })
  .refine((input) => !input.mediaIds !== !input.matching, "Pass either mediaIds or matching.");

const settingsSchema = z.object({
  autoUpscale: z.boolean(),
  upscaler: z.enum(UPSCALERS),
  targetMegapixels: targetSchema,
  outputFormat: z.enum(["webp", "png", "jpeg"]),
  autoDeleteOriginal: z.boolean(),
  enhanceDetails: z.boolean(),
  aiGateway: z.string().regex(AI_GATEWAY_ID_PATTERN),
  imagesAtATime: z.number().int().min(1).max(MAX_IMAGES_AT_A_TIME),
});

const autoUpscaleSchema = z.object({ mediaId: mediaIdSchema });

// All routes keep EmDash's default `plugins:manage` permission, so only admins can call them.
export const routes: Record<string, PluginRoute> = {
  settings: {
    handler: async (ctx) => readSettings(ctx),
  },
  "settings/save": {
    input: settingsSchema,
    handler: async (ctx) => {
      const values = settingsSchema.parse(ctx.input);
      if (values.upscaler !== "cloudflare-images" && !(await hasAiBinding()))
        throw new PluginRouteError("NO_AI_BINDING", AI_BINDING_MISSING, 400);
      await Promise.all(Object.entries(values).map(([key, value]) => ctx.settings.set(key, value)));
      return readSettings(ctx);
    },
  },
  "site-info": {
    handler: async () => readSiteInfo(),
  },
  "entries/info": {
    input: entryInfoSchema,
    handler: async (ctx) => findEntryInfo(entryInfoSchema.parse(ctx.input).entries),
  },
  image: {
    input: imageSchema,
    handler: async (ctx) => {
      const { mediaId } = imageSchema.parse(ctx.input);
      const { items } = await listLibraryImages({ ids: [mediaId], page: 1, perPage: 1 });
      if (!items[0]) throw new PluginRouteError("NOT_FOUND", "This image doesn't exist any more.", 404);
      return items[0];
    },
  },
  library: {
    input: librarySchema,
    // Explicit because an MCP tool uses it; same as the default.
    permission: "plugins:manage",
    handler: async (ctx) => {
      const { page, search, collection, filter, sort } = librarySchema.parse(ctx.input);
      const [settings, usageIndexReady] = await Promise.all([readSettings(ctx), isUsageIndexComplete()]);
      // Without a complete index the unused views can't be answered quickly, so they stay empty and the page says why.
      if (USAGE_INDEX_FILTERS.has(filter) && !usageIndexReady) {
        return { items: [], total: 0, perPage: LIBRARY_PAGE_SIZE, usageIndexReady };
      }
      const options = libraryFilterOptions(filter, settings);
      const result = await listLibraryImages({ page, perPage: LIBRARY_PAGE_SIZE, search, collection, sort, ...options });
      return { ...result, perPage: LIBRARY_PAGE_SIZE, usageIndexReady };
    },
  },
  // How much each Cleanup step holds, for the step and tab counts. One query per step, run one after another.
  "cleanup/summary": {
    handler: async (ctx) => {
      const [settings, usageIndexReady, olderCopiesChecked] = await Promise.all([
        readSettings(ctx),
        isUsageIndexComplete(),
        // Only feeds a hint line, so a KV hiccup shouldn't take the step counts down with it.
        ctx.kv.get<{ checkedAt: string; linked: number }>(OLDER_COPIES_KV_KEY).catch(() => null),
      ]);
      const counts: Partial<Record<(typeof CLEANUP_STEPS)[number], number>> = {};
      if (usageIndexReady) {
        const linkedFileKeys = await findLinkedFileKeys();
        for (const filter of CLEANUP_STEPS) {
          const options = libraryFilterOptions(filter, settings);
          counts[filter] = await countLibraryImages({ ...options, linkedFileKeys });
        }
      }
      return { counts: usageIndexReady ? counts : null, olderCopiesChecked: olderCopiesChecked ?? null };
    },
  },
  usage: {
    input: usageSchema,
    handler: async (ctx) => {
      const { mediaId, includeContent, entriesPerCollection } = usageSchema.parse(ctx.input);
      try {
        return await findMediaUsage(mediaId, { includeContent, entriesPerCollection });
      } catch (error) {
        ctx.log.error("image_upscale_usage_check_failed", { mediaId, ...errorFields(error) });
        throw new PluginRouteError("USAGE_CHECK_FAILED", publicErrorMessage(error), 400);
      }
    },
  },
  upscale: {
    input: upscaleSchema,
    handler: async (ctx) => {
      const { mediaId, targetMegapixels, deleteOriginal, allowTransparent } = upscaleSchema.parse(ctx.input);
      const settings = { ...(await readSettings(ctx)), targetMegapixels };
      try {
        return await upscaleMedia(ctx, mediaId, { deleteOriginal, settings, allowTransparent });
      } catch (error) {
        if (error instanceof TransparentImageError) throw new PluginRouteError(TRANSPARENT_IMAGE_CODE, error.message, 409);
        ctx.log.error("image_upscale_failed", { mediaId, ...errorFields(error) });
        throw new PluginRouteError("UPSCALE_FAILED", publicErrorMessage(error), 400);
      }
    },
  },
  // Deletes any media item, but only after a full usage scan finds nothing using it.
  "media/delete": {
    input: deleteSchema,
    handler: async (ctx) => {
      const { mediaId } = deleteSchema.parse(ctx.input);
      try {
        return await deleteMediaIfUnused(ctx, mediaId);
      } catch (error) {
        ctx.log.error("image_upscale_delete_failed", { mediaId, ...errorFields(error) });
        throw new PluginRouteError("DELETE_FAILED", publicErrorMessage(error), 400);
      }
    },
  },
  // Links copies made before the plugin recorded pairs, so the Cleanup views and batch skips see them.
  "copies/link-older": {
    handler: async (ctx) => {
      try {
        const pairs = await findUnlinkedCopies();
        await recordCopies(ctx, pairs);
        ctx.log.info("image_upscale_older_copies_linked", { count: pairs.length });
        // The links are saved by now; failing to remember the run only means the call-to-action card shows again.
        await ctx.kv
          .set(OLDER_COPIES_KV_KEY, { checkedAt: new Date().toISOString(), linked: pairs.length })
          .catch((error: unknown) => ctx.log.warn("image_upscale_older_copies_checked_save_failed", errorFields(error)));
        return { linked: pairs.length };
      } catch (error) {
        ctx.log.error("image_upscale_link_copies_failed", errorFields(error));
        throw new PluginRouteError("LINK_COPIES_FAILED", publicErrorMessage(error), 400);
      }
    },
  },
  "ai-binding": {
    handler: async () => ({ available: await hasAiBinding() }),
  },
  "images-reachable": {
    handler: async (ctx) => {
      if ((await readSettings(ctx)).upscaler !== "cloudflare-images") return { reachable: true };
      const cached = await ctx.kv.get<{ reachable: boolean | null; checkedAt: number }>(REACHABILITY_KV_KEY);
      const maxAge = cached?.reachable === false ? UNREACHABLE_CACHE_MS : REACHABILITY_CACHE_MS;
      if (cached && Date.now() - cached.checkedAt < maxAge) return { reachable: cached.reachable };
      const reachable = await checkImagesReachable(ctx);
      await ctx.kv.set(REACHABILITY_KV_KEY, { reachable, checkedAt: Date.now() });
      return { reachable };
    },
  },
  // Queue consumer only: the upload hook queues new uploads when automatic upscaling is on.
  "auto-upscale": {
    input: autoUpscaleSchema,
    handler: async (ctx) => {
      requireQueueConsumer(ctx);
      await runAutoUpscale(autoUpscaleSchema.parse(ctx.input).mediaId, ctx);
      return { done: true };
    },
  },
  ...batchRoutes,
  // Agent versions of upscale and batch start: they never delete an original.
  "mcp/upscale": {
    input: mcpUpscaleSchema,
    permission: "plugins:manage",
    handler: async (ctx) => {
      const { mediaId, targetMegapixels, allowTransparent } = mcpUpscaleSchema.parse(ctx.input);
      const target = targetMegapixels ?? (await readSettings(ctx)).targetMegapixels;
      return routes.upscale!.handler({ ...ctx, input: { mediaId, targetMegapixels: target, deleteOriginal: false, allowTransparent } });
    },
  },
  "mcp/batch-start": {
    input: mcpBatchStartSchema,
    permission: "plugins:manage",
    handler: async (ctx) => {
      const { mediaIds, matching } = mcpBatchStartSchema.parse(ctx.input);
      const selection = mediaIds ? { mediaIds } : { matching };
      return routes["batch/start"]!.handler({ ...ctx, input: { selection, deleteOriginals: false } });
    },
  },
};

/** For agents: find, upscale and batch, with nothing that deletes. EmDash admins enable them per plugin. */
export const mcpTools = {
  find_images: {
    description:
      'Lists media library images, 25 a page. filter "candidates" (default) lists images below the target resolution that can be upscaled; "all" lists every image. search matches filenames and the slugs of content using the image.',
    route: "library",
    input: librarySchema,
  },
  upscale_image: {
    description:
      "Upscales one image. Images used in content get a new upscaled copy and keep the original; unused images are replaced in place and the original is kept as a renamed copy. Takes 10–30 seconds. Images with transparent areas are refused unless allowTransparent is true; ask the user first, because those areas will probably turn black or a solid colour.",
    route: "mcp/upscale",
    input: mcpUpscaleSchema,
  },
  start_batch: {
    description:
      "Queues a server batch upscale, by media ids or by a find_images filter (filter is required), and returns the job. Needs the site's upscale queue. Never deletes originals. Images with transparent areas are skipped.",
    route: "mcp/batch-start",
    input: mcpBatchStartSchema,
  },
  batch_jobs: {
    description: "Lists recent batch jobs with their status and counts of replaced, copied, skipped and failed images.",
    route: "batch/jobs",
    input: z.object({}),
  },
};
