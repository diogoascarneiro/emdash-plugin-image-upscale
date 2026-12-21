import { describe, expect, it, vi } from "vitest";
import { upscaleWithCloudflareImages } from "./cloudflare-images";
import { UpscaleError } from "./plan";

const request = { sourceUrl: "https://example.com/_emdash/api/media/file/A.png", width: 1886, height: 1061 };

describe("upscaleWithCloudflareImages", () => {
  it("asks for an AI upscale to the planned size as WebP and returns the bytes", async () => {
    const fetchImage = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/webp" } }));
    expect(new Uint8Array(await upscaleWithCloudflareImages(request, fetchImage))).toEqual(new Uint8Array([1, 2, 3]));
    expect(fetchImage).toHaveBeenCalledWith(request.sourceUrl, {
      headers: { Accept: "image/webp" },
      signal: expect.any(AbortSignal),
      cf: { image: { width: 1886, height: 1061, fit: "scale-up", upscale: "generate", format: "webp", quality: 90 } },
    });
  });

  it("shows the HTTP status and keeps the Cloudflare error code for the logs when the transform is refused", async () => {
    const fetchImage = async () => new Response("ERROR 9401: Transformation origin is not in allowed origins list", { status: 403 });
    const failure = upscaleWithCloudflareImages(request, fetchImage);
    await expect(failure).rejects.toBeInstanceOf(UpscaleError);
    await expect(failure).rejects.toMatchObject({
      message: "Cloudflare Images returned HTTP 403",
      cause: expect.stringMatching(/^ERROR 9401/),
    });
  });

  it("rejects an untransformed response, as happens outside a zone with Image Transformations", async () => {
    const fetchImage = async () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } });
    await expect(upscaleWithCloudflareImages(request, fetchImage)).rejects.toThrow(/image\/png instead of an upscaled WebP/);
  });

  it("passes on Cloudflare's reason when it falls back to another format", async () => {
    const warning = 'cf-images 299 "image too large for WebP", cf-images 299 "cache-control is too restrictive"';
    const fetchImage = async () => new Response(new Uint8Array([1]), { headers: { "content-type": "image/jpeg", warning } });
    await expect(upscaleWithCloudflareImages(request, fetchImage)).rejects.toThrow(
      "Cloudflare Images returned image/jpeg instead of an upscaled WebP: image too large for WebP.",
    );
  });

  it("refuses bodies over the size limit", async () => {
    const fetchImage = async () =>
      new Response(new Uint8Array([1]), { headers: { "content-type": "image/webp", "content-length": String(64 * 1024 * 1024) } });
    await expect(upscaleWithCloudflareImages(request, fetchImage)).rejects.toThrow(/over the \d+-byte limit/);
  });

  it("explains a timeout", async () => {
    const fetchImage = async () => {
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    await expect(upscaleWithCloudflareImages(request, fetchImage)).rejects.toThrow("Cloudflare Images didn't respond within 90 seconds");
  });

  it("rethrows other fetch errors unchanged", async () => {
    const failure = new TypeError("network down");
    await expect(upscaleWithCloudflareImages(request, async () => Promise.reject(failure))).rejects.toBe(failure);
  });
});
