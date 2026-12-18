import { DummyDriver, Kysely, type DatabaseConnection, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "emdash";
import { forgetMedia } from "./copies";
import { runUpscaleModel } from "./model";
import { DEFAULT_SETTINGS, planUpscale, publicErrorMessage, UpscaleError } from "./plan";
import { hasTransparency } from "./transparency";
import { env as workersEnv } from "cloudflare:workers";
import { deleteMediaIfUnused, findMediaUsage, likePattern, listLibraryImages, TransparentImageError, upscaleMedia } from "./upscale";

const { requestContext } = vi.hoisted(() => ({ requestContext: { db: undefined as unknown } }));

vi.mock("./copies", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./copies")>()),
  forgetMedia: vi.fn(async () => undefined),
}));

vi.mock("./transparency", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./transparency")>()),
  hasTransparency: vi.fn(() => false),
}));

vi.mock("./model", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model")>()),
  runUpscaleModel: vi.fn(),
}));

vi.mock("./cloudflare-images", () => ({ upscaleWithCloudflareImages: vi.fn(async () => new ArrayBuffer(8)) }));

vi.mock("emdash", () => ({
  CacheNamespace: {},
  getRequestContext: () => requestContext,
  invalidateObjectCache: vi.fn(),
}));

/** A Postgres-compiling Kysely that records every statement and answers from `respond`. */
function fakeDb(
  respond: (statement: string) => unknown[],
  affectedRows: (statement: string) => number | undefined = () => undefined,
  delayMs: (statement: string) => number = () => 0,
) {
  const statements: string[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  class RecordingDriver extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return {
        executeQuery: async <R>(query: { sql: string }) => {
          statements.push(query.sql);
          const delay = delayMs(query.sql);
          peakInFlight = Math.max(peakInFlight, ++inFlight);
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          inFlight--;
          const affected = affectedRows(query.sql);
          return { rows: respond(query.sql) as R[], ...(affected === undefined ? {} : { numAffectedRows: BigInt(affected) }) };
        },
        streamQuery: async function* () {},
      };
    }
  }
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new RecordingDriver(),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, statements, peakInFlight: () => peakInFlight };
}

describe("likePattern", () => {
  it("matches anywhere and makes LIKE wildcards and the escape character literal", () => {
    expect(likePattern("50%_off\\v2")).toBe("%50\\%\\_off\\\\v2%");
    expect(likePattern("og share")).toBe("%og share%");
  });
});

describe("listLibraryImages usage filter", () => {
  const query = async (usage?: "unused" | "used") => {
    const { db, statements } = fakeDb((statement) => (statement.includes("COUNT(*)") ? [{ total: 0 }] : []));
    requestContext.db = db;
    await listLibraryImages({ page: 1, perPage: 25, ...(usage ? { usage } : {}) });
    return statements.find((statement) => statement.includes("ORDER BY"))!;
  };
  const NOT_IN_USAGE_INDEX = "media.id NOT IN (";

  it("adds the not-in-use conditions as is for unused", async () => {
    const statement = await query("unused");
    expect(statement).toContain("AND (media.id NOT IN (");
    expect(statement).not.toContain("AND NOT (");
  });

  it("negates the same conditions for used", async () => {
    const statement = await query("used");
    expect(statement).toContain("AND NOT (media.id NOT IN (");
    expect(statement).toContain(NOT_IN_USAGE_INDEX);
    expect(statement).toContain("_emdash_media_usage");
  });

  it("adds no usage condition by default", async () => {
    const statement = await query();
    expect(statement).not.toContain(NOT_IN_USAGE_INDEX);
    expect(statement).not.toContain("AND NOT (");
  });
});

describe("findMediaUsage", () => {
  const respond = (statement: string) => {
    if (statement.includes("FROM media WHERE id")) return [{ storage_key: "k.png" }];
    if (statement.includes("_emdash_collections")) return [{ slug: "posts" }];
    if (statement.includes('"ec_posts"')) return [{ id: "P1", title: null }];
    return [];
  };

  it("scans content collections by default", async () => {
    const { db, statements } = fakeDb(respond);
    requestContext.db = db;
    const usage = await findMediaUsage("M1");
    expect(usage.entries).toEqual([{ collection: "posts", id: "P1", title: null }]);
    expect(statements.some((statement) => statement.includes("_emdash_collections"))).toBe(true);
  });

  it("skips content collections with includeContent: false but still checks other tables", async () => {
    const { db, statements } = fakeDb((statement) => (statement.includes("FROM media WHERE id") ? respond(statement) : [{}]));
    requestContext.db = db;
    const usage = await findMediaUsage("M1", { includeContent: false });
    expect(statements.some((statement) => statement.includes("_emdash_collections") || statement.includes("ec_"))).toBe(false);
    expect(usage.entries).toEqual([]);
    expect(usage.otherReferences.length).toBeGreaterThan(0);
  });

  it("lists entries in collection order and references in table order, whatever order the queries finish in", async () => {
    const delays: Record<string, number> = {
      '"ec_posts"': 40,
      '"ec_pages"': 0,
      '"ec_notes"': 20,
      '"_emdash_seo"': 40,
      '"_emdash_byline_field_values"': 30,
      '"_emdash_byline_field_group_values"': 0,
      '"_emdash_widgets"': 10,
    };
    const delayFor = (statement: string) => Object.entries(delays).find(([table]) => statement.includes(table))?.[1] ?? 0;
    const answer = (statement: string) => {
      if (statement.includes("FROM media WHERE id")) return [{ storage_key: "k.png" }];
      if (statement.includes("_emdash_collections")) return [{ slug: "posts" }, { slug: "pages" }, { slug: "notes" }];
      const collection = ["posts", "pages", "notes"].find((slug) => statement.includes(`"ec_${slug}"`));
      if (collection) return [{ id: `id-${collection}`, title: collection }];
      return Object.keys(delays).some((table) => statement.includes(table)) ? [{}] : [];
    };
    const { db } = fakeDb(answer, () => undefined, delayFor);
    requestContext.db = db;
    const usage = await findMediaUsage("M1");
    expect(usage.entries.map(({ collection }) => collection)).toEqual(["posts", "pages", "notes"]);
    // Both byline field tables match, but the label shows once, in the first table's place.
    expect(usage.otherReferences).toEqual(["SEO image", "Byline field", "Widget"]);
  });

  it("runs at most two scans at once, content first and then the other tables", async () => {
    const answer = (statement: string) => {
      if (statement.includes("FROM media WHERE id")) return [{ storage_key: "k.png" }];
      if (statement.includes("_emdash_collections")) return [{ slug: "a" }, { slug: "b" }, { slug: "c" }, { slug: "d" }, { slug: "e" }];
      return [];
    };
    const { db, statements, peakInFlight } = fakeDb(
      answer,
      () => undefined,
      () => 5,
    );
    requestContext.db = db;
    await findMediaUsage("M1");
    expect(peakInFlight()).toBe(2);
    const lastContent = statements.findLastIndex((statement) => statement.includes('"ec_'));
    const firstOther = statements.findIndex((statement) => statement.includes('"_emdash_seo"'));
    expect(lastContent).toBeGreaterThan(0);
    expect(firstOther).toBeGreaterThan(lastContent);
  });

  it("fails for an unknown media item without scanning", async () => {
    const { db, statements } = fakeDb(() => []);
    requestContext.db = db;
    await expect(findMediaUsage("nope", { includeContent: false })).rejects.toThrow("Media item not found");
    expect(statements).toHaveLength(1);
  });
});

describe("deleteMediaIfUnused", () => {
  const mediaRow = (statement: string) => (statement.includes("FROM media WHERE id") ? [{ storage_key: "k.png" }] : null);
  const unused = (statement: string) => mediaRow(statement) ?? [];
  const usedInPost = (statement: string) =>
    mediaRow(statement) ??
    (statement.includes('"ec_posts"') ? [{ id: "P1", title: null }] : statement.includes("_emdash_collections") ? [{ slug: "posts" }] : []);
  const usedInWidget = (statement: string) => mediaRow(statement) ?? (statement.includes("_emdash_widgets") ? [{}] : []);

  function setup(respond: (statement: string) => unknown[], deleteResult = true) {
    requestContext.db = fakeDb(respond).db;
    const deleteMedia = vi.fn(async () => deleteResult);
    const warn = vi.fn();
    const ctx = {
      media: { readBytes: vi.fn(), upload: vi.fn(), delete: deleteMedia },
      log: { warn },
    } as unknown as PluginContext;
    return { ctx, deleteMedia, warn };
  }

  it("skips the delete and returns the usage when a post uses the image", async () => {
    const { ctx, deleteMedia } = setup(usedInPost);
    const result = await deleteMediaIfUnused(ctx, "M1");
    expect(result.deleted).toBe(false);
    expect(result.usage.entries).toEqual([{ collection: "posts", id: "P1", title: null }]);
    expect(deleteMedia).not.toHaveBeenCalled();
    expect(forgetMedia).not.toHaveBeenCalled();
  });

  it("skips the delete when only a non-content table uses the image", async () => {
    const { ctx, deleteMedia } = setup(usedInWidget);
    const result = await deleteMediaIfUnused(ctx, "M1");
    expect(result).toMatchObject({ deleted: false, usage: { entries: [], otherReferences: ["Widget"] } });
    expect(deleteMedia).not.toHaveBeenCalled();
  });

  it("deletes an unused image, then forgets its copy records", async () => {
    vi.mocked(forgetMedia).mockClear();
    const { ctx, deleteMedia } = setup(unused);
    expect(await deleteMediaIfUnused(ctx, "M1")).toEqual({ deleted: true, usage: { entries: [], otherReferences: [] } });
    expect(deleteMedia).toHaveBeenCalledWith("M1");
    expect(forgetMedia).toHaveBeenCalledWith(ctx, "M1");
  });

  it("doesn't forget copy records when the delete didn't happen", async () => {
    vi.mocked(forgetMedia).mockClear();
    const { ctx } = setup(unused, false);
    expect((await deleteMediaIfUnused(ctx, "M1")).deleted).toBe(false);
    expect(forgetMedia).not.toHaveBeenCalled();
  });

  it("still reports the delete when forgetting copy records fails", async () => {
    vi.mocked(forgetMedia).mockRejectedValueOnce(new Error("storage down"));
    const { ctx, warn } = setup(unused);
    expect((await deleteMediaIfUnused(ctx, "M1")).deleted).toBe(true);
    expect(warn).toHaveBeenCalledWith("image_upscale_forget_copy_failed", expect.objectContaining({ mediaId: "M1" }));
  });
});

describe("upscaleMedia with a transparent image", () => {
  it("stops before upscaling, and remembers the image so the library stops offering it", async () => {
    vi.mocked(hasTransparency).mockReturnValueOnce(true);
    const { db, statements } = fakeDb(() => []);
    requestContext.db = db;
    const put = vi.fn();
    const upload = vi.fn();
    const ctx = {
      media: {
        get: vi.fn(async () => ({ id: "M1", filename: "diagram.png", mimeType: "image/png", width: 640, height: 480, size: 1000 })),
        readBytes: vi.fn(async () => ({ bytes: new Uint8Array(8), mimeType: "image/png" })),
        upload,
        delete: vi.fn(),
      },
      storage: { transparent_images: { get: vi.fn(async () => null), put } },
    } as unknown as PluginContext;

    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toBeInstanceOf(
      TransparentImageError,
    );
    expect(put).toHaveBeenCalledWith("M1", expect.objectContaining({ detectedAt: expect.any(String) }));
    expect(upload).not.toHaveBeenCalled();
    expect(statements).toEqual([]);
  });

  const mediaContext = (mimeType: string, extra: Record<string, unknown> = {}) => {
    const readBytes = vi.fn(async () => ({ bytes: new Uint8Array(8), mimeType }));
    const ctx = {
      media: {
        get: vi.fn(async () => ({ id: "M1", filename: `pic.${mimeType.split("/")[1]}`, mimeType, width: 640, height: 480, size: 1000 })),
        readBytes,
        upload: vi.fn(),
        delete: vi.fn(),
      },
      storage: { transparent_images: { get: vi.fn(async () => null), put: vi.fn() } },
      log: { warn: vi.fn() },
      ...extra,
    } as unknown as PluginContext;
    return { ctx, readBytes };
  };

  it("never reads the bytes of a JPEG, and goes on to the usage scan", async () => {
    vi.mocked(hasTransparency).mockClear();
    const { db, statements } = fakeDb(() => []);
    requestContext.db = db;
    const { ctx, readBytes } = mediaContext("image/jpeg");
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toThrow("Media item not found");
    expect(readBytes).not.toHaveBeenCalled();
    expect(hasTransparency).not.toHaveBeenCalled();
    expect(statements.length).toBeGreaterThan(0);
  });

  it("lets an opaque PNG go on to the usage scan without remembering it", async () => {
    vi.mocked(hasTransparency).mockReturnValueOnce(false);
    const { db, statements } = fakeDb(() => []);
    requestContext.db = db;
    const { ctx, readBytes } = mediaContext("image/png");
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toThrow("Media item not found");
    expect(readBytes).toHaveBeenCalledOnce();
    expect(statements.length).toBeGreaterThan(0);
    expect(ctx.storage.transparent_images!.put).not.toHaveBeenCalled();
  });

  it("skips an image already known to be transparent without downloading it", async () => {
    vi.mocked(hasTransparency).mockClear();
    const { ctx, readBytes } = mediaContext("image/png", {
      storage: { transparent_images: { get: vi.fn(async () => ({ detectedAt: "2026-12-18" })), put: vi.fn() } },
    });
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toBeInstanceOf(
      TransparentImageError,
    );
    expect(readBytes).not.toHaveBeenCalled();
    expect(hasTransparency).not.toHaveBeenCalled();
  });

  it("still reports a skip when remembering the image fails", async () => {
    vi.mocked(hasTransparency).mockReturnValueOnce(true);
    const put = vi.fn(async () => {
      throw new Error("storage down");
    });
    const { ctx } = mediaContext("image/png", { storage: { transparent_images: { get: vi.fn(async () => null), put } } });
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toBeInstanceOf(
      TransparentImageError,
    );
    expect(ctx.log.warn).toHaveBeenCalledWith("image_upscale_remember_transparent_failed", expect.objectContaining({ mediaId: "M1" }));
  });

  it("still skips a transparent image when the transparent_images storage is missing", async () => {
    vi.mocked(hasTransparency).mockReturnValueOnce(true);
    const { ctx } = mediaContext("image/webp", { storage: {} });
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toBeInstanceOf(
      TransparentImageError,
    );
  });
});

describe("upscaleMedia swapping files in place", () => {
  const original = { id: "M1", filename: "photo.jpg", mimeType: "image/jpeg", width: 640, height: 480, size: 1000 };

  function setup(updatedRows: number) {
    const { db, statements } = fakeDb(
      (statement) => (statement.includes("FROM media WHERE id") ? [{ storage_key: "M1.jpg" }] : []),
      (statement) => (statement.trimStart().startsWith("UPDATE media") ? updatedRows : undefined),
    );
    requestContext.db = db;
    const plan = planUpscale(original, DEFAULT_SETTINGS.targetMegapixels);
    if (!plan.upscale) throw new Error("expected an upscale plan");
    const output = {
      id: "U1",
      filename: "photo-upscaled.webp",
      mimeType: "image/webp",
      width: plan.outputWidth,
      height: plan.outputHeight,
    };
    const ctx = {
      url: (path: string) => `https://blog.example.com${path}`,
      media: {
        get: vi.fn(async (id: string) => (id === "M1" ? original : output)),
        readBytes: vi.fn(),
        upload: vi.fn(async () => ({ mediaId: "U1", storageKey: "U1.webp" })),
        delete: vi.fn(),
      },
      storage: {},
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as PluginContext;
    return { ctx, statements, transaction: vi.spyOn(db, "transaction") };
  }

  it("guards each row on its own storage key, so Postgres re-checks it after a concurrent update", async () => {
    const { ctx, statements } = setup(2);
    expect((await upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS })).mode).toBe("replace");
    const swap = statements.find((statement) => statement.trimStart().startsWith("UPDATE media"));
    expect(swap).toMatch(/AND target\.storage_key = CASE WHEN target\.id = \$\d+ THEN \$\d+ ELSE \$\d+ END/);
    expect(swap).not.toContain("SELECT storage_key FROM media");
  });

  it("reports a conflict, in a transaction that rolls back the half swap, when only one row still matched", async () => {
    const { ctx, transaction } = setup(1);
    const upscale = upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS });
    await expect(upscale).rejects.toBeInstanceOf(UpscaleError);
    await expect(upscale).rejects.toThrow("The media item changed while it was being upscaled; nothing was replaced");
    expect(transaction).toHaveBeenCalledOnce();
  });
});

// The generated Env type predates the AI binding.
const env = workersEnv as unknown as Record<string, unknown>;

describe("upscaleMedia with Pruna", () => {
  const original = { id: "M1", filename: "photo.jpg", mimeType: "image/jpeg", width: 640, height: 480, size: 1000 };
  const pruna = { ...DEFAULT_SETTINGS, upscaler: "pruna" as const, aiGateway: "my-gateway" };

  function setup() {
    const { db } = fakeDb((statement) => (statement.includes("FROM media WHERE id") ? [{ storage_key: "M1.jpg" }] : []));
    requestContext.db = db;
    return {
      media: {
        get: vi.fn(async () => original),
        readBytes: vi.fn(async () => ({ bytes: new Uint8Array(8), mimeType: "image/jpeg" })),
        upload: vi.fn(),
        delete: vi.fn(),
      },
      storage: {},
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as PluginContext;
  }

  it("runs the model through the AI Gateway from the settings", async () => {
    env.AI = { run: vi.fn() };
    vi.mocked(runUpscaleModel).mockRejectedValueOnce(new UpscaleError("stop here"));
    await expect(upscaleMedia(setup(), "M1", { deleteOriginal: false, settings: pruna })).rejects.toThrow("stop here");
    expect(runUpscaleModel).toHaveBeenCalledWith(env.AI, expect.objectContaining({ gateway: "my-gateway" }));
  });

  it("tells the user about the missing AI binding instead of a generic error", async () => {
    delete env.AI;
    const error = await upscaleMedia(setup(), "M1", { deleteOriginal: false, settings: pruna }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpscaleError);
    expect(publicErrorMessage(error)).toContain("Pruna needs the Workers AI binding");
  });
});
