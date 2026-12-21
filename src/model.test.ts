import { describe, expect, it, vi } from "vitest";
import { buildModelInput, decodeOutputImage, extractOutputImage, runUpscaleModel } from "./model";
import { MAX_OUTPUT_BYTES } from "./plan";

const bytes = new Uint8Array([1, 2, 3, 250]);
const base64 = Buffer.from(bytes).toString("base64");
const baseRequest = {
  upscaler: "pruna" as const,
  bytes,
  mimeType: "image/png",
  targetMegapixels: 2,
  outputWidth: 1885,
  outputFormat: "webp" as const,
  enhanceDetails: true,
  gateway: "default",
};

describe("buildModelInput", () => {
  it("sends Pruna the image as a data URI with the planned target and format", () => {
    expect(buildModelInput(baseRequest)).toEqual({
      image: `data:image/png;base64,${base64}`,
      target: 2,
      output_format: "webp",
      output_quality: 90,
      enhance_details: true,
      enhance_realism: false,
    });
  });

  it("sends Recraft only the image and format: it can't be given a size", () => {
    expect(buildModelInput({ ...baseRequest, upscaler: "recraft-crisp", outputFormat: "png" })).toEqual({
      image: `data:image/png;base64,${base64}`,
      image_format: "png",
    });
  });

  it("sends Topaz the planned width and format, with face recovery off", () => {
    for (const upscaler of ["topaz-standard-2", "topaz-high-fidelity-3"] as const) {
      expect(buildModelInput({ ...baseRequest, upscaler, outputFormat: "jpeg" })).toEqual({
        image: `data:image/png;base64,${base64}`,
        output_width: 1885,
        output_format: "jpeg",
        face_enhancement: false,
      });
    }
  });
});

describe("extractOutputImage", () => {
  it("reads the documented { state, result: { image } } shape", () => {
    expect(extractOutputImage({ state: "Completed", result: { image: "data:image/webp;base64,AA==" } }, "m")).toBe(
      "data:image/webp;base64,AA==",
    );
  });

  it("reads an unwrapped { image } shape", () => {
    expect(extractOutputImage({ image: "https://example.com/out.webp" }, "m")).toBe("https://example.com/out.webp");
  });

  it("throws when there is no image", () => {
    expect(() => extractOutputImage({ state: "Failed", result: {} }, "m")).toThrow(/no image field/);
  });
});

describe("decodeOutputImage", () => {
  it("decodes base64 data URIs", async () => {
    expect(new Uint8Array(await decodeOutputImage(`data:image/webp;base64,${base64}`, "m"))).toEqual(bytes);
  });

  it("downloads presigned URLs", async () => {
    const fetchImage = vi.fn(async () => new Response(bytes));
    expect(new Uint8Array(await decodeOutputImage("https://storage.example.com/out.webp", "m", fetchImage))).toEqual(bytes);
    expect(fetchImage).toHaveBeenCalledWith("https://storage.example.com/out.webp", { redirect: "error", signal: expect.any(AbortSignal) });
  });

  it("refuses a data URI over the output size limit without decoding it", async () => {
    const tooLarge = `data:image/png;base64,${"A".repeat(Math.ceil((MAX_OUTPUT_BYTES * 4) / 3) + 4)}`;
    await expect(decodeOutputImage(tooLarge, "m")).rejects.toThrow(/over the \d+-byte limit/);
  });

  it("rejects failed downloads and non-https URLs", async () => {
    await expect(decodeOutputImage("https://x.test/a", "m", async () => new Response(null, { status: 403 }))).rejects.toThrow(/HTTP 403/);
    await expect(decodeOutputImage("http://x.test/a", "m")).rejects.toThrow(/not a data URI/);
  });
});

describe("runUpscaleModel", () => {
  it("calls the Pruna model and returns the decoded bytes", async () => {
    const ai = { run: vi.fn(async () => ({ state: "Completed", result: { image: `data:image/webp;base64,${base64}` } })) };
    const output = await runUpscaleModel(ai, { ...baseRequest, targetMegapixels: 1, gateway: "my-gateway" });
    expect(new Uint8Array(output)).toEqual(bytes);
    expect(ai.run).toHaveBeenCalledWith("pruna/p-image-upscale", expect.objectContaining({ target: 1 }), {
      gateway: { id: "my-gateway" },
      signal: expect.any(AbortSignal),
    });
  });

  it("calls each upscaler's own model", async () => {
    const ai = { run: vi.fn(async (_model: string) => ({ result: { image: `data:image/png;base64,${base64}` } })) };
    for (const upscaler of ["recraft-crisp", "topaz-standard-2", "topaz-high-fidelity-3"] as const)
      await runUpscaleModel(ai, { ...baseRequest, upscaler, outputFormat: "png" });
    expect(ai.run.mock.calls.map(([model]) => model)).toEqual([
      "recraft-ai/recraft-crisp-upscale",
      "topaz/gigapixel-standard-2",
      "topaz/gigapixel-high-fidelity-3",
    ]);
  });

  it("explains the AI Gateway billing error", async () => {
    const ai = { run: vi.fn(async () => Promise.reject(new Error("2049: Invalid User Credentials"))) };
    await expect(runUpscaleModel(ai, { ...baseRequest, upscaler: "topaz-standard-2" })).rejects.toThrow(
      /"default" gateway needs authentication/,
    );
    ai.run.mockRejectedValueOnce(new Error("7007: This request is not eligible for unified billing and has no provider credentials"));
    await expect(runUpscaleModel(ai, { ...baseRequest, upscaler: "recraft-crisp" })).rejects.toThrow(/error 7007\).*unified billing/);
  });
});
