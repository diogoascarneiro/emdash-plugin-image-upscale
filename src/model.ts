import { readCappedBody, UPSCALE_TIMEOUT_MS, UpscaleError, type OutputFormat } from "./plan";

export const UPSCALE_MODEL = "pruna/p-image-upscale";
// shortcut: a fixed gateway name, fine while Pruna is behind PRUNA_UPSCALER_ENABLED; make it a plugin option before turning Pruna on.
export const AI_GATEWAY_ID = "image-upscale";
const WEBP_OUTPUT_QUALITY = 90;

export interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: { gateway?: { id: string }; signal?: AbortSignal }): Promise<unknown>;
}

export function isAiBinding(value: unknown): value is AiBinding {
  return typeof value === "object" && value !== null && "run" in value && typeof value.run === "function";
}

export interface UpscaleRequest {
  bytes: Uint8Array;
  mimeType: string;
  targetMegapixels: number;
  outputFormat: OutputFormat;
  enhanceDetails: boolean;
}

export function buildModelInput(request: UpscaleRequest): Record<string, unknown> {
  return {
    image: `data:${request.mimeType};base64,${Buffer.from(request.bytes.buffer, request.bytes.byteOffset, request.bytes.byteLength).toString("base64")}`,
    target: request.targetMegapixels,
    output_format: request.outputFormat,
    output_quality: WEBP_OUTPUT_QUALITY,
    enhance_details: request.enhanceDetails,
    enhance_realism: false,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The model docs contradict themselves: the schema says `result.image` is a presigned URL,
 * the example returns a base64 data URI. Accept both, wrapped in `result` or not.
 */
export function extractOutputImage(response: unknown): string {
  const result = isRecord(response) && isRecord(response.result) ? response.result : response;
  const image = isRecord(result) ? result.image : undefined;
  if (typeof image !== "string" || image.length === 0) {
    throw new Error(`Unexpected ${UPSCALE_MODEL} response: no image field`);
  }
  return image;
}

const DATA_URI_PATTERN = /^data:[^;,]+;base64,/;

export async function decodeOutputImage(image: string, fetchImage: typeof fetch = fetch): Promise<ArrayBuffer> {
  const dataUriPrefix = DATA_URI_PATTERN.exec(image);
  if (dataUriPrefix) return Uint8Array.from(Buffer.from(image.slice(dataUriPrefix[0].length), "base64")).buffer;

  if (!image.startsWith("https://")) throw new Error(`Unexpected ${UPSCALE_MODEL} output: not a data URI or https URL`);
  // shortcut: Pruna's storage host is undocumented, so there's no host allow-list; add one once a real response shows it.
  const response = await fetchImage(image, { redirect: "error", signal: AbortSignal.timeout(UPSCALE_TIMEOUT_MS) });
  if (!response.ok) throw new UpscaleError(`Downloading the upscaled image failed with HTTP ${response.status}`);
  return readCappedBody(response, UPSCALE_MODEL);
}

// Third-party models bill through AI Gateway unified billing: 2049 = gateway not authenticated, 2021 = no credits.
const GATEWAY_BILLING_ERROR = /\b(2049|2021)\b/;

export async function runUpscaleModel(ai: AiBinding, request: UpscaleRequest): Promise<ArrayBuffer> {
  let response: unknown;
  try {
    response = await ai.run(UPSCALE_MODEL, buildModelInput(request), {
      gateway: { id: AI_GATEWAY_ID },
      signal: AbortSignal.timeout(UPSCALE_TIMEOUT_MS),
    });
  } catch (error) {
    const billingError = GATEWAY_BILLING_ERROR.exec(error instanceof Error ? error.message : String(error));
    if (!billingError) throw error;
    throw new UpscaleError(
      `Workers AI rejected the request (error ${billingError[1]}). ${UPSCALE_MODEL} is billed through AI Gateway unified billing: ` +
        `the "${AI_GATEWAY_ID}" gateway needs authentication turned on and AI Gateway credits on the account.`,
      { cause: error },
    );
  }
  return decodeOutputImage(extractOutputImage(response));
}
