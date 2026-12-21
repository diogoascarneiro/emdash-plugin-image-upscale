import type { PluginContext } from "emdash";
import { sendToQueue } from "./batch";
import { planUpscale } from "./plan";
import { readSettings } from "./settings";
import { errorFields, MediaInUseError, TransparentImageError, upscaleMedia } from "./upscale";

export const CLEANUP_TASK_PREFIX = "cleanup-";
// Gives editors time to save drafts that already use the original before it's deleted.
const AUTO_DELETE_DELAY_MS = 24 * 60 * 60 * 1000;

/** Runs in the upload request, so it only queues; the queue consumer does the slow work. */
export async function queueAutoUpscale(mediaId: string, ctx: PluginContext): Promise<void> {
  const settings = await readSettings(ctx);
  const item = await ctx.media?.get(mediaId);
  if (!settings.autoUpscale || !item || !planUpscale(item, settings.targetMegapixels, settings.upscaler).upscale) return;
  await sendToQueue([{ kind: "auto", mediaId }]);
}

export async function runAutoUpscale(mediaId: string, ctx: PluginContext): Promise<void> {
  const settings = await readSettings(ctx);
  const item = await ctx.media?.get(mediaId);
  if (!settings.autoUpscale || !item || !planUpscale(item, settings.targetMegapixels, settings.upscaler).upscale) return;
  try {
    const result = await upscaleMedia(ctx, mediaId, { deleteOriginal: false, settings, skipIfInUse: true });
    if (settings.autoDeleteOriginal && ctx.cron) {
      // Not rethrown: a retry would find the image already upscaled and never schedule the cleanup either.
      await ctx.cron
        .schedule(`${CLEANUP_TASK_PREFIX}${result.originalMediaId}`, {
          schedule: new Date(Date.now() + AUTO_DELETE_DELAY_MS).toISOString(),
          data: { mediaId: result.originalMediaId },
        })
        .catch((error: unknown) => ctx.log.error("image_upscale_cleanup_schedule_failed", { mediaId, ...errorFields(error) }));
    }
  } catch (error) {
    if (error instanceof MediaInUseError) return ctx.log.info("image_upscale_auto_skipped_in_use", { mediaId });
    if (error instanceof TransparentImageError) return ctx.log.info("image_upscale_auto_skipped_transparent", { mediaId });
    // Not rethrown: most failures (billing, refused transform, unexpected output) repeat on every retry,
    // and each retry is a billed upscale. The image stays in the library for a manual run.
    ctx.log.error("image_upscale_auto_failed", { mediaId, ...errorFields(error) });
  }
}
