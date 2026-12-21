import { readCappedBody, UPSCALE_TIMEOUT_MS, UpscaleError } from "./plan";

const WEBP_QUALITY = 90;

export interface ImagesUpscaleRequest {
  sourceUrl: string;
  width: number;
  height: number;
}

async function fetchImageWithinTimeout(url: string, fetchImage: typeof fetch, init: RequestInit): Promise<Response> {
  try {
    return await fetchImage(url, { ...init, signal: AbortSignal.timeout(UPSCALE_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new UpscaleError(`Cloudflare Images didn't respond within ${UPSCALE_TIMEOUT_MS / 1000} seconds`, { cause: error });
    }
    throw error;
  }
}

/**
 * The Images binding silently ignores `upscale`, so this uses the fetch interface. Transformations only run on
 * the site's own Cloudflare zone, for sources the zone allows, so anywhere else the image comes back
 * untransformed and the WebP check below fails.
 */
export async function upscaleWithCloudflareImages(request: ImagesUpscaleRequest, fetchImage: typeof fetch = fetch): Promise<ArrayBuffer> {
  const response = await fetchImageWithinTimeout(request.sourceUrl, fetchImage, {
    // Without a WebP Accept header the resizer picks JPEG even when format is webp.
    headers: { Accept: "image/webp" },
    cf: {
      image: {
        width: request.width,
        height: request.height,
        fit: "scale-up",
        upscale: "generate",
        format: "webp",
        quality: WEBP_QUALITY,
      },
    },
  });
  if (!response.ok) {
    // The body names the Cloudflare error code; it goes to the logs through the cause.
    const detail = (await response.text().catch(() => "")).trim().slice(0, 200);
    throw new UpscaleError(`Cloudflare Images returned HTTP ${response.status}`, detail ? { cause: detail } : undefined);
  }
  const contentType = response.headers.get("content-type") ?? "unknown";
  if (!contentType.startsWith("image/webp")) {
    const reasons = imagesWarnings(response.headers.get("warning"));
    throw new UpscaleError(
      reasons.length > 0
        ? `Cloudflare Images returned ${contentType} instead of an upscaled WebP: ${reasons.join("; ")}.`
        : `Cloudflare Images returned ${contentType} instead of an upscaled WebP. AI upscaling only runs ` +
            "on a Cloudflare zone with Image Transformations on, for images served from that zone.",
    );
  }
  return readCappedBody(response, "Cloudflare Images");
}

// Cloudflare explains a fallback in `Warning: cf-images 299 "<reason>"` headers; the cache one shows on every response here.
function imagesWarnings(header: string | null): string[] {
  return [...(header ?? "").matchAll(/cf-images \d+ "([^"]+)"/g)]
    .map((match) => match[1])
    .filter((reason) => !reason.startsWith("cache-control"));
}
