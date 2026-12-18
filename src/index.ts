import type { PluginDescriptor } from "emdash";

/**
 * The plugin descriptor for `emdash({ plugins: [imageUpscale()] })` in astro.config.
 * Plain data with no runtime imports, so the config loads in Node.
 */
export function imageUpscale(): PluginDescriptor {
  return {
    id: "image-upscale",
    version: "0.1.0",
    format: "native",
    entrypoint: "emdash-plugin-image-upscale/plugin",
    adminEntry: "emdash-plugin-image-upscale/admin",
    adminPages: [{ path: "/", label: "Image upscale", icon: "image" }],
    // Must match the runtime storage in plugin.ts; plugin.test.ts checks it. The descriptor type predates
    // composite indexes, which definePlugin() accepts, hence the cast.
    storage: {
      batch_jobs: { indexes: ["createdAt"] },
      batch_results: { indexes: ["jobId", ["jobId", "outcome"]] },
      upscaled_copies: { indexes: ["originalId"] },
      transparent_images: { indexes: [] },
    } as unknown as PluginDescriptor["storage"],
  };
}

export default imageUpscale;
