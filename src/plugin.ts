import { definePlugin } from "emdash";
import { CLEANUP_TASK_PREFIX, queueAutoUpscale } from "./auto-upscale";
import { BATCH_STORAGE } from "./batch";
import { COPIES_STORAGE } from "./copies";
import { ADMIN_PAGES } from "./index";
import { TRANSPARENT_STORAGE } from "./transparency";
import { mcpTools, routes } from "./routes";
import { deleteIfUnused } from "./upscale";

export const PLUGIN_STORAGE = { ...BATCH_STORAGE, ...COPIES_STORAGE, ...TRANSPARENT_STORAGE };

/** Called by EmDash's generated plugin module; the descriptor in index.ts points here. */
export function createPlugin() {
  return definePlugin({
    id: "image-upscale",
    version: "0.2.1",
    capabilities: ["media:read", "media:bytes:read", "media:write"],
    storage: PLUGIN_STORAGE,
    hooks: {
      // Since EmDash 1.3 the admin upload runs this hook inside after(); the queue consumer does the upscale.
      "media:afterUpload": {
        errorPolicy: "continue",
        handler: async ({ media }, ctx) => queueAutoUpscale(media.id, ctx),
      },
      // Only unexpected errors (database, settings) throw, which makes EmDash retry with backoff (up to 5 times).
      cron: {
        timeout: 120_000,
        handler: async (event, ctx) => {
          const mediaId = event.data?.mediaId;
          if (typeof mediaId !== "string") return;
          if (event.name.startsWith(CLEANUP_TASK_PREFIX) && (await ctx.media?.get(mediaId))) await deleteIfUnused(ctx, mediaId);
        },
      },
    },
    routes,
    mcp: { tools: mcpTools },
    admin: {
      // Only checked for presence (switches the page to React); the descriptor's `adminEntry` does the import.
      entry: "emdash-plugin-image-upscale/admin",
      pages: ADMIN_PAGES,
    },
  });
}

export default createPlugin;
