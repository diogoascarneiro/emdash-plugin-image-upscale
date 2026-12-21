import type { PluginContext, RouteContext, StorageCollection } from "emdash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { batchRoutes, libraryFilterOptions, requireQueueConsumer, type QueueMessage } from "./batch";
import { CLEANUP_FILTERS, LIBRARY_FILTERS, SKIP_REASON_LABELS, UpscaleError } from "./plan";
import { isUsageIndexComplete, listLibraryImages, TransparentImageError, UpscaledCopyExistsError, upscaleMedia } from "./upscale";

const fakeEnv: Record<string, unknown> = {};
vi.mock("cloudflare:workers", () => ({ env: fakeEnv }));
vi.mock("./upscale", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./upscale")>()),
  isUsageIndexComplete: vi.fn(),
  listLibraryImages: vi.fn(),
  upscaleMedia: vi.fn(),
}));

type Row = Record<string, unknown>;

/** In-memory storage that implements only what batch.ts calls. */
function fakeCollection(): StorageCollection {
  const rows = new Map<string, { value: Row; revision: number }>();
  const matches = (value: Row, where: Row = {}) =>
    Object.entries(where).every(([key, condition]) => {
      const actual = value[key];
      if (typeof condition === "object" && condition !== null && "lt" in condition) return String(actual) < String(condition.lt);
      return actual === condition;
    });
  const select = (where?: Row) => [...rows].filter(([, row]) => matches(row.value, where));
  const collection = {
    get: async (id: string) => rows.get(id)?.value ?? null,
    put: async (id: string, value: Row) => void rows.set(id, { value, revision: (rows.get(id)?.revision ?? 0) + 1 }),
    delete: async (id: string) => rows.delete(id),
    exists: async (id: string) => rows.has(id),
    getVersioned: async (id: string) => {
      const row = rows.get(id);
      return row ? { value: row.value, revision: String(row.revision) } : null;
    },
    compareAndSet: async (id: string, expected: string | null, value: Row) => {
      const row = rows.get(id);
      if (String(row?.revision ?? null) !== String(expected)) return { applied: false };
      rows.set(id, { value, revision: (row?.revision ?? 0) + 1 });
      return { applied: true };
    },
    count: async (where?: Row) => select(where).length,
    deleteMany: async (ids: string[]) => ids.filter((id) => rows.delete(id)).length,
    query: async (options: { where?: Row; orderBy?: Record<string, "asc" | "desc">; limit?: number; cursor?: string } = {}) => {
      let found = select(options.where).map(([id, row]) => ({ id, data: row.value }));
      const [orderKey, direction] = Object.entries(options.orderBy ?? {})[0] ?? [];
      if (orderKey) {
        const sign = direction === "desc" ? -1 : 1;
        found = found.sort((a, b) => sign * String(a.data[orderKey]).localeCompare(String(b.data[orderKey])));
      }
      const start = Number(options.cursor ?? 0);
      const limit = options.limit ?? 50;
      const items = found.slice(start, start + limit);
      const hasMore = start + limit < found.length;
      return { items, hasMore, ...(hasMore ? { cursor: String(start + limit) } : {}) };
    },
  };
  return collection as unknown as StorageCollection;
}

const png = (id: string, overrides: Row = {}) => ({
  id,
  filename: `${id}.png`,
  mimeType: "image/png",
  width: 800,
  height: 500,
  size: 1024,
  ...overrides,
});

function setup(media: Record<string, Row | null>) {
  const jobs = fakeCollection();
  const results = fakeCollection();
  const ctx = {
    storage: { batch_jobs: jobs, batch_results: results },
    settings: { get: vi.fn(async () => null) },
    media: { get: vi.fn(async (id: string) => media[id] ?? null) },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  const adminUser = { email: "editor@example.com" };
  // The queue consumer calls routes without a user; an admin over HTTP has one.
  const callAs = (user: unknown, path: string, input?: unknown) =>
    batchRoutes[path]!.handler({ ...ctx, user, input } as unknown as RouteContext) as Promise<Record<string, any>>;
  const call = (path: string, input?: unknown) => callAs(adminUser, path, input);
  const consume = (path: string, input?: unknown) => callAs(undefined, path, input);
  return { jobs, results, call, consume, callAs, adminUser, log: ctx.log, ctx: ctx as unknown as PluginContext };
}

const preview = (id: string) => ({
  id,
  filename: `${id}.png`,
  fileUrl: `/_emdash/api/media/file/${id}.png`,
  mimeType: "image/png",
  width: 1,
  height: 1,
});
const upscaled = {
  mode: "new" as const,
  mediaId: "new-1",
  originalMediaId: "m1",
  width: 1,
  height: 1,
  fileUrl: "",
  originalDeleted: false,
  original: preview("m1"),
  upscaled: preview("new-1"),
  usage: { entries: [{ collection: "posts", id: "p1", title: "Post" }], otherReferences: [] },
};

let sendBatch: ReturnType<typeof vi.fn<(messages: Array<{ body: QueueMessage }>) => Promise<void>>>;

beforeEach(() => {
  vi.resetAllMocks();
  sendBatch = vi.fn(async () => undefined);
  for (const key of Object.keys(fakeEnv)) delete fakeEnv[key];
  fakeEnv.IMAGE_UPSCALE_QUEUE = { sendBatch };
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

describe("libraryFilterOptions", () => {
  it.each([
    ["candidates", { candidatesFor: { targetMegapixels: 2, upscaler: "cloudflare-images" }, usage: undefined, withCopyOnly: false }],
    ["all", { candidatesFor: undefined, usage: undefined, withCopyOnly: false }],
    ["unused", { candidatesFor: undefined, usage: "unused", withCopyOnly: false }],
    ["used-with-copy", { candidatesFor: undefined, usage: "used", withCopyOnly: true }],
    ["unused-with-copy", { candidatesFor: undefined, usage: "unused", withCopyOnly: true }],
  ] as const)("maps %s", (filter, expected) => {
    expect(libraryFilterOptions(filter, { targetMegapixels: 2, upscaler: "cloudflare-images" })).toEqual(expected);
  });

  it("covers every library filter", () => {
    for (const filter of LIBRARY_FILTERS)
      expect(libraryFilterOptions(filter, { targetMegapixels: 2, upscaler: "cloudflare-images" })).toHaveProperty("usage");
  });

  it("only ever lists unused images in the cleanup views, since their selection deletes images", () => {
    expect(CLEANUP_FILTERS.size).toBeGreaterThan(0);
    for (const filter of CLEANUP_FILTERS)
      expect(libraryFilterOptions(filter, { targetMegapixels: 2, upscaler: "cloudflare-images" }).usage).toBe("unused");
  });
});

describe("library/matching", () => {
  it("returns nothing for an unused view while the usage index is incomplete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(false);
    const { call } = setup({});
    for (const filter of ["unused", "unused-with-copy", "used-with-copy"]) {
      expect(await call("library/matching", { filter })).toEqual({ items: [], total: 0, truncated: false });
    }
    expect(listLibraryImages).not.toHaveBeenCalled();
  });

  it("lists unused images once the usage index is complete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [{ id: "m1", filename: "m1.png" }], total: 1 } as never);
    const { call } = setup({});
    expect(await call("library/matching", { filter: "unused" })).toEqual({
      items: [{ id: "m1", filename: "m1.png" }],
      total: 1,
      truncated: false,
    });
  });
});

describe("batch/start", () => {
  it("ignores the content type for unused images, in both the selection and the job's label", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [{ id: "m1", filename: "m1.png" }], total: 1 } as never);
    const { call } = setup({});
    const job = await call("batch/start", { selection: { matching: { filter: "unused", collection: "posts" } }, deleteOriginals: false });
    expect(vi.mocked(listLibraryImages).mock.lastCall?.[0]).toMatchObject({ collection: undefined, usage: "unused" });
    expect(job.label).toBe("All 1 unused images");
    const used = await call("batch/start", {
      selection: { matching: { filter: "used-with-copy", collection: "posts" } },
      deleteOriginals: false,
    });
    expect(vi.mocked(listLibraryImages).mock.lastCall?.[0]).toMatchObject({ collection: "posts" });
    expect(used.label).toBe("All 1 used images with an upscaled copy in posts");
  });

  it("dedupes ids, stores a running job and queues one message per image in chunks of 100", async () => {
    const { call, jobs } = setup({});
    const ids = Array.from({ length: 250 }, (_, index) => `m${index}`);

    const job = await call("batch/start", { selection: { mediaIds: [...ids, "m0", "m1"] }, deleteOriginals: true });

    expect(job).toMatchObject({ status: "running", total: 250, deleteOriginals: true, createdBy: "editor@example.com", retryOf: null });
    expect(await jobs.get(job.id)).toMatchObject({ status: "running", total: 250 });
    expect(sendBatch.mock.calls.map(([messages]) => messages.length)).toEqual([100, 100, 50]);
    const bodies = sendBatch.mock.calls.flatMap(([messages]) => messages.map(({ body }) => body));
    expect(bodies[0]).toEqual({ kind: "batch", jobId: job.id, mediaId: "m0" });
    expect(new Set(bodies.map((body) => (body as { mediaId: string }).mediaId)).size).toBe(250);
  });

  it("names the first two picked images in the label", async () => {
    const { call } = setup({ m1: png("m1"), m2: png("m2"), m3: png("m3") });
    expect((await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false })).label).toBe("m1.png");
    expect((await call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false })).label).toBe("m1.png, m2.png");
    const three = await call("batch/start", { selection: { mediaIds: ["m1", "m2", "m3"] }, deleteOriginals: false });
    expect(three.label).toBe("m1.png, m2.png and 1 more");
  });

  it("falls back to the count when a name can't be looked up", async () => {
    const { call, ctx, log } = setup({ m1: png("m1") });
    expect((await call("batch/start", { selection: { mediaIds: ["m1", "gone", "m3"] }, deleteOriginals: false })).label).toBe(
      "3 selected images",
    );
    vi.mocked(ctx.media!.get).mockRejectedValueOnce(new Error("db down"));
    expect((await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false })).label).toBe("1 selected image");
    expect(log.warn).toHaveBeenCalledWith("image_upscale_batch_label_lookup_failed", expect.anything());
  });

  it("falls back to the count when only one of the two lookups fails", async () => {
    const missingSecond = setup({ m1: png("m1") });
    expect((await missingSecond.call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false })).label).toBe(
      "2 selected images",
    );
    const rejectsSecond = setup({ m1: png("m1"), m2: png("m2") });
    vi.mocked(rejectsSecond.ctx.media!.get)
      .mockResolvedValueOnce(png("m1") as never)
      .mockRejectedValueOnce(new Error("db down"));
    const started = await rejectsSecond.call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false });
    expect(started.label).toBe("2 selected images");
    expect(rejectsSecond.log.warn).toHaveBeenCalledWith("image_upscale_batch_label_lookup_failed", expect.anything());
  });

  it("falls back to the count when a name is empty, and counts a repeated id once", async () => {
    const { call } = setup({ m1: png("m1", { filename: "" }), m2: png("m2") });
    expect((await call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false })).label).toBe("2 selected images");
    expect((await call("batch/start", { selection: { mediaIds: ["m2", "m2"] }, deleteOriginals: false })).label).toBe("m2.png");
  });

  it("throws and leaves no job when the queue binding is missing", async () => {
    delete fakeEnv.IMAGE_UPSCALE_QUEUE;
    const { call, jobs } = setup({});

    await expect(call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false })).rejects.toThrow(/IMAGE_UPSCALE_QUEUE/);

    expect((await jobs.query()).items).toEqual([]);
  });
});

describe("batch/item", () => {
  async function startJob(call: ReturnType<typeof setup>["call"], mediaIds = ["m1"]) {
    const job = await call("batch/start", { selection: { mediaIds }, deleteOriginals: false });
    return job.id as string;
  }

  it("records a copied row, and does nothing on a second delivery", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const jobId = await startJob(call);

    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: true, outcome: "copied" });
    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: false });

    expect(upscaleMedia).toHaveBeenCalledOnce();
    expect(vi.mocked(upscaleMedia).mock.calls[0]?.[2]).toMatchObject({ skipIfCopyExists: true, deleteOriginal: false });
    expect((await results.query({ where: { jobId } })).items.map(({ data }) => data)).toMatchObject([
      { mediaId: "m1", outcome: "copied", resultMediaId: "new-1", message: null },
    ]);
  });

  it("skips transparent images unless the job was started with allowTransparent, which retries keep", async () => {
    const { call, consume, jobs } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    await consume("batch/item", { jobId: await startJob(call), mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: false });

    const job = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false, allowTransparent: true });
    expect(job).toMatchObject({ allowTransparent: true });
    await consume("batch/item", { jobId: job.id, mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: true });

    // A job stored before the option existed reads as skipping them.
    const { allowTransparent: _omitted, ...older } = (await jobs.get(job.id)) as Record<string, unknown>;
    await jobs.put("old-job", older);
    await consume("batch/item", { jobId: "old-job", mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: false });
  });

  it("batch/upscale-one passes allowTransparent on, and defaults it to false", async () => {
    const { call } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    await call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: false });
    await call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false, allowTransparent: true });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: true });
  });

  it("records replaced rows, with the deleted-original note", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue({ ...upscaled, mode: "replace", originalDeleted: true });
    const jobId = await startJob(call);

    await consume("batch/item", { jobId, mediaId: "m1" });

    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "replaced",
      message: "The original was deleted.",
    });
  });

  it("skips images the plan rejects, with the reason label, without upscaling", async () => {
    const { call, consume, results } = setup({ m1: png("m1", { mimeType: "image/gif" }) });
    const jobId = await startJob(call);

    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: true, outcome: "skipped" });

    expect(upscaleMedia).not.toHaveBeenCalled();
    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "skipped",
      message: SKIP_REASON_LABELS["unsupported-type"],
    });
  });

  it("skips transparent images instead of failing them", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockRejectedValue(new TransparentImageError("The image has transparent areas."));
    const jobId = await startJob(call);
    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: true, outcome: "skipped" });
    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "skipped",
      message: "The image has transparent areas.",
    });
  });

  it("skips images that already have an upscaled copy (UpscaledCopyExistsError)", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockRejectedValue(new UpscaledCopyExistsError("An upscaled copy already exists (m1.webp)."));
    const jobId = await startJob(call);

    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: true, outcome: "skipped" });
    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "skipped",
      message: "An upscaled copy already exists (m1.webp).",
    });
  });

  it("skips a missing media item", async () => {
    const { call, consume } = setup({});
    const jobId = await startJob(call, ["gone"]);
    expect(await consume("batch/item", { jobId, mediaId: "gone" })).toEqual({ ran: true, outcome: "skipped" });
  });

  it("records a failed upscale instead of throwing, with the message written for people", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockRejectedValue(new UpscaleError("Cloudflare Images returned HTTP 403"));
    const jobId = await startJob(call);

    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: true, outcome: "failed" });

    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "failed",
      message: "Cloudflare Images returned HTTP 403",
    });
  });

  it("records a generic message for an unexpected error, and logs the details", async () => {
    const { call, consume, results, log } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockRejectedValue(new Error("connection reset by peer"));
    const jobId = await startJob(call);

    await consume("batch/item", { jobId, mediaId: "m1" });

    expect((await results.query({ where: { jobId } })).items[0]?.data).toMatchObject({
      outcome: "failed",
      message: "Something went wrong. The details are in the Worker logs.",
    });
    expect(log.error).toHaveBeenCalledWith(
      "image_upscale_batch_item_failed",
      expect.objectContaining({ error: "connection reset by peer" }),
    );
  });

  describe("saving the result", () => {
    afterEach(() => vi.useRealTimers());

    it("retries with a growing delay and logs each failed attempt", async () => {
      const { call, consume, results, log } = setup({ m1: png("m1") });
      vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
      const jobId = await startJob(call);
      const put = results.put.bind(results);
      const failingPut = vi.spyOn(results, "put").mockRejectedValueOnce(new Error("db busy")).mockRejectedValueOnce(new Error("db busy"));
      failingPut.mockImplementation(put);
      vi.useFakeTimers();

      const consumed = consume("batch/item", { jobId, mediaId: "m1" });
      await vi.advanceTimersByTimeAsync(99);
      expect(failingPut).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);

      expect(await consumed).toEqual({ ran: true, outcome: "copied" });
      expect(failingPut).toHaveBeenCalledTimes(3);
      expect(log.warn).toHaveBeenCalledWith(
        "image_upscale_result_save_retry",
        expect.objectContaining({ jobId, mediaId: "m1", attempt: 1 }),
      );
      expect(log.warn).toHaveBeenCalledWith("image_upscale_result_save_retry", expect.objectContaining({ attempt: 2 }));
    });

    it("throws after the last attempt, so the queue retries the message", async () => {
      const { call, consume, results } = setup({ m1: png("m1") });
      vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
      const jobId = await startJob(call);
      vi.spyOn(results, "put").mockRejectedValue(new Error("db down"));
      vi.useFakeTimers();

      const consumed = consume("batch/item", { jobId, mediaId: "m1" });
      const assertion = expect(consumed).rejects.toThrow("db down");
      await vi.advanceTimersByTimeAsync(1000);
      await assertion;
      expect(results.put).toHaveBeenCalledTimes(3);
    });
  });

  it("does nothing for cancelled or unknown jobs", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    const jobId = await startJob(call);
    await call("batch/cancel", { jobId });

    expect(await consume("batch/item", { jobId, mediaId: "m1" })).toEqual({ ran: false });
    expect(await consume("batch/item", { jobId: "unknown", mediaId: "m1" })).toEqual({ ran: false });
    expect(upscaleMedia).not.toHaveBeenCalled();
    expect(await results.count()).toBe(0);
  });
});

describe("consumer-only routes", () => {
  it("batch/item and batch/record-failure reject a signed-in user", async () => {
    const { callAs, adminUser } = setup({});
    await expect(callAs(adminUser, "batch/item", { jobId: "j", mediaId: "m1" })).rejects.toThrow(/queue consumer/);
    await expect(callAs(adminUser, "batch/record-failure", { jobId: "j", mediaId: "m1", message: "x" })).rejects.toThrow(/queue consumer/);
  });

  it("requireQueueConsumer throws forbidden for a user and passes without one", () => {
    expect(() => requireQueueConsumer({ user: { email: "a@b.c" } })).toThrow(expect.objectContaining({ code: "FORBIDDEN", status: 403 }));
    expect(() => requireQueueConsumer({})).not.toThrow();
  });
});

describe("batch/record-failure", () => {
  const record = (jobId: string, mediaId = "m1") => ({ jobId, mediaId, message: "gave up" });

  it("writes a failed row with the media filename, falling back to the id", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1", "gone"] }, deleteOriginals: false });

    expect(await consume("batch/record-failure", record(id))).toEqual({ recorded: true });
    expect(await consume("batch/record-failure", record(id, "gone"))).toEqual({ recorded: true });

    const rows = (await results.query({ where: { jobId: id } })).items.map(({ data }) => data);
    expect(rows).toMatchObject([
      { mediaId: "m1", filename: "m1.png", outcome: "failed", message: "gave up", resultMediaId: null },
      { mediaId: "gone", filename: "gone", outcome: "failed" },
    ]);
  });

  it("does nothing when the job is missing", async () => {
    const { consume, results } = setup({ m1: png("m1") });
    expect(await consume("batch/record-failure", record("unknown"))).toEqual({ recorded: false });
    expect(await results.count()).toBe(0);
  });

  it("keeps an existing row", async () => {
    const { call, consume, results } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });
    await consume("batch/item", { jobId: id, mediaId: "m1" });

    expect(await consume("batch/record-failure", record(id))).toEqual({ recorded: false });

    expect((await results.query({ where: { jobId: id } })).items[0]?.data).toMatchObject({ outcome: "copied" });
  });
});

describe("batch/jobs", () => {
  it("marks a running job finished once results reach the total, and stores the counts", async () => {
    const { call, consume, jobs } = setup({ m1: png("m1"), m2: png("m2", { mimeType: "image/gif" }) });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false });

    await consume("batch/item", { jobId: id, mediaId: "m1" });
    const midway = await call("batch/jobs");
    expect(midway.jobs[0]).toMatchObject({ status: "running", counts: { copied: 1, skipped: 0 } });

    await consume("batch/item", { jobId: id, mediaId: "m2" });
    const done = await call("batch/jobs");

    expect(done.jobs[0]).toMatchObject({ id, status: "finished", counts: { replaced: 0, copied: 1, skipped: 1, failed: 0 } });
    expect(await jobs.get(id)).toMatchObject({ status: "finished", counts: { copied: 1, skipped: 1 } });
  });

  it("stores the counts of a cancelled job once it is more than a day old", async () => {
    const { call, consume, jobs } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1", "m2"] }, deleteOriginals: false });
    await consume("batch/item", { jobId: id, mediaId: "m1" });
    await call("batch/cancel", { jobId: id });

    expect(((await call("batch/jobs")).jobs[0] as { counts: unknown }).counts).toMatchObject({ copied: 1 });
    expect(await jobs.get(id)).toMatchObject({ status: "cancelled", counts: null });

    const stored = (await jobs.get(id)) as Record<string, unknown>;
    await jobs.put(id, { ...stored, createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString() });
    const view = (await call("batch/jobs")).jobs[0];

    expect(view).toMatchObject({ status: "cancelled", counts: { copied: 1, failed: 0 } });
    expect(await jobs.get(id)).toMatchObject({ status: "cancelled", counts: { copied: 1 } });
  });

  it("reports whether the queue binding exists", async () => {
    const { call } = setup({});
    expect((await call("batch/jobs")).queueEnabled).toBe(true);
    delete fakeEnv.IMAGE_UPSCALE_QUEUE;
    expect((await call("batch/jobs")).queueEnabled).toBe(false);
  });
});

describe("batch/cancel", () => {
  it("cancels a running job but refuses an already cancelled one", async () => {
    const { call, jobs } = setup({});
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });

    expect(await call("batch/cancel", { jobId: id })).toEqual({ cancelled: true });
    expect(await jobs.get(id)).toMatchObject({ status: "cancelled" });
    await expect(call("batch/cancel", { jobId: id })).rejects.toThrow(/running/);
    await expect(call("batch/cancel", { jobId: "unknown" })).rejects.toThrow(/not found/);
  });
});

describe("batch/clear", () => {
  it("removes a finished job and its results but refuses a running one", async () => {
    const { call, consume, jobs } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });
    await expect(call("batch/clear", { jobId: id })).rejects.toThrow(/Cancel the job/);

    await consume("batch/item", { jobId: id, mediaId: "m1" });
    await call("batch/jobs");
    expect(await call("batch/clear", { jobId: id })).toEqual({ cleared: true });
    expect(await jobs.get(id)).toBeNull();
    expect(await call("batch/results", { jobId: id })).toMatchObject({ items: [] });
    await expect(call("batch/clear", { jobId: id })).rejects.toThrow(/not found/);
  });
});

describe("settings fixed when a batch is confirmed", () => {
  /** Changes what Settings return, as saving the Settings page does. */
  function saveSettings(ctx: PluginContext, values: Row) {
    vi.mocked(ctx.settings.get).mockImplementation(async (key: string) => (values[key] ?? null) as never);
  }
  const recraft = { upscaler: "recraft-crisp", outputFormat: "png", enhanceDetails: false, aiGateway: "gw" };

  it("upscales a queued job's images, and its retry's, with the upscaler and target it started with", async () => {
    const { call, consume, ctx, jobs } = setup({ m1: png("m1"), m2: png("m2") });
    vi.mocked(upscaleMedia).mockRejectedValueOnce(new Error("boom")).mockResolvedValue(upscaled);
    saveSettings(ctx, { ...recraft, targetMegapixels: 3 });
    const job = await call("batch/start", {
      selection: { mediaIds: ["m1"] },
      deleteOriginals: false,
      expectedSettings: { upscaler: "recraft-crisp", targetMegapixels: 3 },
    });
    expect(job).toMatchObject({ targetMegapixels: 3, upscale: recraft });

    saveSettings(ctx, { upscaler: "topaz-standard-2", targetMegapixels: 1 });
    await consume("batch/item", { jobId: job.id, mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ ...recraft, targetMegapixels: 3 });

    await call("batch/jobs");
    const retry = await call("batch/retry", { jobId: job.id });
    expect(retry).toMatchObject({ targetMegapixels: 3, upscale: recraft });
    await consume("batch/item", { jobId: retry.id, mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ ...recraft, targetMegapixels: 3 });

    // A job stored before the snapshot existed follows the current settings, as it did then.
    const { upscale: _omitted, ...older } = (await jobs.get(job.id)) as Row;
    await jobs.put("old-job", { ...older, status: "running" });
    await consume("batch/item", { jobId: "old-job", mediaId: "m2" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ upscaler: "topaz-standard-2", targetMegapixels: 3 });
  });

  it("refuses to start, queueing nothing, when the upscaler or target changed since the admin showed the cost", async () => {
    const { call, ctx, jobs } = setup({});
    saveSettings(ctx, { upscaler: "topaz-high-fidelity-3", targetMegapixels: 2 });
    for (const expectedSettings of [
      { upscaler: "recraft-crisp", targetMegapixels: 2 },
      { upscaler: "topaz-high-fidelity-3", targetMegapixels: 4 },
    ]) {
      await expect(
        call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false, expectedSettings }),
      ).rejects.toMatchObject({
        code: "SETTINGS_CHANGED",
        status: 409,
      });
    }
    expect(sendBatch).not.toHaveBeenCalled();
    expect(await jobs.count()).toBe(0);
  });

  it("upscales a browser run's images, and lists its matching images, with what the run was confirmed with", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 } as never);
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    const { call, ctx } = setup({ m1: png("m1") });
    saveSettings(ctx, { upscaler: "topaz-standard-2", targetMegapixels: 1 });

    await call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false, targetMegapixels: 3, upscale: recraft });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ ...recraft, targetMegapixels: 3 });
    await call("library/matching", { filter: "candidates", targetMegapixels: 3, upscale: recraft });
    expect(vi.mocked(listLibraryImages).mock.lastCall?.[0]).toMatchObject({
      candidatesFor: { upscaler: "recraft-crisp", targetMegapixels: 3 },
    });

    // Runs opened before the snapshot existed send neither.
    await call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ upscaler: "topaz-standard-2", targetMegapixels: 1 });
  });

  it("starts without expectedSettings, as an MCP client does, and fixes the current settings", async () => {
    const { call, consume, ctx } = setup({ m1: png("m1") });
    vi.mocked(upscaleMedia).mockResolvedValue(upscaled);
    saveSettings(ctx, { ...recraft, targetMegapixels: 3 });
    const job = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });
    expect(job).toMatchObject({ targetMegapixels: 3, upscale: recraft });
    saveSettings(ctx, { upscaler: "topaz-standard-2", targetMegapixels: 1 });
    await consume("batch/item", { jobId: job.id, mediaId: "m1" });
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]?.settings).toMatchObject({ ...recraft, targetMegapixels: 3 });
  });

  it("lists a 'matching' batch with the settings it fixes, not stale ones", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [{ id: "m1" }], total: 1 } as never);
    const { call, ctx } = setup({});
    saveSettings(ctx, { ...recraft, targetMegapixels: 3 });
    const job = await call("batch/start", { selection: { matching: { filter: "candidates" } }, deleteOriginals: false });
    expect(vi.mocked(listLibraryImages).mock.lastCall?.[0]).toMatchObject({
      candidatesFor: { upscaler: "recraft-crisp", targetMegapixels: 3 },
    });
    expect(job).toMatchObject({ total: 1, targetMegapixels: 3, upscale: recraft });
  });

  it.each([
    ["an unknown upscaler", { ...recraft, upscaler: "nope" }],
    ["an unknown output format", { ...recraft, outputFormat: "gif" }],
    ["a missing field", { upscaler: "recraft-crisp", outputFormat: "png", enhanceDetails: false }],
    ["a gateway id that isn't one", { ...recraft, aiGateway: "not a gateway!" }],
    ["a flag that isn't a boolean", { ...recraft, enhanceDetails: "yes" }],
  ])("rejects %s in a browser run's upscale, and upscales nothing", async (_name, upscale) => {
    const { call } = setup({ m1: png("m1") });
    await expect(call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false, upscale })).rejects.toThrow();
    await expect(call("library/matching", { filter: "candidates", upscale })).rejects.toThrow();
    expect(upscaleMedia).not.toHaveBeenCalled();
    expect(listLibraryImages).not.toHaveBeenCalled();
  });

  it.each([0, 1.5, 100000, "3"])("rejects a browser run's target of %j", async (targetMegapixels) => {
    const { call } = setup({ m1: png("m1") });
    await expect(call("batch/upscale-one", { mediaId: "m1", deleteOriginal: false, targetMegapixels })).rejects.toThrow();
    expect(upscaleMedia).not.toHaveBeenCalled();
  });
});

describe("batch/retry", () => {
  it("queues only the failed media ids, with retryOf and the original job's options", async () => {
    const { call, consume } = setup({ m1: png("m1"), m2: png("m2"), m3: png("m3") });
    vi.mocked(upscaleMedia).mockImplementation(async (_ctx, mediaId) => {
      if (mediaId === "m2") throw new Error("boom");
      return upscaled;
    });
    const first = await call("batch/start", { selection: { mediaIds: ["m1", "m2", "m3"] }, deleteOriginals: true });
    for (const mediaId of ["m1", "m2", "m3"]) await consume("batch/item", { jobId: first.id, mediaId });
    await call("batch/jobs");
    sendBatch.mockClear();

    const retry = await call("batch/retry", { jobId: first.id });

    expect(retry).toMatchObject({ total: 1, retryOf: first.id, deleteOriginals: true, status: "running" });
    expect(sendBatch.mock.calls.flatMap(([messages]) => messages.map(({ body }) => body))).toEqual([
      { kind: "batch", jobId: retry.id, mediaId: "m2" },
    ]);
  });

  it("refuses while the job is running", async () => {
    const { call } = setup({});
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });
    await expect(call("batch/retry", { jobId: id })).rejects.toThrow(/Wait for the job/);
  });

  it("refuses when nothing failed", async () => {
    const { call } = setup({});
    const { id } = await call("batch/start", { selection: { mediaIds: ["m1"] }, deleteOriginals: false });
    await call("batch/cancel", { jobId: id });
    await expect(call("batch/retry", { jobId: id })).rejects.toThrow(/no images/);
  });
});
