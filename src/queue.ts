import { readQueueMessage } from "./batch";
import { resolveSettings } from "./plan";
import { runWithConcurrency } from "./pool";
import { errorFields } from "./upscale";

const PLUGIN_ID = "image-upscale";
// Matches `max_retries` on the queue consumer in the site's wrangler config (see README).
const MAX_RETRIES = 3;
const RETRIES_EXHAUSTED_MESSAGE = `The upscale kept failing after ${MAX_RETRIES} retries. The details are in the Worker logs.`;

/** The parts of a Cloudflare Queues message the consumer uses. */
export interface UpscaleQueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(): void;
}

/** The part of EmDash's runtime the consumer uses. */
export interface UpscaleQueueRuntime {
  handlePluginApiRoute(
    pluginId: string,
    method: string,
    path: string,
    request: Request,
  ): Promise<{ success: boolean; data?: unknown; error?: { code: string; message: string } | undefined }>;
}

/** The Worker's `queue` handler. */
export async function handleImageUpscaleQueue(batch: { readonly messages: readonly UpscaleQueueMessage[] }): Promise<void> {
  // Loaded lazily: `emdash/middleware` only resolves inside the built site.
  const { withEmDashRuntime } = await import("emdash/middleware");
  await withEmDashRuntime((runtime) => processImageUpscaleBatch(batch.messages, runtime));
}

/**
 * Runs `imagesAtATime` messages at once; the queue delivers up to MAX_IMAGES_AT_A_TIME per batch.
 * Upscale failures are recorded by the routes, so only database or route errors retry a message.
 */
export async function processImageUpscaleBatch(messages: readonly UpscaleQueueMessage[], runtime: UpscaleQueueRuntime): Promise<void> {
  const { imagesAtATime } = resolveSettings((await callRoute(runtime, "settings")) ?? {});
  await runWithConcurrency(messages, imagesAtATime, async (message) => {
    const body = readQueueMessage(message.body);
    if (!body) {
      console.error({ event: "image_upscale_queue_message_malformed", messageId: message.id });
      message.ack();
      return;
    }
    try {
      if (body.kind === "auto") await callRoute(runtime, "auto-upscale", { mediaId: body.mediaId });
      else await callRoute(runtime, "batch/item", { jobId: body.jobId, mediaId: body.mediaId });
      message.ack();
    } catch (error) {
      const ids = { messageId: message.id, kind: body.kind, jobId: body.kind === "batch" ? body.jobId : undefined, mediaId: body.mediaId };
      console.error({ event: "image_upscale_queue_message_failed", ...ids, attempts: message.attempts, ...errorFields(error) });
      if (body.kind === "batch" && message.attempts > MAX_RETRIES) {
        // Out of retries: record it, so the job finishes and the image can be retried from the Batch jobs tab.
        try {
          await callRoute(runtime, "batch/record-failure", {
            jobId: body.jobId,
            mediaId: body.mediaId,
            message: RETRIES_EXHAUSTED_MESSAGE,
          });
          message.ack();
          return;
        } catch (recordError) {
          console.error({ event: "image_upscale_queue_record_failure_failed", ...ids, ...errorFields(recordError) });
        }
      }
      message.retry();
    }
  });
}

async function callRoute(runtime: UpscaleQueueRuntime, path: string, body: unknown = {}): Promise<Record<string, unknown> | undefined> {
  const request = new Request("https://image-upscale.internal/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await runtime.handlePluginApiRoute(PLUGIN_ID, "POST", path, request);
  if (!result.success) throw new Error(`${path} failed: ${result.error?.code ?? "UNKNOWN"} ${result.error?.message ?? ""}`.trim());
  return typeof result.data === "object" && result.data !== null ? (result.data as Record<string, unknown>) : undefined;
}
