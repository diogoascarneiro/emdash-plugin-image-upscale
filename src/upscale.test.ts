import { DummyDriver, Kysely, type DatabaseConnection, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from "kysely";
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "emdash";
import { forgetMedia } from "./copies";
import { runUpscaleModel } from "./model";
import { DEFAULT_SETTINGS, planUpscale, publicErrorMessage, UpscaleError, type Upscaler } from "./plan";
import { hasTransparency } from "./transparency";
import { env as workersEnv } from "cloudflare:workers";
import {
  checkImagesReachable,
  countLibraryImages,
  deleteMediaIfUnused,
  findLinkedFileKeys,
  findMediaUsage,
  likePattern,
  listLibraryImages,
  TransparentImageError,
  upscaleMedia,
} from "./upscale";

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
  const parameters: unknown[][] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  class RecordingDriver extends DummyDriver {
    override async acquireConnection(): Promise<DatabaseConnection> {
      return {
        executeQuery: async <R>(query: { sql: string; parameters: readonly unknown[] }) => {
          statements.push(query.sql);
          parameters.push([...query.parameters]);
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
  return { db, statements, parameters, peakInFlight: () => peakInFlight };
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
  const USAGE_INDEX = "JOIN _emdash_media_usage_sources s ON s.source_key = u.source_key AND s.current_generation = u.generation";

  it("adds the not-in-use conditions as is for unused", async () => {
    const statement = await query("unused");
    expect(statement).toContain("AND NOT EXISTS (SELECT 1 FROM (");
    expect(statement).toContain(USAGE_INDEX);
    expect(statement).toContain(`"_plugin_storage" t WHERE`);
    // NOT IN, or a subquery under OR, re-runs the scan per image: minutes instead of seconds on a large site.
    expect(statement).not.toContain("NOT IN");
    expect(statement).not.toMatch(/\bOR\b/);
  });

  it("negates the same conditions for used", async () => {
    const statement = await query("used");
    expect(statement).toContain("AND EXISTS (SELECT 1 FROM (");
    expect(statement).not.toContain("NOT EXISTS");
    expect(statement).toContain(USAGE_INDEX);
  });

  it("counts files content links to as used, from one scan of every content table", async () => {
    const { db, statements } = fakeDb((statement) => {
      if (statement.includes("_emdash_collections")) return [{ slug: "posts" }, { slug: "pages" }];
      if (statement.includes('"ec_posts"')) return [{ key: "01M4E5ZEY914E9VMSFBDN19CZC" }];
      return statement.includes("COUNT(*)") ? [{ total: 0 }] : [];
    });
    requestContext.db = db;
    await listLibraryImages({ page: 1, perPage: 25, usage: "unused" });
    const scans = statements.filter((statement) => statement.includes('"ec_posts"'));
    expect(scans).toHaveLength(1);
    expect(scans[0]).toContain('"ec_posts"');
    expect(scans[0]).toContain('"ec_pages"');
    expect(statements.find((statement) => statement.includes("ORDER BY"))).toContain("unnest($");
  });

  it("adds no usage condition by default", async () => {
    const statement = await query();
    expect(statement).not.toContain(USAGE_INDEX);
    expect(statement).not.toContain(`"_plugin_storage" t WHERE`);
  });
});

describe("listLibraryImages collection, ids and search", () => {
  const run = async (options: Partial<Parameters<typeof listLibraryImages>[0]>) => {
    const { db, statements, parameters } = fakeDb((statement) => (statement.includes("COUNT(*)") ? [{ total: 0 }] : []));
    requestContext.db = db;
    await listLibraryImages({ page: 1, perPage: 25, ...options });
    const index = statements.findIndex((statement) => statement.includes("ORDER BY"));
    return { statement: statements[index]!, params: parameters[index]! };
  };
  const HOSTILE = "x'; DROP TABLE media;--";

  it("binds the collection as a parameter against the usage index's current sources", async () => {
    const { statement, params } = await run({ collection: HOSTILE });
    expect(statement).toContain("s.collection_slug = $");
    expect(statement).toContain("s.current_generation = u.generation");
    expect(statement).not.toContain("DROP TABLE");
    expect(params).toContain(HOSTILE);
  });

  it("binds ids as one array parameter", async () => {
    const { statement, params } = await run({ ids: ["A", HOSTILE] });
    expect(statement).toMatch(/media\.id = ANY\(\$\d+::text\[\]\)/);
    expect(statement).not.toContain("DROP TABLE");
    expect(params).toContainEqual(["A", HOSTILE]);
  });

  it("searches filenames and content slugs with the same escaped, bound pattern", async () => {
    const { statement, params } = await run({ search: "50%_off" });
    expect(statement).toContain("filename ILIKE $");
    expect(statement).toContain("s.content_slug ILIKE $");
    expect(statement).not.toContain("50%");
    expect(params.filter((param) => param === "%50\\%\\_off%")).toHaveLength(2);
  });

  describe("with content that only links to the file", () => {
    const runWith = async (options: Partial<Parameters<typeof listLibraryImages>[0]>) => {
      const { db, statements, parameters } = fakeDb((statement) => {
        if (statement.includes("_emdash_collections")) return [{ slug: "posts" }, { slug: "pages" }];
        return statement.includes("COUNT(*)") ? [{ total: 0 }] : [];
      });
      requestContext.db = db;
      await listLibraryImages({ page: 1, perPage: 25, ...options });
      const index = statements.findIndex((statement) => statement.includes("ORDER BY"));
      return { statement: statements[index]!, params: parameters[index]! };
    };

    it("finds images by the slug of entries that link to them, published or in a draft", async () => {
      const { statement, params } = await runWith({ search: "release-notes" });
      expect(statement).toContain("ON k.key = left(m.storage_key, 26)");
      expect(statement).not.toMatch(/\bOR\b/);
      expect(statement).toContain('"ec_posts" t WHERE t.slug ILIKE $');
      expect(statement).toContain('"ec_pages" t JOIN revisions r ON r.id = t.draft_revision_id WHERE t.slug ILIKE $');
      expect(params.filter((param) => param === "%release-notes%").length).toBeGreaterThanOrEqual(3);
    });

    it("finds images a collection links to, scanning only that collection", async () => {
      const { statement } = await runWith({ collection: "pages" });
      expect(statement).toContain("s.collection_slug = $");
      expect(statement).toContain('"ec_pages"');
      expect(statement).not.toContain('"ec_posts"');
    });

    it("never builds a table name from a collection that doesn't exist", async () => {
      const { statement } = await runWith({ collection: "nope" });
      expect(statement).not.toContain('"ec_nope"');
      expect(statement).toContain("WHERE FALSE");
    });

    it("finds used images of a collection, from the index and the links, in one EXISTS", async () => {
      const { statement } = await runWith({ collection: "pages", usage: "used", usageInputs: { linkedFileKeys: [], otherUlids: [] } });
      expect(statement).toContain("s.collection_slug = $");
      expect(statement).toContain('"ec_pages"');
      expect(statement).not.toContain("NOT EXISTS");
      expect(statement).not.toContain("NOT IN");
      expect(statement).not.toMatch(/\bOR\b/);
    });

    it("binds a search with wildcards escaped in the link scan too, never inline", async () => {
      const { statement, params } = await runWith({ search: "50%_off" });
      expect(statement).not.toContain("50%");
      // filename, usage index, then one pattern per published and draft scan of each of the two collections
      expect(params.filter((param) => param === "%50\\%\\_off%")).toHaveLength(2 + 4);
    });

    it("counts with the same filters as the page", async () => {
      const { db, statements, parameters } = fakeDb((statement) => {
        if (statement.includes("_emdash_collections")) return [{ slug: "posts" }, { slug: "pages" }];
        return statement.includes("COUNT(*)") ? [{ total: "7" }] : [];
      });
      requestContext.db = db;
      const options = {
        search: "og",
        collection: "pages",
        usage: "used" as const,
        usageInputs: { linkedFileKeys: ["K1"], otherUlids: [] },
      };
      expect(await countLibraryImages(options)).toBe(7);
      await listLibraryImages({ page: 1, perPage: 25, ...options });
      const count = statements.findIndex((statement) => statement.includes("COUNT(*)"));
      const list = statements.findIndex((statement) => statement.includes("ORDER BY"));
      // The count's SQL after SELECT is the list's FROM and WHERE, up to the list's ORDER BY.
      const scope = (statement: string) =>
        statement.slice(statement.indexOf(" FROM "), statement.includes("ORDER BY") ? statement.indexOf("ORDER BY") : undefined).trim();
      expect(count).toBeGreaterThan(-1);
      expect(statements[count]).toContain('"ec_pages"');
      expect(scope(statements[count]!)).toBe(scope(statements[list]!));
      expect(parameters[count]).toEqual(parameters[list]);
    });

    it("ignores the collection in the unused views, where an image has no content", async () => {
      const { statement } = await runWith({ collection: "pages", usage: "unused", usageInputs: { linkedFileKeys: [], otherUlids: [] } });
      expect(statement).not.toContain("collection_slug");
      expect(statement).not.toContain('"ec_pages"');
    });
  });

  it("adds none of them when the options are absent", async () => {
    const { statement } = await run({});
    expect(statement).not.toContain("collection_slug");
    expect(statement).not.toContain("content_slug");
    expect(statement).not.toContain("= ANY(");
  });

  it("counts a page with the same filters in its total", async () => {
    const { db, statements } = fakeDb((statement) => (statement.includes("COUNT(*)") ? [{ total: 3 }] : []));
    requestContext.db = db;
    await listLibraryImages({ page: 1, perPage: 25, collection: "posts", ids: ["A"], search: "og" });
    const count = statements.find((statement) => statement.includes("COUNT(*)"))!;
    expect(count).toContain("s.collection_slug = $");
    expect(count).toContain("media.id = ANY(");
    expect(count).toContain("s.content_slug ILIKE $");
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

  it("with includeContent: false, only finds content that links to the file, and still checks other tables", async () => {
    const key = "01M4E5ZEY914E9VMSFBDN19CZC.png";
    const { db, statements, parameters } = fakeDb((statement) => {
      if (statement.includes("FROM media WHERE id")) return [{ storage_key: key }];
      if (statement.includes("_emdash_collections")) return [{ slug: "posts" }];
      if (statement.includes('"ec_posts"')) return [{ id: "P1", title: "Links it" }];
      return [{}];
    });
    requestContext.db = db;
    const usage = await findMediaUsage("M1", { includeContent: false });
    const contentScan = statements.findIndex((statement) => statement.includes('"ec_posts"'));
    expect(parameters[contentScan]).toContain("%/api/media/file/01M4E5ZEY914E9VMSFBDN19CZC%");
    expect(parameters[contentScan]).not.toContain("%M1%");
    expect(usage.entries).toEqual([{ collection: "posts", id: "P1", title: "Links it" }]);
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

  it("goes on with an image known to be transparent once someone confirmed it, still reading the file", async () => {
    vi.mocked(hasTransparency).mockReturnValueOnce(true);
    const { db, statements } = fakeDb(() => []);
    requestContext.db = db;
    const { ctx, readBytes } = mediaContext("image/png", {
      storage: { transparent_images: { get: vi.fn(async () => ({ detectedAt: "2026-12-18" })), put: vi.fn() } },
      log: { warn: vi.fn() },
    });
    await expect(upscaleMedia(ctx, "M1", { deleteOriginal: false, settings: DEFAULT_SETTINGS, allowTransparent: true })).rejects.toThrow(
      "Media item not found",
    );
    // Read anyway: animated and unreadable PNGs are refused either way.
    expect(readBytes).toHaveBeenCalledOnce();
    expect(statements.length).toBeGreaterThan(0);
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
    const plan = planUpscale(original, DEFAULT_SETTINGS.targetMegapixels, DEFAULT_SETTINGS.upscaler);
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
    expect(publicErrorMessage(error)).toContain("needs its binding");
  });
});

describe("upscaleMedia with a Workers AI model upscaler", () => {
  const original = { id: "M1", filename: "photo.jpg", mimeType: "image/jpeg", width: 640, height: 480, size: 1000 };

  it.each([
    ["topaz-standard-2", "webp", "png", "image/png", "photo-upscaled.png"],
    ["topaz-high-fidelity-3", "jpeg", "jpeg", "image/jpeg", "photo-upscaled.jpg"],
    ["recraft-crisp", "webp", "webp", "image/webp", "photo-upscaled.webp"],
  ] as const)("runs %s with saved %s as %s and uploads %s", async (upscaler, saved, sent, mimeType, filename) => {
    const { db } = fakeDb(
      (statement) => (statement.includes("FROM media WHERE id") ? [{ storage_key: "M1.jpg" }] : []),
      (statement) => (statement.trimStart().startsWith("UPDATE media") ? 2 : undefined),
    );
    requestContext.db = db;
    env.AI = { run: vi.fn() };
    const settings = { ...DEFAULT_SETTINGS, upscaler, outputFormat: saved };
    const plan = planUpscale(original, settings.targetMegapixels, upscaler);
    if (!plan.upscale) throw new Error("expected an upscale plan");
    const upload = vi.fn(async () => ({ mediaId: "U1", storageKey: "U1.x" }));
    const ctx = {
      media: {
        get: vi.fn(async (id: string) =>
          id === "M1" ? original : { id: "U1", filename, mimeType, width: plan.outputWidth, height: plan.outputHeight },
        ),
        readBytes: vi.fn(async () => ({ bytes: new Uint8Array(8), mimeType: "image/jpeg" })),
        upload,
        delete: vi.fn(),
      },
      storage: {},
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as PluginContext;
    vi.mocked(runUpscaleModel).mockResolvedValueOnce(new ArrayBuffer(8));

    await upscaleMedia(ctx, "M1", { deleteOriginal: false, settings });

    expect(runUpscaleModel).toHaveBeenLastCalledWith(
      env.AI,
      expect.objectContaining({ upscaler, outputWidth: plan.outputWidth, outputFormat: sent }),
    );
    expect(upload).toHaveBeenCalledWith(filename, mimeType, expect.any(ArrayBuffer));
  });
});

describe("listLibraryImages candidate filter per upscaler", () => {
  const filterFor = async (upscaler: Upscaler) => {
    const { db, statements, parameters } = fakeDb((statement) => (statement.includes("COUNT(*)") ? [{ total: 0 }] : []));
    requestContext.db = db;
    await listLibraryImages({ page: 1, perPage: 25, candidatesFor: { targetMegapixels: 2, upscaler } });
    const index = statements.findIndex((statement) => statement.includes("ORDER BY"));
    return { statement: statements[index]!, params: parameters[index]! };
  };

  it("no longer excludes known-transparent images, but still reports which ones are", async () => {
    const { statement } = await filterFor("pruna");
    expect(statement).not.toContain("NOT EXISTS");
    expect(statement).toMatch(/EXISTS \([^)]*_plugin_storage[^)]*\) AS transparent/s);
  });

  it("leaves WebP out of Topaz's input types", async () => {
    const { statement, params } = await filterFor("topaz-standard-2");
    expect(statement).toContain("mime_type = ANY($");
    expect(params).toContainEqual(["image/png", "image/jpeg"]);
  });

  it("offers PNG, JPEG and WebP to Pruna and Recraft", async () => {
    for (const upscaler of ["pruna", "recraft-crisp"] as const) {
      expect((await filterFor(upscaler)).params).toContainEqual(["image/png", "image/jpeg", "image/webp"]);
    }
  });

  it("sizes Recraft at a fixed 4× with no floor or target cap, and Pruna to whole megapixels", async () => {
    const recraft = (await filterFor("recraft-crisp")).statement;
    expect(recraft).not.toContain("floor(");
    expect(recraft).not.toContain("least($");
    const pruna = (await filterFor("pruna")).statement;
    expect(pruna).toContain("floor(");
    expect((await filterFor("topaz-standard-2")).statement).toContain("floor(");
  });
});

describe("checkImagesReachable", () => {
  it("answers no without fetching when the site has no public URL or a local one", async () => {
    const { db } = fakeDb(() => [{ storage_key: "01KW49JZQJG5KX8Y2PNSYY2NF8.jpg" }]);
    requestContext.db = db;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    for (const url of [(path: string) => path, (path: string) => `http://localhost:4321${path}`])
      expect(await checkImagesReachable({ url } as unknown as PluginContext)).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});

describe("findLinkedFileKeys", () => {
  it("finds the storage keys content links to, published or in a draft, with a pattern that skips other ids", async () => {
    const { db, statements, parameters } = fakeDb((statement) => {
      if (statement.includes("_emdash_collections")) return [{ slug: "posts" }];
      return [{ key: "01M4E5ZEY914E9VMSFBDN19CZC" }];
    });
    requestContext.db = db;
    expect(await findLinkedFileKeys()).toEqual(["01M4E5ZEY914E9VMSFBDN19CZC"]);
    const scan = statements.findIndex((statement) => statement.includes("regexp_matches"));
    expect(statements[scan]).toContain("t.draft_revision_id");
    const pattern = new RegExp(String(parameters[scan]!.find((value) => String(value).includes("/api/media/file/"))), "g");
    const doc = JSON.stringify({
      id: "01M34TXH0FZTQSH1FC5RFZ8XF4",
      content: [
        {
          _type: "image",
          asset: { _ref: "01KW460WQBES644ZVYAG5MR6W7" },
          linkUrl: "/_emdash/api/media/file/01M4E5ZEY914E9VMSFBDN19CZC.png",
        },
      ],
    });
    expect([...doc.matchAll(pattern)].map((match) => match[1])).toEqual(["01M4E5ZEY914E9VMSFBDN19CZC"]);
  });
});
