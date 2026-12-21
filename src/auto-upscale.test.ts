import type { PluginContext } from "emdash";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAutoUpscale } from "./auto-upscale";
import { MediaInUseError, TransparentImageError, upscaleMedia } from "./upscale";

vi.mock("cloudflare:workers", () => ({ env: {} }));
vi.mock("./upscale", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upscale")>()),
  upscaleMedia: vi.fn(),
}));

function setup() {
  const stored: Record<string, unknown> = { autoUpscale: true };
  const log = { info: vi.fn(), error: vi.fn() };
  const ctx = {
    settings: { get: vi.fn(async (key: string) => stored[key] ?? null) },
    media: { get: vi.fn(async () => ({ id: "m1", filename: "m1.png", mimeType: "image/png", width: 640, height: 480, size: 1000 })) },
    log,
  } as unknown as PluginContext;
  return { ctx, log };
}

describe("runAutoUpscale", () => {
  beforeEach(() => vi.resetAllMocks());

  it("logs a transparent image as skipped info, not as an error, and doesn't rethrow", async () => {
    vi.mocked(upscaleMedia).mockRejectedValue(new TransparentImageError("transparent"));
    const { ctx, log } = setup();
    await expect(runAutoUpscale("m1", ctx)).resolves.toBeUndefined();
    expect(log.info).toHaveBeenCalledWith("image_upscale_auto_skipped_transparent", { mediaId: "m1" });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("never lets automatic upscaling touch transparent images", async () => {
    vi.mocked(upscaleMedia).mockResolvedValue({ originalMediaId: "m1" } as never);
    const { ctx } = setup();
    await runAutoUpscale("m1", ctx);
    const options = vi.mocked(upscaleMedia).mock.lastCall?.[2];
    expect(options).toMatchObject({ skipIfInUse: true });
    expect(options?.allowTransparent).toBeFalsy();
  });

  it("logs an image already in use as skipped info", async () => {
    vi.mocked(upscaleMedia).mockRejectedValue(new MediaInUseError("in use"));
    const { ctx, log } = setup();
    await runAutoUpscale("m1", ctx);
    expect(log.info).toHaveBeenCalledWith("image_upscale_auto_skipped_in_use", { mediaId: "m1" });
    expect(log.error).not.toHaveBeenCalled();
  });

  it("logs any other failure as an error and doesn't rethrow, so the queue doesn't retry a billed upscale", async () => {
    vi.mocked(upscaleMedia).mockRejectedValue(new Error("billing"));
    const { ctx, log } = setup();
    await expect(runAutoUpscale("m1", ctx)).resolves.toBeUndefined();
    expect(log.error).toHaveBeenCalledWith("image_upscale_auto_failed", expect.objectContaining({ mediaId: "m1" }));
    expect(log.info).not.toHaveBeenCalled();
  });

  it("doesn't upscale when automatic upscaling is off", async () => {
    const { ctx } = setup();
    vi.mocked(ctx.settings.get).mockResolvedValue(null);
    await runAutoUpscale("m1", ctx);
    expect(upscaleMedia).not.toHaveBeenCalled();
  });
});
