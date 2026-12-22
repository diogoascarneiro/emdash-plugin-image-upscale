import type { PluginContext } from "emdash";
import { runMigrations } from "emdash/db";
import { createDialect } from "emdash/db/sqlite";
import { SchemaRegistry } from "emdash";
import { crc32, deflateSync } from "node:zlib";
import { Kysely, sql, type CompiledQuery } from "kysely";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, isArchivedOriginal, MAX_TARGET_MEGAPIXELS, planUpscale, UpscaleError, UPSCALERS } from "./plan";
import { routes } from "./routes";
import {
  countLibraryImages,
  findEntryInfo,
  findLinkedFileKeys,
  findMediaUsage,
  findUnlinkedCopies,
  listLibraryImages,
  upscaleMedia,
} from "./upscale";
import {
  baseName,
  forgetSystemTableColumns,
  isArchivedOriginal as sqlIsArchivedOriginal,
  linkedFileKeysIn,
  systemTableColumns,
  ulidsIn,
} from "./sqlite";

// The same queries as on Postgres, run against a real SQLite database built by EmDash's own migrations.

const { requestContext } = vi.hoisted(() => ({ requestContext: { db: undefined as unknown } }));

vi.mock("emdash", async (importOriginal) => ({
  ...(await importOriginal<typeof import("emdash")>()),
  getRequestContext: () => requestContext,
  invalidateObjectCache: vi.fn(),
}));
vi.mock("./cloudflare-images", () => ({ upscaleWithCloudflareImages: vi.fn(async () => new ArrayBuffer(8)) }));

/** A 1×1 RGBA PNG whose pixel has this alpha. */
function onePixelPng(alpha: number): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk("IHDR", header),
      chunk("IDAT", deflateSync(Buffer.from([0, 200, 100, 50, alpha]))),
      chunk("IEND", new Uint8Array()),
    ]),
  );
}

const POSTS = [{ table: "ec_posts", columns: ["title", "content"] }];

/** A media id or file key: a 26-character ULID. */
const ulid = (n: number) => `01KWAAAAAAAAAAAAAAAAAAAA${String(n).padStart(2, "0")}`;

interface Media {
  id: string;
  filename: string;
  mimeType?: string;
  width: number | null;
  height: number | null;
  size?: number | null;
  createdAt?: string;
  status?: string;
}

async function openDb() {
  const queries: CompiledQuery[] = [];
  const db = new Kysely<unknown>({
    dialect: createDialect({ url: ":memory:" }),
    log: (event) => void queries.push(event.query),
  });
  await runMigrations(db as Parameters<typeof runMigrations>[0]);
  // Content collections the way a site gets them, so their fields are in EmDash's field table.
  const schema = new SchemaRegistry(db as ConstructorParameters<typeof SchemaRegistry>[0]);
  await schema.createCollection({ slug: "posts", label: "Posts", labelSingular: "Post" });
  await schema.createField("posts", { slug: "title", label: "Title", type: "string" });
  await schema.createField("posts", { slug: "content", label: "Content", type: "portableText" });
  await schema.createCollection({ slug: "pages", label: "Pages", labelSingular: "Page" });
  await schema.createField("pages", { slug: "body", label: "Body", type: "portableText" });
  // A reference field bound to a relation: EmDash stores its values elsewhere, so ec_posts has no column for it.
  await sql`INSERT INTO _emdash_fields (id, collection_id, slug, label, type, column_type, validation)
    SELECT 'related', id, 'related', 'Related', 'reference', 'TEXT', ${JSON.stringify({ relation: "related-posts" })}
    FROM _emdash_collections WHERE slug = 'posts'`.execute(db);
  // Fixtures add drafts in any order and some point at missing revisions.
  await sql`PRAGMA foreign_keys = OFF`.execute(db);
  requestContext.db = db;
  queries.length = 0;
  return { db, queries };
}

async function addMedia(db: Kysely<unknown>, media: Media) {
  const mimeType = media.mimeType ?? "image/jpeg";
  await sql`INSERT INTO media (id, filename, mime_type, width, height, size, storage_key, created_at, status)
    VALUES (${media.id}, ${media.filename}, ${mimeType}, ${media.width}, ${media.height}, ${media.size ?? 1000},
      ${`${media.id}.${mimeType.split("/")[1]}`}, ${media.createdAt ?? "2026-01-01T00:00:00Z"}, ${media.status ?? "ready"})`.execute(db);
}

async function indexUse(db: Kysely<unknown>, mediaId: string, source: { collection: string; slug: string; generation?: string }) {
  const sourceKey = `content:${source.collection}:${source.slug}`;
  await sql`INSERT INTO _emdash_media_usage_sources (source_key, source_type, source_variant, collection_slug, content_slug, current_generation)
    VALUES (${sourceKey}, 'content', 'current', ${source.collection}, ${source.slug}, '2')`.execute(db);
  await sql`INSERT INTO _emdash_media_usage (id, source_key, generation, field_slug, field_path, reference_type, provider_asset_id, media_id)
    VALUES (${`${sourceKey}:${mediaId}`}, ${sourceKey}, ${source.generation ?? "2"}, 'image', 'image', 'image', ${mediaId}, ${mediaId})`.execute(
    db,
  );
}

const ids = (page: { items: Array<{ id: string }> }) => page.items.map((item) => item.id).sort();

describe("library queries on SQLite", () => {
  let db: Kysely<unknown>;
  let queries: CompiledQuery[];
  const A = ulid(1); // in the usage index
  const B = ulid(2); // an SEO image
  const C = ulid(3); // linked from a published post
  const D = ulid(4); // linked only from a page's draft
  const E = ulid(5); // only in an old usage index generation
  const F = ulid(6); // named only by this plugin's own storage
  const G = ulid(7); // named by another plugin's storage
  const H = ulid(8); // nothing at all

  beforeAll(async () => {
    ({ db, queries } = await openDb());
    for (const [index, id] of [A, B, C, D, E, F, G, H].entries())
      await addMedia(db, { id, filename: `image-${index}.jpg`, width: 800, height: 600, createdAt: `2026-01-0${index + 1}T00:00:00Z` });
    await indexUse(db, A, { collection: "posts", slug: "hello-world" });
    await indexUse(db, E, { collection: "posts", slug: "old-post", generation: "1" });
    await sql`INSERT INTO _emdash_seo (collection, content_id, seo_image) VALUES ('posts', 'p1', ${JSON.stringify({ src: `/_emdash/api/media/file/${B}.jpeg` })})`.execute(
      db,
    );
    await sql`INSERT INTO ec_posts (id, slug, title, content) VALUES ('p1', 'linking-post', 'Linking post',
      ${JSON.stringify([{ markDefs: [{ href: `/_emdash/api/media/file/${C}.jpeg` }, { href: "/_emdash/api/media/file/not-a-ulid" }] }])})`.execute(
      db,
    );
    await sql`INSERT INTO revisions (id, collection, entry_id, data) VALUES ('r1', 'pages', 'pg1', ${JSON.stringify({ body: `see /_emdash/api/media/file/${D}.jpeg` })})`.execute(
      db,
    );
    await sql`INSERT INTO ec_pages (id, slug, body, draft_revision_id) VALUES ('pg1', 'about', '', 'r1')`.execute(db);
    await sql`INSERT INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('image-upscale', 'batch_results', 'x', ${JSON.stringify({ mediaId: F })})`.execute(
      db,
    );
    await sql`INSERT INTO _plugin_storage (plugin_id, collection, id, data) VALUES ('gallery', 'items', 'y', ${JSON.stringify({ image: G })})`.execute(
      db,
    );
  });

  const list = (options: Partial<Parameters<typeof listLibraryImages>[0]>) => listLibraryImages({ page: 1, perPage: 50, ...options });

  it("splits used and unused images across the usage index, other tables, links and drafts", async () => {
    expect(ids(await list({ usage: "used" }))).toEqual([A, B, C, D, G].sort());
    expect(ids(await list({ usage: "unused" }))).toEqual([E, F, H].sort());
    expect(await countLibraryImages({ usage: "unused" })).toBe(3);
  });

  it("finds the file keys content links to, published or in a draft", async () => {
    expect((await findLinkedFileKeys()).sort()).toEqual([C, D]);
  });

  it("searches filenames, the slugs of indexed content, and the slugs of entries that link to an image", async () => {
    expect(ids(await list({ search: "IMAGE-7" }))).toEqual([H]);
    await addMedia(db, { id: "emile", filename: "Émile.png", mimeType: "image/png", width: 800, height: 600 });
    expect(ids(await list({ search: "Émile" }))).toEqual(["emile"]);
    expect(ids(await list({ search: "ÉMILE.PNG" }))).toEqual(["emile"]);
    await sql`DELETE FROM media WHERE id = 'emile'`.execute(db);
    expect(ids(await list({ search: "hello" }))).toEqual([A]);
    expect(ids(await list({ search: "linking" }))).toEqual([C]);
    // Not a LIKE pattern: D1 caps those at 50 bytes, and % is a literal here.
    expect(ids(await list({ search: `${"x".repeat(60)}%` }))).toEqual([]);
  });

  it("filters by collection through the usage index and links", async () => {
    expect(ids(await list({ collection: "posts" }))).toEqual([A, C].sort());
    expect(ids(await list({ collection: "pages" }))).toEqual([D]);
    expect(ids(await list({ collection: "unknown" }))).toEqual([]);
  });

  it("filters by ids and sorts", async () => {
    expect(ids(await list({ ids: [B, H, "missing"] }))).toEqual([B, H].sort());
    expect((await list({ sort: "oldest" })).items[0]?.id).toBe(A);
    expect((await list({ sort: "newest" })).items[0]?.id).toBe(H);
  });

  it("reports where an image is used, with the entry title when the collection has one", async () => {
    expect(await findMediaUsage(C)).toEqual({ entries: [{ collection: "posts", id: "p1", title: "Linking post" }], otherReferences: [] });
    expect(await findMediaUsage(D)).toEqual({ entries: [{ collection: "pages", id: "pg1", title: null }], otherReferences: [] });
    expect(await findMediaUsage(B)).toEqual({ entries: [], otherReferences: ["SEO image"] });
    expect(await findMediaUsage(G)).toEqual({ entries: [], otherReferences: ["Another plugin's data"] });
    expect(await findMediaUsage(F)).toEqual({ entries: [], otherReferences: [] });
  });

  it("reads entry info by id", async () => {
    expect(await findEntryInfo([{ collection: "posts", id: "p1" }])).toEqual([
      { collection: "posts", id: "p1", locale: "en", translationGroup: null, slug: "linking-post", liveUrl: null },
    ]);
  });
  it("adds the public URL of a published entry", async () => {
    const outer = requestContext.db; // openDb points the request context at its own database.
    const own = (await openDb()).db;
    try {
      await sql`UPDATE _emdash_collections SET url_pattern = '/{year}/{slug}/' WHERE slug = 'posts'`.execute(own);
      await sql`INSERT INTO ec_posts (id, slug, status, published_at) VALUES ('live', 'live-post', 'published', '2026-02-03T00:00:00Z')`.execute(
        own,
      );
      expect(await findEntryInfo([{ collection: "posts", id: "live" }])).toMatchObject([{ liveUrl: "/2026/live-post/" }]);
      await sql`UPDATE _emdash_collections SET routable = 0 WHERE slug = 'posts'`.execute(own);
      expect(await findEntryInfo([{ collection: "posts", id: "live" }])).toMatchObject([{ liveUrl: null }]);
    } finally {
      requestContext.db = outer;
    }
  });

  it("has no live URL for a draft, and skips a collection that doesn't exist", async () => {
    const outer = requestContext.db;
    const own = (await openDb()).db;
    try {
      await sql`INSERT INTO ec_posts (id, slug, status) VALUES ('draft', 'draft-post', 'draft')`.execute(own);
      expect(
        await findEntryInfo([
          { collection: "posts", id: "draft" },
          { collection: "nope", id: "draft" },
        ]),
      ).toMatchObject([{ id: "draft", slug: "draft-post", liveUrl: null }]);
    } finally {
      requestContext.db = outer;
    }
  });

  it("binds the list of used ULIDs once per query, since D1 caps one value at about 2 MB", async () => {
    const start = queries.length;
    await list({ usage: "unused", search: "image" });
    const scoped = queries.slice(start).filter((query) => query.sql.includes("used_ulids"));
    expect(scoped.length).toBe(2); // the page and its count
    for (const query of scoped) {
      const lists = query.parameters.filter((value) => typeof value === "string" && value.includes(G));
      expect(lists, query.sql).toHaveLength(1);
    }
  });

  it("stays within D1's limits: 5 parts in a UNION, 100 bound values, 50-byte LIKE and GLOB patterns", () => {
    expect(queries.length).toBeGreaterThan(20);
    for (const query of queries) {
      expect(query.sql.split(/\bUNION\b/).length, query.sql).toBeLessThanOrEqual(5);
      expect(query.parameters.length, query.sql).toBeLessThanOrEqual(100);
      // Patterns are literals, short enough to check here; a bound pattern could be any length.
      expect(query.sql, query.sql).not.toMatch(/\b(LIKE|GLOB)\s+\?/i);
      for (const [, pattern] of query.sql.matchAll(/\b(?:LIKE|GLOB)\s+'([^']*)'/gi)) expect(pattern!.length).toBeLessThanOrEqual(50);
    }
  });
});

describe("candidate filter on SQLite", () => {
  it("matches planUpscale for every upscaler and target", async () => {
    const { db } = await openDb();
    const media: Media[] = [];
    const sides = [1, 90, 250, 256, 300, 480, 512, 600, 640, 700, 800, 1000, 1023, 1024, 1200, 1500, 2000, 2500, 3000, 5000];
    let n = 0;
    for (const width of sides)
      for (const height of [sides[(n * 7) % sides.length]!, sides[(n * 3 + 5) % sides.length]!, width]) {
        const mimeType = ["image/png", "image/jpeg", "image/webp", "image/gif"][n % 4]!;
        const filename = [`a${n}.jpg`, `b${n} (original).png`, `c${n} (original)`, `d${n}.x (original)`, `e${n} (original).a.b`][n % 5]!;
        media.push({ id: `m${n}`, filename, mimeType, width, height, size: n % 11 === 0 ? 50_000_000 : 1000 });
        n++;
      }
    media.push({ id: "no-size", filename: "n.png", mimeType: "image/png", width: null, height: null });
    for (const item of media) await addMedia(db, item);

    for (const upscaler of UPSCALERS)
      for (let targetMegapixels = 1; targetMegapixels <= MAX_TARGET_MEGAPIXELS; targetMegapixels++) {
        const expected = media
          .filter((item) => !isArchivedOriginal(item.filename))
          .filter((item) => planUpscale({ ...item, mimeType: item.mimeType!, size: item.size ?? null }, targetMegapixels, upscaler).upscale)
          .map((item) => item.id)
          .sort();
        const page = await listLibraryImages({ page: 1, perPage: 500, candidatesFor: { targetMegapixels, upscaler } });
        expect(ids(page), `${upscaler} at ${targetMegapixels} MP`).toEqual(expected);
      }
  });
});

describe("copies on SQLite", () => {
  it("shows the largest ready copy, and finds copies made before the plugin linked them", async () => {
    const { db } = await openDb();
    await addMedia(db, { id: "o1", filename: "photo.jpg", width: 800, height: 600 });
    await addMedia(db, { id: "c1", filename: "photo-small.webp", mimeType: "image/webp", width: 1200, height: 900 });
    await addMedia(db, { id: "c2", filename: "photo-big.webp", mimeType: "image/webp", width: 1600, height: 1200 });
    await addMedia(db, { id: "c3", filename: "photo-gone.webp", mimeType: "image/webp", width: 3200, height: 2400, status: "pending" });
    for (const copyId of ["c1", "c2", "c3"])
      await sql`INSERT INTO _plugin_storage (plugin_id, collection, id, data)
        VALUES ('image-upscale', 'upscaled_copies', ${copyId}, ${JSON.stringify({ originalId: "o1", copyId })})`.execute(db);
    const page = await listLibraryImages({ page: 1, perPage: 50, withCopyOnly: true });
    expect(page.items.map((item) => [item.id, item.copy?.id])).toEqual([["o1", "c2"]]);

    await addMedia(db, { id: "o2", filename: "sunset.png", mimeType: "image/png", width: 800, height: 600, createdAt: "2026-01-01" });
    await addMedia(db, {
      id: "u2",
      filename: "sunset-upscaled.webp",
      mimeType: "image/webp",
      width: 1600,
      height: 1200,
      createdAt: "2026-02-01",
    });
    await addMedia(db, { id: "o3", filename: "beach (original).png", mimeType: "image/png", width: 800, height: 600 });
    await addMedia(db, { id: "u3", filename: "beach (original)-upscaled.webp", mimeType: "image/webp", width: 1600, height: 1200 });
    expect(await findUnlinkedCopies()).toEqual([{ originalId: "o2", copyId: "u2" }]);
  });
});

describe("upscaleMedia swapping files in place on SQLite", () => {
  const jpeg = { id: ulid(10), filename: "photo.jpg", mimeType: "image/jpeg", width: 640, height: 480, size: 1000 };
  const original = jpeg;
  const uploadedId = ulid(11);

  async function setup(changeOriginalDuringUpscale = false, original = jpeg) {
    const { db, queries } = await openDb();
    await addMedia(db, original);
    const plan = planUpscale(original, DEFAULT_SETTINGS.targetMegapixels, DEFAULT_SETTINGS.upscaler);
    const transparentMarks = new Map<string, unknown>();
    if (!plan.upscale) throw new Error("expected an upscale plan");
    const ctx = {
      url: (path: string) => `https://blog.example.com${path}`,
      media: {
        get: vi.fn(async (id: string) => (id === original.id ? original : { id, width: plan.outputWidth, height: plan.outputHeight })),
        // One see-through pixel.
        readBytes: vi.fn(async () => ({ bytes: onePixelPng(0) })),
        upload: vi.fn(async () => {
          await addMedia(db, {
            id: uploadedId,
            filename: "photo-upscaled.webp",
            mimeType: "image/webp",
            width: plan.outputWidth,
            height: plan.outputHeight,
          });
          if (changeOriginalDuringUpscale) await sql`UPDATE media SET storage_key = 'elsewhere.jpg' WHERE id = ${original.id}`.execute(db);
          return { mediaId: uploadedId, storageKey: `${uploadedId}.webp` };
        }),
        delete: vi.fn(async () => true),
      },
      storage: {
        upscaled_copies: { put: vi.fn(), query: vi.fn(async () => ({ items: [] })) },
        transparent_images: {
          get: vi.fn(async (id: string) => transparentMarks.get(id) ?? null),
          put: vi.fn(async (id: string, value: unknown) => void transparentMarks.set(id, value)),
          delete: vi.fn(async (id: string) => transparentMarks.delete(id)),
        },
      },
      log: { info: vi.fn(), warn: vi.fn() },
    } as unknown as PluginContext;
    const rows = async () =>
      (
        await sql<{ id: string; storage_key: string; filename: string }>`SELECT id, storage_key, filename FROM media ORDER BY id`.execute(
          db,
        )
      ).rows;
    return { ctx, db, rows, queries, transparentMarks };
  }

  it("swaps the files of both rows in one statement, without a transaction", async () => {
    const { ctx, rows } = await setup();
    expect((await upscaleMedia(ctx, original.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS })).mode).toBe("replace");
    expect(await rows()).toEqual([
      { id: original.id, storage_key: `${uploadedId}.webp`, filename: "photo-upscaled.webp" },
      { id: uploadedId, storage_key: `${original.id}.jpeg`, filename: "photo (original).jpg" },
    ]);
  });

  it("moves the transparency mark to the archived original, which now has the transparent file", async () => {
    const png = { ...jpeg, filename: "logo.png", mimeType: "image/png" };
    const { ctx, transparentMarks } = await setup(false, png);
    const result = await upscaleMedia(ctx, png.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS, allowTransparent: true });
    expect(result).toMatchObject({ mode: "replace", mediaId: png.id, originalMediaId: uploadedId });
    expect([...transparentMarks.keys()]).toEqual([uploadedId]);
  });

  it("keeps the mark where it is for an opaque PNG, and for a new copy, where the original keeps its file", async () => {
    const png = { ...jpeg, filename: "logo.png", mimeType: "image/png" };
    const opaque = await setup(false, png);
    vi.mocked(opaque.ctx.media!.readBytes!).mockResolvedValue({ bytes: onePixelPng(255) } as never);
    expect((await upscaleMedia(opaque.ctx, png.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS })).mode).toBe("replace");
    expect(opaque.transparentMarks.size).toBe(0);

    const used = await setup(false, png);
    await sql`INSERT INTO ec_posts (id, slug, content) VALUES ('p1', 'p1', ${`/api/media/file/${png.id}.png`})`.execute(used.db);
    const result = await upscaleMedia(used.ctx, png.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS, allowTransparent: true });
    expect(result.mode).toBe("new");
    // Marked as transparent where it was found, and not moved off the original that still has the file.
    expect([...used.transparentMarks.keys()]).toEqual([png.id]);
  });

  it("only warns when the transparency mark can't be moved, and still finishes the upscale", async () => {
    const png = { ...jpeg, filename: "logo.png", mimeType: "image/png" };
    const { ctx, rows, transparentMarks } = await setup(false, png);
    const put = vi.mocked(ctx.storage.transparent_images!.put);
    const store = put.getMockImplementation()!;
    put.mockImplementation((async (id: string, value: unknown) => {
      if (id === uploadedId) throw new Error("storage down");
      return store(id, value as never);
    }) as never);
    const result = await upscaleMedia(ctx, png.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS, allowTransparent: true });
    expect(result).toMatchObject({ mode: "replace", mediaId: png.id, originalMediaId: uploadedId });
    expect(ctx.log.warn).toHaveBeenCalledWith("image_upscale_move_transparent_failed", {
      from: png.id,
      to: uploadedId,
      error: "storage down",
    });
    expect((await rows()).find((row) => row.id === png.id)?.storage_key).toBe(`${uploadedId}.webp`);
    expect([...transparentMarks.keys()]).toEqual([png.id]);
  });

  it("stays within the query budget for one upscale that deletes its original, as a queue item does", async () => {
    const { ctx, queries } = await setup();
    forgetSystemTableColumns();
    queries.length = 0;
    expect((await upscaleMedia(ctx, original.id, { deleteOriginal: true, settings: DEFAULT_SETTINGS })).originalDeleted).toBe(true);
    // Two usage checks (before the upscale and before the delete), the swap, and the test's own upload insert.
    expect(queries.length).toBeLessThanOrEqual(25);
  });

  it("changes neither row when the original changed during the upscale", async () => {
    const { ctx, rows } = await setup(true);
    await expect(upscaleMedia(ctx, original.id, { deleteOriginal: false, settings: DEFAULT_SETTINGS })).rejects.toBeInstanceOf(
      UpscaleError,
    );
    expect((await rows()).find((row) => row.id === original.id)?.storage_key).toBe("elsewhere.jpg");
    expect(ctx.media!.delete).toHaveBeenCalledWith(uploadedId);
  });
});

describe("filename helpers on SQLite", () => {
  const names = [
    "photo",
    "photo.jpg",
    "a.b.c.png",
    "a.",
    ".bashrc",
    ".",
    "",
    "x (original)",
    "x (original).png",
    "x.y (original)",
    "x.y (original).png",
    "x (original).a.b",
    "x (original) .png",
    "(original)",
    " (original)",
    "x (ORIGINAL).png",
    "x (original)-upscaled.webp",
    "x [a] (original)",
    "x * (original).png",
    "x ? (original)",
    "[x] (original).jpg",
    "x(original).png",
    "x  (original)",
  ];

  it("baseName and isArchivedOriginal match the JS versions", async () => {
    const { db } = await openDb();
    for (const name of names) {
      const { rows } = await sql<{ base: string; archived: number }>`
        SELECT ${baseName(sql.lit(name))} AS base, ${sqlIsArchivedOriginal(sql.lit(name))} AS archived`.execute(db);
      expect({ name, base: rows[0]!.base, archived: Boolean(rows[0]!.archived) }).toEqual({
        name,
        base: name.replace(/\.[^.]*$/, ""),
        archived: isArchivedOriginal(name),
      });
    }
  });

  // plan.ts needs one or more characters after the dot, but baseName strips an empty extension too.
  it("treats a trailing dot after (original) like the JS version", async () => {
    const { db } = await openDb();
    const name = "x (original).";
    const { rows } = await sql<{ archived: number }>`SELECT ${sqlIsArchivedOriginal(sql.lit(name))} AS archived`.execute(db);
    expect(Boolean(rows[0]!.archived)).toBe(isArchivedOriginal(name));
  });
});

describe("link and ULID scans on SQLite", () => {
  const key = (n: number) => ulid(n);
  const addPost = (db: Kysely<unknown>, id: string, content: string, draftRevisionId: string | null = null) =>
    sql`INSERT INTO ec_posts (id, slug, content, draft_revision_id) VALUES (${id}, ${id}, ${content}, ${draftRevisionId})`.execute(db);

  it("finds every link in a document, and skips short, lowercase or doubled ones", async () => {
    const { db } = await openDb();
    await addPost(
      db,
      "p1",
      [
        `/api/media/file/${key(1)}.jpg and /api/media/file/${key(2)}.png`,
        `/api/media/file//api/media/file/${key(3)}.jpg`,
        `/api/media/file/${key(4)}EXTRA`, // the key is the first 26 characters
        `/api/media/file/${key(5).slice(0, 25)}`, // 25 characters
        `/api/media/file/${key(6).toLowerCase()}`,
        `/api/media/file/${key(1)}`, // a repeat
        "ends with a link to /api/media/file/01KW",
      ].join(" "),
    );
    expect((await linkedFileKeysIn(db, POSTS, sql`TRUE`)).sort()).toEqual([key(1), key(2), key(3), key(4)]);
  });

  it("reads links from entries without a draft revision, and from drafts", async () => {
    const { db } = await openDb();
    await addPost(db, "published", `/api/media/file/${key(1)}.jpg`);
    await addPost(db, "with-draft", "nothing", "r1");
    await sql`INSERT INTO revisions (id, collection, entry_id, data) VALUES ('r1', 'posts', 'with-draft', ${`{"body":"/api/media/file/${key(2)}.jpg"}`})`.execute(
      db,
    );
    await addPost(db, "dangling", "nothing", "gone");
    expect((await linkedFileKeysIn(db, POSTS, sql`TRUE`)).sort()).toEqual([key(1), key(2)]);
    expect(await linkedFileKeysIn(db, POSTS, sql`t.id = 'dangling'`)).toEqual([]);
  });

  it("fails for a table that doesn't exist, instead of reading it as using nothing", async () => {
    const { db } = await openDb();
    await expect(ulidsIn(db, [["missing_table", sql`TRUE`]])).rejects.toThrow("Table missing_table not found");
  });
});

describe("scans across more than five collections on SQLite", () => {
  const EXTRA = ["c3", "c4", "c5", "c6", "c7", "c8"];
  const ALL = ["posts", "pages", ...EXTRA];
  const field = (slug: string) => (slug === "posts" ? "content" : "body");
  const link = (key: string) => `see /api/media/file/${key}.jpeg`;

  async function eightCollections() {
    const { db, queries } = await openDb();
    const schema = new SchemaRegistry(db as ConstructorParameters<typeof SchemaRegistry>[0]);
    for (const slug of EXTRA) {
      await schema.createCollection({ slug, label: slug, labelSingular: slug });
      await schema.createField(slug, { slug: "body", label: "Body", type: "portableText" });
    }
    queries.length = 0;
    return { db, queries };
  }

  /** An entry whose published text is `published` and whose draft, when given, is a revision with `draft`. */
  async function addEntry(db: Kysely<unknown>, slug: string, id: string, published: string, draft?: string) {
    const revisionId = draft === undefined ? null : `r-${slug}-${id}`;
    if (revisionId)
      await sql`INSERT INTO revisions (id, collection, entry_id, data) VALUES (${revisionId}, ${slug}, ${id}, ${JSON.stringify({ [field(slug)]: draft })})`.execute(
        db,
      );
    await sql`INSERT INTO ${sql.table(`ec_${slug}`)} (id, slug, ${sql.ref(field(slug))}, draft_revision_id) VALUES (${id}, ${id}, ${published}, ${revisionId})`.execute(
      db,
    );
  }

  it("counts a draft-only link in every collection as used, in two queries for eight collections", async () => {
    const { db, queries } = await eightCollections();
    for (const [index, slug] of ALL.entries()) await addEntry(db, slug, `e-${slug}`, "nothing", link(ulid(index + 1)));
    expect((await findLinkedFileKeys()).sort()).toEqual(ALL.map((_, index) => ulid(index + 1)));
    expect(queries.filter((query) => query.sql.includes("WITH RECURSIVE docs"))).toHaveLength(2);
  });

  it("reads both the published link and the draft link of one entry, and a key linked twice once", async () => {
    const { db } = await eightCollections();
    await addEntry(db, "c8", "both", link(ulid(1)), link(ulid(2)));
    await addEntry(db, "c7", "same", link(ulid(1)), link(ulid(1)));
    expect((await findLinkedFileKeys()).sort()).toEqual([ulid(1), ulid(2)]);
    const tables = ALL.map((slug) => ({ table: `ec_${slug}`, columns: [field(slug)] }));
    expect(await linkedFileKeysIn(db, tables, sql`t.id = 'both'`).then((keys) => keys.sort())).toEqual([ulid(1), ulid(2)]);
    expect(await linkedFileKeysIn(db, tables, sql`t.id = 'nothing'`)).toEqual([]);
    expect(await linkedFileKeysIn(db, [], sql`TRUE`)).toEqual([]);
  });

  it("finds entries in every collection, each limited on its own", async () => {
    const { db, queries } = await eightCollections();
    const media = ulid(1);
    await addMedia(db, { id: media, filename: "a.jpg", width: 800, height: 600 });
    for (const slug of ALL) {
      await addEntry(db, slug, `${slug}-1`, link(media));
      await addEntry(db, slug, `${slug}-2`, "nothing", link(media));
      await addEntry(db, slug, `${slug}-3`, link(media));
    }
    queries.length = 0;
    const { entries } = await findMediaUsage(media, { entriesPerCollection: 2 });
    expect(entries.filter((entry) => entry.collection === "c8")).toHaveLength(2);
    for (const slug of ALL) expect(entries.filter((entry) => entry.collection === slug)).toHaveLength(2);
    expect(entries).toHaveLength(ALL.length * 2);
    // Eight collections are two queries of at most five, not one per collection.
    expect(queries.filter((query) => query.sql.includes('FROM "ec_'))).toHaveLength(2);

    const draftOnly = ulid(2);
    await addMedia(db, { id: draftOnly, filename: "b.jpg", width: 800, height: 600 });
    await addEntry(db, "c6", "late", "nothing", link(draftOnly));
    expect((await findMediaUsage(draftOnly)).entries).toEqual([{ collection: "c6", id: "late", title: null }]);
  });
});

describe("EmDash table columns on SQLite", () => {
  const TABLES = ["media", "revisions", "_emdash_seo", "_emdash_bylines", "_emdash_sections", "_emdash_widgets"];

  it("reads them once per isolate, five tables to a query", async () => {
    const { db, queries } = await openDb();
    forgetSystemTableColumns();
    const first = await systemTableColumns(db, TABLES);
    expect(first.every((columns) => columns.length > 0)).toBe(true);
    expect(first[0]).toContain("storage_key");
    expect(queries.filter((query) => query.sql.includes("pragma_table_info"))).toHaveLength(2);
    queries.length = 0;
    expect(await systemTableColumns(db, TABLES.slice(0, 3))).toEqual(first.slice(0, 3));
    expect(queries).toHaveLength(0);
  });

  it("throws for a table that doesn't exist, and doesn't remember it", async () => {
    const { db } = await openDb();
    forgetSystemTableColumns();
    await expect(systemTableColumns(db, ["media", "missing_table"])).rejects.toThrow("Table missing_table not found");
    await expect(systemTableColumns(db, ["missing_table"])).rejects.toThrow("Table missing_table not found");
    await expect(systemTableColumns(db, ["media"])).resolves.toHaveLength(1);
  });
});

describe("library search on SQLite", () => {
  it("ignores case and treats % and _ literally", async () => {
    const { db } = await openDb();
    const [a, b, c] = [ulid(1), ulid(2), ulid(3)];
    await addMedia(db, { id: a, filename: "100%_done.JPG", width: 800, height: 600 });
    await addMedia(db, { id: b, filename: "100xxdone.jpg", width: 800, height: 600 });
    await addMedia(db, { id: c, filename: "Sunset.jpg", width: 800, height: 600 });
    const search = async (term: string) => ids(await listLibraryImages({ page: 1, perPage: 50, search: term }));
    expect(await search("SUNSET")).toEqual([c]);
    expect(await search("%_")).toEqual([a]);
    expect(await search("100_")).toEqual([]);
    expect(await search("100%")).toEqual([a]);
    expect(await search("done.jpg")).toEqual([a, b].sort());
  });
});

describe("unlinked copies on SQLite", () => {
  const webp = { mimeType: "image/webp", width: 1600, height: 1200 };

  it("only pairs the lowercase -upscaled suffix, like Postgres", async () => {
    const { db } = await openDb();
    await addMedia(db, { id: "o1", filename: "sunset.png", mimeType: "image/png", width: 800, height: 600 });
    await addMedia(db, { id: "c1", filename: "sunset-UPSCALED.webp", ...webp });
    await addMedia(db, { id: "o2", filename: "beach-UPSCALED.png", mimeType: "image/png", width: 800, height: 600 });
    await addMedia(db, { id: "c2", filename: "beach-UPSCALED-upscaled.webp", ...webp });
    await addMedia(db, { id: "o3", filename: "dune-upscaled.png", mimeType: "image/png", width: 800, height: 600 });
    await addMedia(db, { id: "c3", filename: "dune-upscaled-upscaled.webp", ...webp });
    expect(await findUnlinkedCopies()).toEqual([{ originalId: "o2", copyId: "c2" }]);
  });

  it("skips a copy created before its original", async () => {
    const { db } = await openDb();
    await addMedia(db, { id: "o1", filename: "sunset.png", mimeType: "image/png", width: 800, height: 600, createdAt: "2026-02-01" });
    await addMedia(db, { id: "c1", filename: "sunset-upscaled.webp", ...webp, createdAt: "2026-01-01" });
    await addMedia(db, { id: "o2", filename: "beach.png", mimeType: "image/png", width: 800, height: 600, createdAt: "2026-02-01" });
    await addMedia(db, { id: "c2", filename: "beach-upscaled.webp", ...webp, createdAt: "2026-02-01" });
    expect(await findUnlinkedCopies()).toEqual([{ originalId: "o2", copyId: "c2" }]);
  });
});

describe("database queries per request on SQLite", () => {
  // D1 Free allows 50 queries per Worker invocation, EmDash's own (session, settings, media API) included,
  // so the plugin keeps to half of that.
  const PLUGIN_QUERY_BUDGET = 25;

  async function siteWithCompleteUsageIndex() {
    const { db, queries } = await openDb();
    // Collections and tables a real site has more of: each one costs a query in some scans.
    const schema = new SchemaRegistry(db as ConstructorParameters<typeof SchemaRegistry>[0]);
    for (const slug of ["news", "events", "docs", "faq", "jobs"]) {
      await schema.createCollection({ slug, label: slug, labelSingular: slug });
      await schema.createField(slug, { slug: "body", label: "Body", type: "portableText" });
    }
    for (const slug of ["posts", "pages", "news", "events", "docs", "faq", "jobs"])
      await sql`INSERT INTO _emdash_media_usage_index_status (adapter_id, scope_type, scope_key, status, schema_version)
        VALUES ('content-media', 'collection', ${slug}, 'complete', 2)
        ON CONFLICT (adapter_id, scope_type, scope_key) DO UPDATE SET status = 'complete', schema_version = 2, reconciliation_required = 0`.execute(
        db,
      );
    await addMedia(db, { id: ulid(1), filename: "a.jpg", width: 800, height: 600 });
    await addMedia(db, { id: ulid(2), filename: "b.jpg", width: 800, height: 600 });
    // In the 7th collection, past the first query's five.
    await sql`INSERT INTO ec_jobs (id, slug, body) VALUES ('j1', 'hiring', ${`see /_emdash/api/media/file/${ulid(1)}.jpeg`})`.execute(db);
    queries.length = 0;
    return { db, queries };
  }

  const context = (input: unknown) =>
    ({
      input,
      settings: { get: vi.fn(async () => null) },
      kv: { get: vi.fn(async () => null) },
      log: { error: vi.fn(), info: vi.fn(), warn: vi.fn() },
    }) as unknown as Parameters<(typeof routes)["usage"]["handler"]>[0];

  it("stays within budget for the Cleanup counts, a usage-filtered library page and an image's usage", async () => {
    const { queries } = await siteWithCompleteUsageIndex();
    // Each is measured as the first request in a fresh isolate, before EmDash's table columns are cached.
    const cold = forgetSystemTableColumns;
    const counted = async (run: () => Promise<unknown>) => {
      cold();
      queries.length = 0;
      await run();
      return queries.length;
    };
    let summaryResult: unknown;
    const summary = await counted(async () => {
      summaryResult = await routes["cleanup/summary"]!.handler(context({}));
    });
    expect(summaryResult).toMatchObject({ counts: { unused: 1 } });
    let unused: unknown;
    const library = await counted(async () => {
      unused = await routes.library!.handler(context({ filter: "unused", search: ".jpg", sort: "newest" }));
    });
    expect((unused as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([ulid(2)]);
    // Search, a collection and a usage filter at once: the most scans one library page makes.
    const busiestLibrary = await counted(() =>
      routes.library!.handler(context({ filter: "used-with-copy", collection: "jobs", search: "hiring", sort: "newest" })),
    );
    expect(busiestLibrary).toBeLessThanOrEqual(PLUGIN_QUERY_BUDGET);
    const usage = await counted(() => routes.usage!.handler(context({ mediaId: ulid(1), includeContent: true })));
    expect({ summary, library, usage }).toEqual({
      summary: expect.any(Number),
      library: expect.any(Number),
      usage: expect.any(Number),
    });
    console.log({ summary, library, usage });
    for (const count of [summary, library, usage]) expect(count).toBeLessThanOrEqual(PLUGIN_QUERY_BUDGET);
  });
});
