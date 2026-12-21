import { describe, expect, it, vi } from "vitest";
import { imageUpscale } from "./index";
import { createPlugin, PLUGIN_STORAGE } from "./plugin";

vi.mock("cloudflare:workers", () => ({ env: {} }));

describe("descriptor", () => {
  it("declares the same storage as the runtime plugin", () => {
    expect(imageUpscale().storage).toEqual(PLUGIN_STORAGE);
  });

  it("points at this package's entry points", () => {
    expect(imageUpscale()).toMatchObject({
      entrypoint: "emdash-plugin-image-upscale/plugin",
      adminEntry: "emdash-plugin-image-upscale/admin",
    });
  });
});

describe("plugin", () => {
  it("passes EmDash's checks for MCP tools and admin pages", () => {
    const plugin = createPlugin();
    expect(Object.keys(plugin.mcp?.tools ?? {})).toEqual(["find_images", "upscale_image", "start_batch", "batch_jobs"]);
    expect(plugin.admin?.pages).toEqual(imageUpscale().adminPages);
  });
});
