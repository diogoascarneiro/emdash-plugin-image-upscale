import type { PluginDescriptor } from "emdash";

/**
 * The sidebar entries; admin.tsx exports a page for each path. Not "/": EmDash would show that entry as
 * active on every page under it, so "/" only redirects to the library.
 */
export const ADMIN_PAGES = [
  { path: "/library", label: "Media library", icon: "image", group: "Image upscale" },
  { path: "/cleanup", label: "Cleanup", icon: "broom", group: "Image upscale" },
  { path: "/jobs", label: "Batch jobs", icon: "stack", group: "Image upscale" },
  { path: "/settings", label: "Settings", icon: "gear-six", group: "Image upscale" },
];

/**
 * The plugin descriptor for `emdash({ plugins: [imageUpscale()] })` in astro.config.
 * Plain data with no runtime imports, so the config loads in Node.
 */
export function imageUpscale(): PluginDescriptor {
  return {
    id: "image-upscale",
    version: "0.2.2",
    format: "native",
    entrypoint: "emdash-plugin-image-upscale/plugin",
    adminEntry: "emdash-plugin-image-upscale/admin",
    adminPages: ADMIN_PAGES,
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
