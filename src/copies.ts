import type { PluginContext, PluginStorageConfig, StorageCollection } from "emdash";
import { z } from "astro/zod";
import { TRANSPARENT_COLLECTION } from "./transparency";

export const COPIES_COLLECTION = "upscaled_copies";

export const COPIES_STORAGE = {
  [COPIES_COLLECTION]: { indexes: ["originalId"] },
} satisfies PluginStorageConfig;

const copySchema = z.object({ originalId: z.string(), copyId: z.string(), createdAt: z.string() });
export type UpscaledCopy = z.infer<typeof copySchema>;

const PAGE_LIMIT = 100;

function copiesStorage(ctx: PluginContext): StorageCollection {
  const copies = ctx.storage[COPIES_COLLECTION];
  if (!copies) throw new Error("image-upscale copies storage is not declared");
  return copies;
}

/** Keyed by the copy: each upscaled copy comes from exactly one original. */
export async function recordCopy(ctx: PluginContext, originalId: string, copyId: string): Promise<void> {
  const row: UpscaledCopy = { originalId, copyId, createdAt: new Date().toISOString() };
  await copiesStorage(ctx).put(copyId, row);
}

export async function findCopies(ctx: PluginContext, originalId: string): Promise<UpscaledCopy[]> {
  const page = await copiesStorage(ctx).query({ where: { originalId }, limit: PAGE_LIMIT });
  return page.items.flatMap(({ data }) => copySchema.safeParse(data).data ?? []);
}

const LINKS_PER_WRITE = 100;

/** Records pairs found after the fact; keyed by the copy, so linking twice changes nothing. */
export async function recordCopies(ctx: PluginContext, pairs: Array<{ originalId: string; copyId: string }>): Promise<void> {
  const createdAt = new Date().toISOString();
  for (let start = 0; start < pairs.length; start += LINKS_PER_WRITE) {
    const items = pairs.slice(start, start + LINKS_PER_WRITE).map(({ originalId, copyId }) => {
      const data: UpscaledCopy = { originalId, copyId, createdAt };
      return { id: copyId, data };
    });
    await copiesStorage(ctx).putMany(items);
  }
}

/** Drops the pairs a deleted media item was part of, as original or as copy. */
export async function forgetMedia(ctx: PluginContext, mediaId: string): Promise<void> {
  const copies = copiesStorage(ctx);
  const asOriginal = await findCopies(ctx, mediaId);
  await copies.deleteMany([mediaId, ...asOriginal.map(({ copyId }) => copyId)]);
  await ctx.storage[TRANSPARENT_COLLECTION]?.delete(mediaId);
}
