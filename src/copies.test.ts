import type { PluginContext, StorageCollection } from "emdash";
import { describe, expect, it, vi } from "vitest";
import { COPIES_COLLECTION, findCopies, forgetMedia, recordCopies, recordCopy } from "./copies";

type Row = Record<string, unknown>;

/** In-memory storage that implements only what copies.ts calls. */
function fakeCopies() {
  const rows = new Map<string, Row>();
  const writes: number[] = [];
  const collection = {
    put: async (id: string, value: Row) => void rows.set(id, value),
    putMany: async (items: Array<{ id: string; data: Row }>) => {
      writes.push(items.length);
      for (const { id, data } of items) rows.set(id, data);
    },
    deleteMany: async (ids: string[]) => ids.filter((id) => rows.delete(id)).length,
    query: async ({ where = {}, limit = 50 }: { where?: Row; limit?: number } = {}) => ({
      items: [...rows]
        .filter(([, value]) => Object.entries(where).every(([key, wanted]) => value[key] === wanted))
        .slice(0, limit)
        .map(([id, data]) => ({ id, data })),
      hasMore: false,
    }),
  };
  const ctx = { storage: { [COPIES_COLLECTION]: collection as unknown as StorageCollection } } as unknown as PluginContext;
  return { rows, writes, ctx };
}

describe("copies", () => {
  it("records a copy keyed by its id and finds it by original", async () => {
    const { ctx, rows } = fakeCopies();
    await recordCopy(ctx, "orig", "copy-1");
    await recordCopy(ctx, "orig", "copy-2");
    await recordCopy(ctx, "other", "copy-3");
    expect(rows.has("copy-1")).toBe(true);
    const found = await findCopies(ctx, "orig");
    expect(found.map(({ copyId }) => copyId).sort()).toEqual(["copy-1", "copy-2"]);
    expect(found[0]).toMatchObject({ originalId: "orig", createdAt: expect.any(String) });
  });

  it("re-recording a copy overwrites its row instead of duplicating it", async () => {
    const { ctx, rows } = fakeCopies();
    await recordCopy(ctx, "orig", "copy-1");
    await recordCopy(ctx, "orig", "copy-1");
    expect(rows.size).toBe(1);
  });

  it("ignores stored rows that don't match the schema", async () => {
    const { ctx, rows } = fakeCopies();
    rows.set("bad", { originalId: "orig", copyId: 5 });
    await recordCopy(ctx, "orig", "good");
    expect((await findCopies(ctx, "orig")).map(({ copyId }) => copyId)).toEqual(["good"]);
  });

  it("forgets whether a deleted image was transparent", async () => {
    const { ctx } = fakeCopies();
    const marks = { delete: vi.fn(async () => true) };
    await forgetMedia({ ...ctx, storage: { ...ctx.storage, transparent_images: marks } } as unknown as typeof ctx, "orig");
    expect(marks.delete).toHaveBeenCalledWith("orig");
  });

  it("forgets a deleted copy's own row", async () => {
    const { ctx, rows } = fakeCopies();
    await recordCopy(ctx, "orig", "copy-1");
    await forgetMedia(ctx, "copy-1");
    expect(rows.size).toBe(0);
  });

  it("forgets every pair of a deleted original but keeps unrelated ones", async () => {
    const { ctx, rows } = fakeCopies();
    await recordCopy(ctx, "orig", "copy-1");
    await recordCopy(ctx, "orig", "copy-2");
    await recordCopy(ctx, "other", "copy-3");
    await forgetMedia(ctx, "orig");
    expect([...rows.keys()]).toEqual(["copy-3"]);
  });

  it("records found pairs in writes of at most 100, keyed by the copy", async () => {
    const { ctx, rows, writes } = fakeCopies();
    const pairs = Array.from({ length: 150 }, (_, index) => ({ originalId: `orig-${index}`, copyId: `copy-${index}` }));
    await recordCopies(ctx, pairs);
    expect(writes).toEqual([100, 50]);
    expect(rows.get("copy-7")).toMatchObject({ originalId: "orig-7", copyId: "copy-7" });
    await recordCopies(ctx, pairs.slice(0, 1));
    expect(rows.size).toBe(150);
  });

  it("throws when the storage collection isn't declared", async () => {
    const ctx = { storage: {} } as unknown as PluginContext;
    await expect(recordCopy(ctx, "a", "b")).rejects.toThrow("not declared");
  });
});
