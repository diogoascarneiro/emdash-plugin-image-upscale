import { MAX_OUTPUT_BYTES, readCappedBody, UPSCALE_TIMEOUT_MS, UpscaleError, type ModelUpscaler, type OutputFormat } from "./plan";

export const UPSCALE_MODELS: Record<ModelUpscaler, string> = {
  pruna: "pruna/p-image-upscale",
  "recraft-crisp": "recraft-ai/recraft-crisp-upscale",
  "topaz-standard-2": "topaz/gigapixel-standard-2",
  "topaz-high-fidelity-3": "topaz/gigapixel-high-fidelity-3",
};
const WEBP_OUTPUT_QUALITY = 90;

export interface AiBinding {
  run(model: string, input: Record<string, unknown>, options?: { gateway?: { id: string }; signal?: AbortSignal }): Promise<unknown>;
}

export function isAiBinding(value: unknown): value is AiBinding {
  return typeof value === "object" && value !== null && "run" in value && typeof value.run === "function";
}

export interface UpscaleRequest {
  upscaler: ModelUpscaler;
  bytes: Uint8Array;
  mimeType: string;
  targetMegapixels: number;
  /** Topaz takes a width and keeps the aspect ratio. */
  outputWidth: number;
  /** One the upscaler can save (see UPSCALER_INFO). */
  outputFormat: OutputFormat;
  enhanceDetails: boolean;
  /** AI Gateway id; not part of the model input. */
  gateway: string;
}

export function buildModelInput(request: UpscaleRequest): Record<string, unknown> {
  const image = `data:${request.mimeType};base64,${Buffer.from(request.bytes.buffer, request.bytes.byteOffset, request.bytes.byteLength).toString("base64")}`;
  switch (request.upscaler) {
    case "pruna":
      return {
        image,
        target: request.targetMegapixels,
        output_format: request.outputFormat,
        output_quality: WEBP_OUTPUT_QUALITY,
        enhance_details: request.enhanceDetails,
        enhance_realism: false,
      };
    case "recraft-crisp":
      return { image, image_format: request.outputFormat };
    case "topaz-standard-2":
    case "topaz-high-fidelity-3":
      // Face recovery redraws faces; off, like the other upscalers' realism options.
      return { image, output_width: request.outputWidth, output_format: request.outputFormat, face_enhancement: false };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * The model docs contradict themselves: the schema says `result.image` is a presigned URL,
 * the example returns a base64 data URI. Accept both, wrapped in `result` or not.
 */
export function extractOutputImage(response: unknown, model: string): string {
  const result = isRecord(response) && isRecord(response.result) ? response.result : response;
  const image = isRecord(result) ? result.image : undefined;
  if (typeof image !== "string" || image.length === 0) {
    throw new Error(`Unexpected ${model} response: no image field`);
  }
  return image;
}

const DATA_URI_PATTERN = /^data:[^;,]+;base64,/;

export async function decodeOutputImage(image: string, model: string, fetchImage: typeof fetch = fetch): Promise<ArrayBuffer> {
  const dataUriPrefix = DATA_URI_PATTERN.exec(image);
  if (dataUriPrefix) {
    const decodedBytes = ((image.length - dataUriPrefix[0].length) * 3) / 4;
    if (decodedBytes > MAX_OUTPUT_BYTES)
      throw new UpscaleError(`${model} returned about ${Math.round(decodedBytes)} bytes, over the ${MAX_OUTPUT_BYTES}-byte limit`);
    return Uint8Array.from(Buffer.from(image.slice(dataUriPrefix[0].length), "base64")).buffer;
  }

  if (!image.startsWith("https://")) throw new Error(`Unexpected ${model} output: not a data URI or https URL`);
  // shortcut: the models' storage hosts are undocumented, so there's no host allow-list; add one once real responses show them.
  const response = await fetchImage(image, { redirect: "error", signal: AbortSignal.timeout(UPSCALE_TIMEOUT_MS) });
  if (!response.ok) throw new UpscaleError(`Downloading the upscaled image failed with HTTP ${response.status}`);
  return readCappedBody(response, model);
}

// Third-party models bill through AI Gateway unified billing: 2049 = gateway not authenticated, 2021 = no credits,
// 7007 = the account can't use unified billing.
const GATEWAY_BILLING_ERROR = /\b(2049|2021|7007)\b/;

export async function runUpscaleModel(ai: AiBinding, request: UpscaleRequest): Promise<ArrayBuffer> {
  const model = UPSCALE_MODELS[request.upscaler];
  let response: unknown;
  try {
    response = await ai.run(model, buildModelInput(request), {
      gateway: { id: request.gateway },
      signal: AbortSignal.timeout(UPSCALE_TIMEOUT_MS),
    });
  } catch (error) {
    const billingError = GATEWAY_BILLING_ERROR.exec(error instanceof Error ? error.message : String(error));
    if (!billingError) throw error;
    throw new UpscaleError(
      `Workers AI rejected the request (error ${billingError[1]}). ${model} is billed through AI Gateway unified billing: ` +
        `the "${request.gateway}" gateway needs authentication turned on, and the account needs unified billing with AI Gateway credits.`,
      { cause: error },
    );
  }
  return decodeOutputImage(extractOutputImage(response, model), model);
}
