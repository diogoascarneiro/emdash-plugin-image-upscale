import type { PluginContext, RouteContext } from "emdash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, UpscaleError } from "./plan";
import { mcpTools, routes } from "./routes";
import {
  checkImagesReachable,
  deleteMediaIfUnused,
  findEntryInfo,
  findUsageInputs,
  findMediaUsage,
  findUnlinkedCopies,
  hasAiBinding,
  isUsageIndexComplete,
  countLibraryImages,
  listLibraryImages,
  upscaleMedia,
  TransparentImageError,
  type LibraryImage,
} from "./upscale";
import { recordCopies } from "./copies";

vi.mock("./upscale", () => ({
  checkImagesReachable: vi.fn(),
  deleteMediaIfUnused: vi.fn(),
  errorFields: (error: Error) => ({ error: error.message }),
  findEntryInfo: vi.fn(),
  findUsageInputs: vi.fn(),
  findMediaUsage: vi.fn(),
  findUnlinkedCopies: vi.fn(),
  hasAiBinding: vi.fn(),
  AI_BINDING_MISSING: "Pruna needs the Workers AI binding",
  isUsageIndexComplete: vi.fn(),
  countLibraryImages: vi.fn(),
  listLibraryImages: vi.fn(),
  upscaleMedia: vi.fn(),
  TransparentImageError: class TransparentImageError extends Error {},
}));

vi.mock("./copies", () => ({ recordCopies: vi.fn() }));

function routeContext(input: unknown, stored: Record<string, unknown> = {}) {
  const settings = new Map(Object.entries(stored));
  return {
    input,
    settings: {
      get: vi.fn(async (key: string) => settings.get(key) ?? null),
      set: vi.fn(async (key: string, value: unknown) => void settings.set(key, value)),
    },
    log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    kv: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
  } as unknown as RouteContext;
}

describe("image upscale routes", () => {
  beforeEach(() => vi.resetAllMocks());

  it("rejects a signed-in user on the queue-consumer-only auto-upscale route", async () => {
    const request = { ...routeContext({ mediaId: "m1" }), user: { email: "editor@example.com" } } as unknown as RouteContext;
    await expect(routes["auto-upscale"].handler(request)).rejects.toThrow(/queue consumer/);
    expect(upscaleMedia).not.toHaveBeenCalled();
  });

  it("lists upscale candidates for the saved target by default", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    await routes.library.handler(routeContext({ page: 2, search: "  og " }, { targetMegapixels: "3" }));
    expect(listLibraryImages).toHaveBeenCalledWith({
      page: 2,
      perPage: 25,
      search: "og",
      candidatesFor: { targetMegapixels: 3, upscaler: "cloudflare-images" },
      usage: undefined,
      withCopyOnly: false,
      sort: "newest",
    });
  });

  it("lists every image when asked", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    await routes.library.handler(routeContext({ filter: "all", sort: "smallest" }));
    expect(listLibraryImages).toHaveBeenCalledWith({
      page: 1,
      perPage: 25,
      search: "",
      candidatesFor: undefined,
      usage: undefined,
      withCopyOnly: false,
      sort: "smallest",
    });
  });

  it("rejects library input outside the allowed values", async () => {
    for (const input of [{ search: "a".repeat(201) }, { filter: "belowTarget" }, { sort: "random" }, { page: 0 }]) {
      await expect(routes.library.handler(routeContext(input))).rejects.toThrow();
    }
    expect(listLibraryImages).not.toHaveBeenCalled();
  });

  it("upscales with the target chosen on the page, not the saved one", async () => {
    vi.mocked(upscaleMedia).mockResolvedValue({
      mode: "replace",
      mediaId: "A",
      originalMediaId: "B",
      width: 1,
      height: 1,
      fileUrl: "/_emdash/api/media/file/a.webp",
      originalDeleted: false,
      original: null,
      upscaled: { id: "A", filename: "a.webp", fileUrl: "/_emdash/api/media/file/a.webp", mimeType: "image/webp", width: 1, height: 1 },
      usage: { entries: [], otherReferences: [] },
    });
    await routes.upscale.handler(routeContext({ mediaId: "A", targetMegapixels: 4, deleteOriginal: false }));
    expect(upscaleMedia).toHaveBeenCalledWith(expect.anything() as PluginContext, "A", {
      deleteOriginal: false,
      settings: expect.objectContaining({ targetMegapixels: 4 }),
    });
  });

  it("returns upscale failures as readable route errors", async () => {
    vi.mocked(upscaleMedia).mockRejectedValue(new UpscaleError("Workers AI rejected the request"));
    const request = routeContext({ mediaId: "A", targetMegapixels: 2, deleteOriginal: false });
    await expect(routes.upscale.handler(request)).rejects.toMatchObject({
      code: "UPSCALE_FAILED",
      message: "Workers AI rejected the request",
    });
  });

  it("hides unexpected upscale errors behind a generic message and logs them", async () => {
    vi.mocked(upscaleMedia).mockRejectedValue(new Error("relation media does not exist"));
    const request = routeContext({ mediaId: "A", targetMegapixels: 2, deleteOriginal: false });
    await expect(routes.upscale.handler(request)).rejects.toMatchObject({
      code: "UPSCALE_FAILED",
      message: "Something went wrong. The details are in the Worker logs.",
    });
    expect(request.log.error).toHaveBeenCalledWith("image_upscale_failed", { mediaId: "A", error: "relation media does not exist" });
  });

  it("keeps the text of an UpscaleError subclass", async () => {
    class CopyError extends UpscaleError {}
    vi.mocked(upscaleMedia).mockRejectedValue(new CopyError("An upscaled copy already exists."));
    const request = routeContext({ mediaId: "A", targetMegapixels: 2, deleteOriginal: false });
    await expect(routes.upscale.handler(request)).rejects.toMatchObject({
      code: "UPSCALE_FAILED",
      message: "An upscaled copy already exists.",
    });
  });

  it("asks the admin to confirm a transparent image with its own error code, and passes the confirmation on", async () => {
    vi.mocked(upscaleMedia).mockRejectedValueOnce(new TransparentImageError("The image has transparent areas."));
    const request = routeContext({ mediaId: "A", targetMegapixels: 2, deleteOriginal: false });
    await expect(routes.upscale.handler(request)).rejects.toMatchObject({
      code: "TRANSPARENT_IMAGE",
      message: "The image has transparent areas.",
    });
    expect(request.log.error).not.toHaveBeenCalled();
    vi.mocked(upscaleMedia).mockResolvedValueOnce({} as never);
    await routes.upscale.handler(routeContext({ mediaId: "A", targetMegapixels: 2, deleteOriginal: false, allowTransparent: true }));
    expect(vi.mocked(upscaleMedia).mock.lastCall?.[2]).toMatchObject({ allowTransparent: true });
  });

  it("hides unexpected usage-check errors behind the generic message too", async () => {
    vi.mocked(findMediaUsage).mockRejectedValue(new Error("relation media does not exist"));
    await expect(routes.usage.handler(routeContext({ mediaId: "A" }))).rejects.toMatchObject({
      code: "USAGE_CHECK_FAILED",
      message: "Something went wrong. The details are in the Worker logs.",
    });
  });

  it("rejects targets above 4 MP", () => {
    expect(routes.upscale.input?.safeParse({ mediaId: "A", targetMegapixels: 5, deleteOriginal: false }).success).toBe(false);
  });

  it("saves every setting and returns the stored values", async () => {
    const values = {
      autoUpscale: true,
      upscaler: "pruna",
      targetMegapixels: 3,
      outputFormat: "png",
      autoDeleteOriginal: false,
      enhanceDetails: false,
      aiGateway: "blog-gateway",
      imagesAtATime: 2,
    };
    vi.mocked(hasAiBinding).mockResolvedValue(true);
    const request = routeContext(values);
    expect(await routes["settings/save"].handler(request)).toEqual(values);
  });

  it("saves the Topaz upscaler with JPEG output", async () => {
    vi.mocked(hasAiBinding).mockResolvedValue(true);
    const values = { ...DEFAULT_SETTINGS, upscaler: "topaz-standard-2", outputFormat: "jpeg" };
    expect(await routes["settings/save"].handler(routeContext(values))).toMatchObject({
      upscaler: "topaz-standard-2",
      outputFormat: "jpeg",
    });
    expect(routes["settings/save"].input?.safeParse({ ...values, upscaler: "topaz" }).success).toBe(false);
  });

  it("refuses every Workers AI upscaler when the site has no AI binding", async () => {
    vi.mocked(hasAiBinding).mockResolvedValue(false);
    for (const upscaler of ["pruna", "recraft-crisp", "topaz-standard-2", "topaz-high-fidelity-3"]) {
      const request = routeContext({ ...DEFAULT_SETTINGS, upscaler });
      await expect(routes["settings/save"].handler(request)).rejects.toThrow(/Workers AI binding/);
      expect(request.settings.set).not.toHaveBeenCalled();
    }
  });

  it("reports whether the AI binding is there", async () => {
    vi.mocked(hasAiBinding).mockResolvedValue(false);
    expect(await routes["ai-binding"].handler(routeContext({}))).toEqual({ available: false });
  });

  it("refuses an AI Gateway id the binding wouldn't accept", async () => {
    const values = { ...DEFAULT_SETTINGS, aiGateway: "not a gateway" };
    const request = routeContext(values);
    await expect(routes["settings/save"].handler(request)).rejects.toThrow();
    expect(request.settings.set).not.toHaveBeenCalled();
  });

  it("scans content for usage unless the admin page already has it from EmDash's index", async () => {
    vi.mocked(findMediaUsage).mockResolvedValue({ entries: [], otherReferences: [] });
    await routes.usage.handler(routeContext({ mediaId: "A" }));
    expect(findMediaUsage).toHaveBeenLastCalledWith("A", { includeContent: true, entriesPerCollection: 20 });
    await routes.usage.handler(routeContext({ mediaId: "A", includeContent: false }));
    expect(findMediaUsage).toHaveBeenLastCalledWith("A", { includeContent: false, entriesPerCollection: 20 });
  });

  it("rejects a usage request whose includeContent isn't a boolean", async () => {
    for (const includeContent of ["false", 0, null]) {
      await expect(routes.usage.handler(routeContext({ mediaId: "A", includeContent }))).rejects.toThrow();
    }
    expect(findMediaUsage).not.toHaveBeenCalled();
  });

  it("returns empty unused views with usageIndexReady: false until the usage index is complete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(false);
    for (const filter of ["unused", "unused-with-copy", "used-with-copy"]) {
      expect(await routes.library.handler(routeContext({ filter }))).toEqual({ items: [], total: 0, perPage: 25, usageIndexReady: false });
    }
    expect(listLibraryImages).not.toHaveBeenCalled();
  });

  it("still lists the other views when the usage index isn't complete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(false);
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    expect(await routes.library.handler(routeContext({ filter: "all" }))).toMatchObject({ usageIndexReady: false });
    expect(listLibraryImages).toHaveBeenCalledOnce();
  });

  it("lists unused images once the usage index is complete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    expect(await routes.library.handler(routeContext({ filter: "unused" }))).toMatchObject({ usageIndexReady: true });
    expect(listLibraryImages).toHaveBeenCalledWith(expect.objectContaining({ usage: "unused" }));
  });

  it("lists only used originals with a copy in the replace view", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    await routes.library.handler(routeContext({ filter: "used-with-copy" }));
    expect(listLibraryImages).toHaveBeenCalledWith(expect.objectContaining({ usage: "used", withCopyOnly: true }));
  });
});

describe("copies/link-older", () => {
  beforeEach(() => vi.resetAllMocks());

  it("records every pair found and returns how many", async () => {
    const pairs = [{ originalId: "o1", copyId: "c1" }];
    vi.mocked(findUnlinkedCopies).mockResolvedValue(pairs);
    expect(await routes["copies/link-older"].handler(routeContext({}))).toEqual({ linked: 1 });
    expect(recordCopies).toHaveBeenCalledWith(expect.anything(), pairs);
  });

  it("hides raw errors behind the generic message", async () => {
    vi.mocked(findUnlinkedCopies).mockRejectedValue(new Error("relation media does not exist"));
    await expect(routes["copies/link-older"].handler(routeContext({}))).rejects.toThrow(/Something went wrong/);
  });

  it("still reports the links when remembering the run fails", async () => {
    vi.mocked(findUnlinkedCopies).mockResolvedValue([{ originalId: "o1", copyId: "c1" }]);
    const request = routeContext({});
    vi.mocked(request.kv.set).mockRejectedValue(new Error("kv down"));
    expect(await routes["copies/link-older"].handler(request)).toEqual({ linked: 1 });
    expect(request.log.warn).toHaveBeenCalledWith("image_upscale_older_copies_checked_save_failed", expect.anything());
  });

  it("remembers when it ran and how many it linked", async () => {
    vi.mocked(findUnlinkedCopies).mockResolvedValue([{ originalId: "o1", copyId: "c1" }]);
    const request = routeContext({});
    await routes["copies/link-older"].handler(request);
    expect(request.kv.set).toHaveBeenCalledWith("older-copies-checked", { checkedAt: expect.any(String), linked: 1 });
  });

  it("remembers a run that found nothing", async () => {
    vi.mocked(findUnlinkedCopies).mockResolvedValue([]);
    const request = routeContext({});
    await routes["copies/link-older"].handler(request);
    expect(request.kv.set).toHaveBeenCalledWith("older-copies-checked", { checkedAt: expect.any(String), linked: 0 });
  });

  it("does not remember a run that failed", async () => {
    const lookupFails = routeContext({});
    vi.mocked(findUnlinkedCopies).mockRejectedValue(new Error("boom"));
    await expect(routes["copies/link-older"].handler(lookupFails)).rejects.toThrow();
    expect(lookupFails.kv.set).not.toHaveBeenCalled();

    const recordFails = routeContext({});
    vi.mocked(findUnlinkedCopies).mockResolvedValue([{ originalId: "o1", copyId: "c1" }]);
    vi.mocked(recordCopies).mockRejectedValue(new Error("boom"));
    await expect(routes["copies/link-older"].handler(recordFails)).rejects.toThrow();
    expect(recordFails.kv.set).not.toHaveBeenCalled();
  });
});

describe("cleanup/summary", () => {
  beforeEach(() => vi.resetAllMocks());

  it("counts each cleanup step", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(countLibraryImages).mockResolvedValueOnce(12).mockResolvedValueOnce(4).mockResolvedValueOnce(231);
    const summary = await routes["cleanup/summary"].handler(routeContext({}));
    expect(summary).toEqual({ counts: { "used-with-copy": 12, "unused-with-copy": 4, unused: 231 }, olderCopiesChecked: null });
    expect(countLibraryImages).toHaveBeenNthCalledWith(1, expect.objectContaining({ usage: "used", withCopyOnly: true }));
  });

  it("looks up linked files once and shares them between the step counts", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    const usageInputs = { linkedFileKeys: ["K1"], otherUlids: ["U1"] };
    vi.mocked(findUsageInputs).mockResolvedValue(usageInputs);
    vi.mocked(countLibraryImages).mockResolvedValue(0);
    await routes["cleanup/summary"].handler(routeContext({}));
    expect(findUsageInputs).toHaveBeenCalledTimes(1);
    for (const call of vi.mocked(countLibraryImages).mock.calls) expect(call[0]).toMatchObject({ usageInputs });
  });

  it("skips the counts while the usage index is incomplete", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(false);
    expect(await routes["cleanup/summary"].handler(routeContext({}))).toEqual({ counts: null, olderCopiesChecked: null });
    expect(countLibraryImages).not.toHaveBeenCalled();
  });

  it("returns the stored older-copies check", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(false);
    const checked = { checkedAt: "2026-12-01T10:00:00.000Z", linked: 7 };
    const request = routeContext({});
    vi.mocked(request.kv.get).mockResolvedValue(checked);
    expect(await routes["cleanup/summary"].handler(request)).toEqual({ counts: null, olderCopiesChecked: checked });
    expect(request.kv.get).toHaveBeenCalledWith("older-copies-checked");
  });

  it("still counts when kv fails, and rejects when a count query fails", async () => {
    vi.mocked(isUsageIndexComplete).mockResolvedValue(true);
    vi.mocked(countLibraryImages).mockResolvedValue(3);
    const kvDown = routeContext({});
    vi.mocked(kvDown.kv.get).mockRejectedValue(new Error("kv down"));
    expect(await routes["cleanup/summary"].handler(kvDown)).toEqual({
      counts: { "used-with-copy": 3, "unused-with-copy": 3, unused: 3 },
      olderCopiesChecked: null,
    });

    vi.mocked(countLibraryImages).mockRejectedValue(new Error("db down"));
    await expect(routes["cleanup/summary"].handler(routeContext({}))).rejects.toThrow("db down");
  });
});

describe("media/delete", () => {
  beforeEach(() => vi.resetAllMocks());

  it("deletes through deleteMediaIfUnused and returns its result", async () => {
    const result = { deleted: false, usage: { entries: [], otherReferences: ["Widget"] } };
    vi.mocked(deleteMediaIfUnused).mockResolvedValue(result);
    const request = routeContext({ mediaId: "A" });
    expect(await routes["media/delete"].handler(request)).toEqual(result);
    expect(deleteMediaIfUnused).toHaveBeenCalledWith(request, "A");
  });

  it("rejects a missing, empty or oversized media id", async () => {
    for (const input of [{}, { mediaId: "" }, { mediaId: "a".repeat(65) }, { mediaId: 5 }]) {
      await expect(routes["media/delete"].handler(routeContext(input))).rejects.toThrow();
    }
    expect(deleteMediaIfUnused).not.toHaveBeenCalled();
  });

  it("returns a generic route error when the delete fails unexpectedly", async () => {
    vi.mocked(deleteMediaIfUnused).mockRejectedValue(new Error("db down"));
    await expect(routes["media/delete"].handler(routeContext({ mediaId: "A" }))).rejects.toMatchObject({
      code: "DELETE_FAILED",
      message: "Something went wrong. The details are in the Worker logs.",
    });
  });
});

describe("images-reachable", () => {
  const NOW = Date.parse("2026-12-18T12:00:00Z");
  const minutes = (count: number) => count * 60 * 1000;

  function reachableContext(cached: unknown, upscaler = "cloudflare-images") {
    const kv = { get: vi.fn(async () => cached), set: vi.fn(async () => undefined) };
    return { kv, request: { ...routeContext({}, { upscaler }), kv } as unknown as RouteContext };
  }

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ now: NOW });
  });
  afterEach(() => vi.useRealTimers());

  it("is reachable without checking when the upscaler isn't cloudflare-images", async () => {
    const { kv, request } = reachableContext(null, "pruna");
    expect(await routes["images-reachable"].handler(request)).toEqual({ reachable: true });
    expect(checkImagesReachable).not.toHaveBeenCalled();
    expect(kv.get).not.toHaveBeenCalled();
  });

  it("checks and stores the result when nothing is cached", async () => {
    vi.mocked(checkImagesReachable).mockResolvedValue(true);
    const { kv, request } = reachableContext(null);
    expect(await routes["images-reachable"].handler(request)).toEqual({ reachable: true });
    expect(kv.set).toHaveBeenCalledWith("images-reachable", { reachable: true, checkedAt: NOW });
  });

  it("uses a fresh cached value, including a null one", async () => {
    for (const reachable of [true, false, null]) {
      const { kv, request } = reachableContext({ reachable, checkedAt: NOW - minutes(0.5) });
      expect(await routes["images-reachable"].handler(request)).toEqual({ reachable });
      expect(kv.set).not.toHaveBeenCalled();
    }
    expect(checkImagesReachable).not.toHaveBeenCalled();
  });

  it("re-checks a cached false after 60 seconds and stores the new result", async () => {
    vi.mocked(checkImagesReachable).mockResolvedValue(true);
    const { kv, request } = reachableContext({ reachable: false, checkedAt: NOW - minutes(2) });
    expect(await routes["images-reachable"].handler(request)).toEqual({ reachable: true });
    expect(kv.set).toHaveBeenCalledWith("images-reachable", { reachable: true, checkedAt: NOW });
  });

  it("keeps a cached true for 10 minutes, then re-checks", async () => {
    const fresh = reachableContext({ reachable: true, checkedAt: NOW - minutes(9) });
    expect(await routes["images-reachable"].handler(fresh.request)).toEqual({ reachable: true });
    expect(checkImagesReachable).not.toHaveBeenCalled();

    vi.mocked(checkImagesReachable).mockResolvedValue(false);
    const stale = reachableContext({ reachable: true, checkedAt: NOW - minutes(11) });
    expect(await routes["images-reachable"].handler(stale.request)).toEqual({ reachable: false });
    expect(stale.kv.set).toHaveBeenCalledWith("images-reachable", { reachable: false, checkedAt: NOW });
  });
});

describe("MCP tools", () => {
  beforeEach(() => vi.resetAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it("only reach routes that never delete", () => {
    expect(Object.values(mcpTools).map((tool) => tool.route)).toEqual(["library", "mcp/upscale", "mcp/batch-start", "batch/jobs"]);
  });

  it("upscales without deleting the original, at the saved target unless one is given", async () => {
    const upscale = vi.spyOn(routes.upscale, "handler").mockResolvedValue({});
    await routes["mcp/upscale"].handler(routeContext({ mediaId: "A", deleteOriginal: true }, { targetMegapixels: "3" }));
    await routes["mcp/upscale"].handler(routeContext({ mediaId: "B", targetMegapixels: 4 }));
    expect(upscale.mock.calls.map(([ctx]) => ctx.input)).toEqual([
      { mediaId: "A", targetMegapixels: 3, deleteOriginal: false },
      { mediaId: "B", targetMegapixels: 4, deleteOriginal: false },
    ]);
  });

  it("upscales a transparent image only when the agent passes allowTransparent", async () => {
    const upscale = vi.spyOn(routes.upscale, "handler").mockResolvedValue({});
    await routes["mcp/upscale"].handler(routeContext({ mediaId: "A", allowTransparent: true }, { targetMegapixels: "2" }));
    expect(upscale.mock.lastCall?.[0].input).toMatchObject({ allowTransparent: true, deleteOriginal: false });
    expect(mcpTools.upscale_image.input.shape.allowTransparent.description).toMatch(/solid color, usually white or black/);
  });

  it("starts batches that keep originals, by ids or by filter", async () => {
    const start = vi.spyOn(routes["batch/start"], "handler").mockResolvedValue({});
    await routes["mcp/batch-start"].handler(routeContext({ mediaIds: ["A"], deleteOriginals: true }));
    await routes["mcp/batch-start"].handler(routeContext({ matching: { filter: "candidates", search: "og" } }));
    expect(start.mock.calls.map(([ctx]) => ctx.input)).toEqual([
      { selection: { mediaIds: ["A"] }, deleteOriginals: false },
      { selection: { matching: { filter: "candidates", search: "og", sort: "newest" } }, deleteOriginals: false },
    ]);
  });

  it("never lets an agent start a batch that includes transparent images", async () => {
    const start = vi.spyOn(routes["batch/start"], "handler").mockResolvedValue({});
    await routes["mcp/batch-start"].handler(routeContext({ mediaIds: ["A"], allowTransparent: true }));
    expect(start.mock.lastCall?.[0].input).not.toHaveProperty("allowTransparent", true);
  });

  it("refuses a batch that doesn't say which images, so nothing runs on every image by accident", async () => {
    vi.spyOn(routes["batch/start"], "handler").mockResolvedValue({});
    for (const input of [{}, { matching: {} }, { mediaIds: ["A"], matching: { filter: "all" } }])
      await expect(routes["mcp/batch-start"].handler(routeContext(input))).rejects.toThrow();
    expect(routes["batch/start"].handler).not.toHaveBeenCalled();
  });
});

describe("image, entry info and collection filter routes", () => {
  beforeEach(() => vi.resetAllMocks());

  it("returns the one image asked for", async () => {
    const item = { id: "A", filename: "a.png" } as LibraryImage;
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [item], total: 1 });
    await expect(routes.image.handler(routeContext({ mediaId: "A" }))).resolves.toBe(item);
    expect(listLibraryImages).toHaveBeenCalledWith({ ids: ["A"], page: 1, perPage: 1 });
  });

  it("answers NOT_FOUND for a missing image and rejects a bad id", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    await expect(routes.image.handler(routeContext({ mediaId: "gone" }))).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    for (const input of [{}, { mediaId: "" }, { mediaId: "a".repeat(65) }]) {
      await expect(routes.image.handler(routeContext(input))).rejects.toThrow();
    }
    expect(listLibraryImages).toHaveBeenCalledTimes(1);
  });

  it("looks up entry info for valid collections", async () => {
    vi.mocked(findEntryInfo).mockResolvedValue([]);
    const entries = [{ collection: "blog_posts", id: "e1" }];
    await routes["entries/info"].handler(routeContext({ entries }));
    expect(findEntryInfo).toHaveBeenCalledWith(entries);
  });

  it("rejects entry info for unsafe collection slugs, empty ids and more than 500 entries", async () => {
    const entry = (collection: string, id = "e1") => ({ collection, id });
    const bad = [
      { entries: [entry("Posts")] },
      { entries: [entry("blog-posts")] },
      { entries: [entry('posts"; DROP TABLE media;--')] },
      { entries: [entry("a".repeat(65))] },
      { entries: [entry("posts", "")] },
      { entries: Array.from({ length: 501 }, (_, index) => entry("posts", `e${index}`)) },
    ];
    for (const input of bad) await expect(routes["entries/info"].handler(routeContext(input))).rejects.toThrow();
    expect(findEntryInfo).not.toHaveBeenCalled();
    vi.mocked(findEntryInfo).mockResolvedValue([]);
    await routes["entries/info"].handler(routeContext({ entries: Array.from({ length: 500 }, (_, index) => entry("posts", `e${index}`)) }));
    expect(findEntryInfo).toHaveBeenCalledTimes(1);
  });

  it("forwards the collection filter to the library query", async () => {
    vi.mocked(listLibraryImages).mockResolvedValue({ items: [], total: 0 });
    await routes.library.handler(routeContext({ filter: "all", collection: "blog_posts" }));
    expect(listLibraryImages).toHaveBeenCalledWith(expect.objectContaining({ collection: "blog_posts" }));
  });

  it("rejects library collection slugs that aren't lowercase letters, digits and underscores", async () => {
    for (const collection of ["Posts", "blog-posts", "posts'--", "", "a".repeat(65)]) {
      await expect(routes.library.handler(routeContext({ collection }))).rejects.toThrow();
    }
    expect(listLibraryImages).not.toHaveBeenCalled();
  });
});
