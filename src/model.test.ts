import { describe, expect, it, vi } from "vitest";
import { buildModelInput, decodeOutputImage, extractOutputImage, runUpscaleModel } from "./model";

const bytes = new Uint8Array([1, 2, 3, 250]);
const base64 = Buffer.from(bytes).toString("base64");

describe("buildModelInput", () => {
  it("sends the image as a data URI with the planned target and format", () => {
    const request = {
      bytes,
      mimeType: "image/png",
      targetMegapixels: 2,
      outputFormat: "webp" as const,
      enhanceDetails: true,
      gateway: "default",
    };
    expect(buildModelInput(request)).toEqual({
      image: `data:image/png;base64,${base64}`,
      target: 2,
      output_format: "webp",
      output_quality: 90,
      enhance_details: true,
      enhance_realism: false,
    });
  });
});

describe("extractOutputImage", () => {
  it("reads the documented { state, result: { image } } shape", () => {
    expect(extractOutputImage({ state: "Completed", result: { image: "data:image/webp;base64,AA==" } })).toBe(
      "data:image/webp;base64,AA==",
    );
  });

  it("reads an unwrapped { image } shape", () => {
    expect(extractOutputImage({ image: "https://example.com/out.webp" })).toBe("https://example.com/out.webp");
  });

  it("throws when there is no image", () => {
    expect(() => extractOutputImage({ state: "Failed", result: {} })).toThrow(/no image field/);
  });
});

describe("decodeOutputImage", () => {
  it("decodes base64 data URIs", async () => {
    expect(new Uint8Array(await decodeOutputImage(`data:image/webp;base64,${base64}`))).toEqual(bytes);
  });

  it("downloads presigned URLs", async () => {
    const fetchImage = vi.fn(async () => new Response(bytes));
    expect(new Uint8Array(await decodeOutputImage("https://storage.example.com/out.webp", fetchImage))).toEqual(bytes);
    expect(fetchImage).toHaveBeenCalledWith("https://storage.example.com/out.webp", { redirect: "error", signal: expect.any(AbortSignal) });
  });

  it("rejects failed downloads and non-https URLs", async () => {
    await expect(decodeOutputImage("https://x.test/a", async () => new Response(null, { status: 403 }))).rejects.toThrow(/HTTP 403/);
    await expect(decodeOutputImage("http://x.test/a")).rejects.toThrow(/not a data URI/);
  });
});

describe("runUpscaleModel", () => {
  it("calls the Pruna model and returns the decoded bytes", async () => {
    const ai = { run: vi.fn(async () => ({ state: "Completed", result: { image: `data:image/webp;base64,${base64}` } })) };
    const output = await runUpscaleModel(ai, {
      bytes,
      mimeType: "image/jpeg",
      targetMegapixels: 1,
      outputFormat: "webp",
      enhanceDetails: false,
      gateway: "my-gateway",
    });
    expect(new Uint8Array(output)).toEqual(bytes);
    expect(ai.run).toHaveBeenCalledWith("pruna/p-image-upscale", expect.objectContaining({ target: 1 }), {
      gateway: { id: "my-gateway" },
      signal: expect.any(AbortSignal),
    });
  });

  it("explains the AI Gateway billing error", async () => {
    const ai = { run: vi.fn(async () => Promise.reject(new Error("2049: Invalid User Credentials"))) };
    const request = {
      bytes,
      mimeType: "image/png",
      targetMegapixels: 1,
      outputFormat: "webp" as const,
      enhanceDetails: false,
      gateway: "default",
    };
    await expect(runUpscaleModel(ai, request)).rejects.toThrow(/"default" gateway needs authentication/);
  });
});
