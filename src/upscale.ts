import { CacheNamespace, getI18nConfig, getRequestContext, invalidateObjectCache, type PluginContext } from "emdash";
import { PostgresAdapter, sql, type Kysely, type RawBuilder } from "kysely";
import { upscaleWithCloudflareImages } from "./cloudflare-images";
import { COPIES_COLLECTION, findCopies, forgetMedia, recordCopy } from "./copies";
import {
  hasTransparency,
  isKnownTransparent,
  mightHaveTransparency,
  moveTransparentMark,
  rememberTransparent,
  TRANSPARENT_COLLECTION,
} from "./transparency";
import { isAiBinding, runUpscaleModel, type AiBinding } from "./model";
import { runWithConcurrency } from "./pool";
import { liveUrl } from "./live-url";
import * as sqlite from "./sqlite";
import {
  archivedOriginalFilename,
  effectiveOutputFormat,
  isExpectedOutput,
  MAX_INPUT_BYTES,
  UPSCALER_INFO,
  MAX_ASPECT_DRIFT,
  MAX_SCALE,
  MIN_OUTPUT_AREA_RATIO,
  MIN_SCALE,
  OUTPUT_MIME_TYPES,
  outputFilename,
  planUpscale,
  SKIP_REASON_LABELS,
  TRANSPARENT_IMAGE_MESSAGE,
  UpscaleError,
  type ModelUpscaler,
  type Upscaler,
  type UpscaleMode,
  type UpscaleSettings,
} from "./plan";

// Plugins get no official DB handle; the request/cron context carries the scoped database connection.
// Everything that touches it depends on EmDash internals (media, ec_*, revisions tables).
function getDb(): Kysely<unknown> {
  const db = getRequestContext()?.db;
  if (!isKysely(db)) throw new Error("No EmDash database in the current request context");
  return db;
}

/** EmDash's own check: Postgres when the adapter is Kysely's PostgresAdapter, otherwise SQLite or D1. */
function isPostgres(db: Kysely<unknown>): boolean {
  const adapter: unknown = db.getExecutor().adapter;
  if (adapter instanceof PostgresAdapter) return true;
  for (let proto = Object.getPrototypeOf(adapter); proto; proto = Object.getPrototypeOf(proto))
    if (proto.constructor?.name === "PostgresAdapter") return true;
  return false;
}

function isKysely(value: unknown): value is Kysely<unknown> {
  return typeof value === "object" && value !== null && "executeQuery" in value && typeof value.executeQuery === "function";
}

export const AI_BINDING_MISSING =
  'This upscaler runs on Workers AI and needs its binding: add "ai": { "binding": "AI" } to the wrangler config.';

async function readAiBinding(): Promise<unknown> {
  const { env } = await import("cloudflare:workers");
  // The generated Env type predates the AI binding.
  return Reflect.get(env, "AI");
}

export async function hasAiBinding(): Promise<boolean> {
  return isAiBinding(await readAiBinding());
}

async function getAi(): Promise<AiBinding> {
  const ai = await readAiBinding();
  if (!isAiBinding(ai)) throw new UpscaleError(AI_BINDING_MISSING);
  return ai;
}

function describeCause(cause: unknown): string {
  try {
    return JSON.stringify(cause) ?? String(cause);
  } catch {
    return String(cause);
  }
}

export function errorFields(error: unknown): { error: string; stack?: string; cause?: string } {
  if (!(error instanceof Error)) return { error: String(error) };
  const { cause } = error;
  return {
    error: error.message,
    stack: error.stack,
    ...(cause === undefined ? {} : { cause: cause instanceof Error ? (cause.stack ?? cause.message) : describeCause(cause) }),
  };
}

type MediaWriteAccess = ReturnType<typeof requireMediaWrite>;

function requireMediaWrite(ctx: PluginContext) {
  const media = ctx.media;
  if (!media?.readBytes || !media.upload || !media.delete)
    throw new Error("image-upscale needs media:read, media:bytes:read and media:write");
  return { ...media, readBytes: media.readBytes, upload: media.upload, delete: media.delete };
}

async function getStorageKey(db: Kysely<unknown>, mediaId: string): Promise<string | null> {
  const { rows } = await sql<{ storage_key: string }>`SELECT storage_key FROM media WHERE id = ${mediaId}`.execute(db);
  return rows[0]?.storage_key ?? null;
}

function mediaFileUrl(storageKey: string): string {
  return `/_emdash/api/media/file/${storageKey}`;
}

export class MediaInUseError extends UpscaleError {}
export class UpscaledCopyExistsError extends UpscaleError {}
export class TransparentImageError extends UpscaleError {}

/** What the admin needs to show and link one media item. */
export interface MediaPreview {
  id: string;
  filename: string;
  fileUrl: string;
  mimeType: string;
  width: number | null;
  height: number | null;
}

export interface LibraryImage {
  id: string;
  filename: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  size: number | null;
  createdAt: string;
  fileUrl: string;
  /** The largest upscaled copy made from this image, if it still exists. */
  copy: MediaPreview | null;
  transparent: boolean;
}

export interface LibraryPage {
  items: LibraryImage[];
  total: number;
}

export type LibrarySort = "newest" | "oldest" | "smallest";

export interface LibraryQuery {
  page: number;
  perPage: number;
  /** Matches the filename, or the slug of content that uses the image. */
  search?: string;
  /** Only images this collection's entries use or link to; ignored by the unused views. */
  collection?: string;
  /** Only these media items. */
  ids?: readonly string[];
  /** Only images planUpscale would upscale at this target with this upscaler. */
  candidatesFor?: { targetMegapixels: number; upscaler: Upscaler };
  /** Only images nothing uses, or only images something uses, per EmDash's media usage index and the other tables the plugin scans. */
  usage?: "unused" | "used";
  /** Only images with an upscaled copy. */
  withCopyOnly?: boolean;
  /** findUsageInputs(), when the caller already has it; usage filters look it up otherwise. */
  usageInputs?: UsageInputs;
  sort?: LibrarySort;
}

const LIBRARY_ORDER: Record<LibrarySort, RawBuilder<unknown>> = {
  newest: sql`created_at DESC, id DESC`,
  oldest: sql`created_at ASC, id ASC`,
  smallest: sql`width::float8 * height ASC NULLS LAST, id ASC`,
};
const SQLITE_LIBRARY_ORDER: Record<LibrarySort, RawBuilder<unknown>> = {
  ...LIBRARY_ORDER,
  smallest: sql`CAST(width AS REAL) * height ASC NULLS LAST, id ASC`,
};

/**
 * The same checks as planUpscale, in SQL, so page counts only include images that can be upscaled.
 * NULLIF guards the divisions because Postgres may evaluate them before the width/height checks.
 */
// Mirrors planUpscale's target rounding.
function upscaleCandidateFilter({ targetMegapixels, upscaler }: { targetMegapixels: number; upscaler: Upscaler }): RawBuilder<unknown> {
  const pixels = sql`(width::float8 * height)`;
  const wholeMegapixels = sql`floor(least(${targetMegapixels}::float8, ${pixels} * ${MAX_SCALE ** 2} / 1000000))`;
  const info = UPSCALER_INFO[upscaler];
  const bySide = sql`(${pixels} * power(${info.maxOutputSide}::float8 / NULLIF(greatest(width, height), 0), 2) / 1000000)`;
  const reachableMegapixels =
    info.sizing === "fixed"
      ? sql`least(${pixels} * ${MAX_SCALE ** 2} / 1000000, ${bySide})`
      : info.sizing === "exact"
        ? sql`least(${wholeMegapixels}, ${bySide})`
        : sql`floor(least(${wholeMegapixels}, ${bySide}))`;
  return sql`AND mime_type = ANY(${[...info.inputTypes]}::text[]) AND width > 0 AND height > 0
    AND (size IS NULL OR size <= ${MAX_INPUT_BYTES})
    AND ${pixels} < ${targetMegapixels * 1_000_000}
    AND ${reachableMegapixels} >= 1
    AND ${reachableMegapixels} * 1000000 / NULLIF(${pixels}, 0) >= ${MIN_SCALE ** 2}
    AND filename !~ ${ARCHIVED_ORIGINAL_SQL_PATTERN}`;
}

// Mirrors isArchivedOriginal: kept originals are below target by definition, so they'd crowd the candidate list.
const ARCHIVED_ORIGINAL_SQL_PATTERN = " \\(original\\)(\\.[^.]+)?$";

// The plugin's own storage table, joined so the library can filter and sort on copies in SQL.
const PLUGIN_ID = "image-upscale";
const IS_TRANSPARENT = sql`EXISTS (
    SELECT 1 FROM _plugin_storage t
    WHERE t.plugin_id = ${PLUGIN_ID} AND t.collection = ${TRANSPARENT_COLLECTION} AND t.id = media.id
  )`;

const LARGEST_COPY_JOIN = sql`LEFT JOIN LATERAL (
    SELECT c.id AS copy_id, c.filename AS copy_filename, c.mime_type AS copy_mime_type,
      c.width AS copy_width, c.height AS copy_height, c.storage_key AS copy_storage_key
    FROM _plugin_storage p JOIN media c ON c.id = (p.data::jsonb ->> 'copyId')
    WHERE p.plugin_id = ${PLUGIN_ID} AND p.collection = ${COPIES_COLLECTION}
      AND (p.data::jsonb ->> 'originalId') = media.id AND c.status = 'ready'
    ORDER BY c.width::float8 * c.height DESC NULLS LAST
    LIMIT 1
  ) copy ON true`;

// SQLite has no LATERAL, so every copy is ranked per original and the largest joined.
const SQLITE_LARGEST_COPY_JOIN = sql`LEFT JOIN (
    SELECT json_extract(p.data, '$.originalId') AS copy_original_id, c.id AS copy_id, c.filename AS copy_filename,
      c.mime_type AS copy_mime_type, c.width AS copy_width, c.height AS copy_height, c.storage_key AS copy_storage_key,
      ROW_NUMBER() OVER (PARTITION BY json_extract(p.data, '$.originalId') ORDER BY CAST(c.width AS REAL) * c.height DESC NULLS LAST) AS copy_rank
    FROM _plugin_storage p JOIN media c ON c.id = json_extract(p.data, '$.copyId')
    WHERE p.plugin_id = ${PLUGIN_ID} AND p.collection = ${COPIES_COLLECTION} AND c.status = 'ready'
  ) copy ON copy.copy_original_id = media.id AND copy.copy_rank = 1`;

// Media ids and storage keys start with a 26-character ULID, which is what these tables store or embed in URLs.
const ULID_PATTERN = "[0-9A-HJKMNP-TV-Z]{26}";

/** Media ids current content uses, per EmDash's usage index, from the sources matching `where`. */
function indexedUses(where: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`SELECT u.media_id FROM _emdash_media_usage u
      JOIN _emdash_media_usage_sources s ON s.source_key = u.source_key AND s.current_generation = u.generation
      WHERE u.media_id IS NOT NULL AND ${where}`;
}

/** Ids of the media whose file key (the storage key's ULID) is one of `keys`, a query returning `key`. */
function mediaWithKeyIn(keys: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`SELECT m.id FROM media m JOIN (${keys}) k ON k.key = left(m.storage_key, 26)`;
}

/**
 * Ids of every media item something uses. Content comes from EmDash's usage index (current generation
 * of each source, trashed entries included, like the full scan), plus files content links to. The other
 * tables aren't indexed, so their ULIDs are matched against both media ids and file keys.
 */
function usedMediaIds(linkedFileKeys: readonly string[]): RawBuilder<unknown> {
  const otherDocuments = sql.join(
    OTHER_REFERENCE_TABLES.map(([table, , where]) => sql`SELECT row_to_json(t)::text AS doc FROM ${otherTableRows(table, where)}`),
    sql` UNION ALL `,
  );
  const otherTokens = sql`SELECT token[1] AS key FROM (${otherDocuments}) d, regexp_matches(d.doc, ${ULID_PATTERN}, 'g') AS token`;
  return sql`${indexedUses(sql`TRUE`)}
    UNION ALL SELECT m.id FROM media m JOIN (${otherTokens}) o ON o.key = m.id
    UNION ALL ${mediaWithKeyIn(otherTokens)}
    UNION ALL ${mediaWithKeyIn(sql`SELECT unnest(${[...linkedFileKeys]}::text[]) AS key`)}`;
}

/**
 * Each filter is one EXISTS or NOT EXISTS over a set of ids, ANDed at the top: then Postgres joins once.
 * Under OR, or as NOT IN, it re-runs the subquery (a content or table scan) per image: minutes on a large site.
 */
function idIn(ids: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`EXISTS (SELECT 1 FROM (${ids}) found(id) WHERE found.id = media.id)`;
}

/**
 * Storage keys of media files that content links to by URL, such as an image whose click-through link opens
 * another file. EmDash's usage index only tracks the images content shows. One scan of every content table.
 */
export async function findLinkedFileKeys(): Promise<string[]> {
  const db = getDb();
  if (!isPostgres(db)) {
    const [collections, columns] = await Promise.all([contentCollectionSlugs(db), sqlite.contentColumns(db)]);
    return sqliteLinkedFileKeys(db, columns, collections, sql`TRUE`);
  }
  const { rows } = await sql<{ key: string }>`
    SELECT DISTINCT key FROM (${linkedKeysIn(await contentCollectionSlugs(db), sql`TRUE`)}) linked`.execute(db);
  return rows.map((row) => row.key);
}

/**
 * The storage-key ULIDs that entries of `collections` matching `where` (on `t`) link to by URL. Drafts too:
 * an image linked only from an unpublished draft is still in use. The slugs must be known collections.
 */
function linkedKeysIn(collections: readonly string[], where: RawBuilder<unknown>): RawBuilder<unknown> {
  if (collections.length === 0) return sql`SELECT NULL::text AS key WHERE FALSE`;
  const documents = sql.join(
    collections.map(
      (slug) => sql`SELECT row_to_json(t)::text AS doc FROM ${sql.table(`ec_${slug}`)} t WHERE ${where}
        UNION ALL SELECT r.data FROM ${sql.table(`ec_${slug}`)} t JOIN revisions r ON r.id = t.draft_revision_id WHERE ${where}`,
    ),
    sql` UNION ALL `,
  );
  return sql`SELECT token[1] AS key FROM (${documents}) d, regexp_matches(d.doc, ${`/api/media/file/(${ULID_PATTERN})`}, 'g') AS token`;
}

/** findLinkedFileKeys for SQLite: five collections per query, D1's UNION limit. */
async function sqliteLinkedFileKeys(
  db: Kysely<unknown>,
  columns: ReadonlyMap<string, readonly string[]>,
  collections: readonly string[],
  where: RawBuilder<unknown>,
): Promise<string[]> {
  if (collections.length === 0) return [];
  return sqlite.linkedFileKeysIn(
    db,
    collections.map((slug) => ({ table: `ec_${slug}`, columns: columns.get(slug) ?? [] })),
    where,
  );
}

/** The ULIDs in the tables outside content that can name an image; SQLite's part of usedMediaIds. */
function sqliteOtherTableUlids(db: Kysely<unknown>): Promise<string[]> {
  return sqlite.ulidsIn(
    db,
    OTHER_REFERENCE_TABLES.map(([table, , where]) => [table, where ?? sql`TRUE`] as const),
  );
}

/** What the usage filters read besides the media table; look it up once for several counts. */
export interface UsageInputs {
  linkedFileKeys: readonly string[];
  /** SQLite only: the ULIDs in the tables outside content. Postgres matches those in SQL. */
  otherUlids: readonly string[];
}

export async function findUsageInputs(): Promise<UsageInputs> {
  const db = getDb();
  const [linkedFileKeys, otherUlids] = await Promise.all([findLinkedFileKeys(), isPostgres(db) ? [] : sqliteOtherTableUlids(db)]);
  return { linkedFileKeys, otherUlids };
}

export interface SiteInfo {
  /** The site's default locale; translations are grouped under the entry in it. */
  defaultLocale: string | null;
  collections: Array<{ slug: string; label: string; labelSingular: string | null }>;
}

export async function readSiteInfo(): Promise<SiteInfo> {
  const { rows } = await sql<{ slug: string; label: string | null; label_singular: string | null }>`
    SELECT slug, label, label_singular FROM _emdash_collections ORDER BY slug`.execute(getDb());
  return {
    defaultLocale: getI18nConfig()?.defaultLocale ?? null,
    collections: rows
      .filter((row) => COLLECTION_SLUG_PATTERN.test(row.slug))
      .map((row) => ({ slug: row.slug, label: row.label ?? row.slug, labelSingular: row.label_singular })),
  };
}

export interface EntryInfo {
  collection: string;
  id: string;
  locale: string | null;
  /** Shared by the translations of one entry. */
  translationGroup: string | null;
  slug: string | null;
  /** The published page's path; null when the entry isn't live. */
  liveUrl: string | null;
}

/** Locale, translation group, slug and live URL of content entries, for listing them in the admin. */
export async function findEntryInfo(entries: ReadonlyArray<{ collection: string; id: string }>): Promise<EntryInfo[]> {
  const db = getDb();
  const { rows: collections } = await sql<{ slug: string; url_pattern: string | null; routable: number }>`
    SELECT slug, url_pattern, routable FROM _emdash_collections`.execute(db);
  const known = new Map(collections.filter(({ slug }) => COLLECTION_SLUG_PATTERN.test(slug)).map((row) => [row.slug, row]));
  const i18n = getI18nConfig() ?? null;
  const byCollection = new Map<string, string[]>();
  for (const { collection, id } of entries)
    if (known.has(collection)) byCollection.set(collection, [...(byCollection.get(collection) ?? []), id]);
  const found: EntryInfo[] = [];
  for (const [collection, ids] of byCollection) {
    const idMatches = isPostgres(db) ? sql`id = ANY(${ids}::text[])` : sql`id IN ${sqlite.jsonValues(ids)}`;
    const { rows } = await sql<{
      id: string;
      locale: string | null;
      translation_group: string | null;
      slug: string | null;
      status: string | null;
      published_at: string | Date | null;
    }>`
      SELECT id, locale, translation_group, slug, status, published_at FROM ${sql.table(`ec_${collection}`)} WHERE ${idMatches}`.execute(
      db,
    );
    for (const { id, locale, translation_group: translationGroup, slug, status, published_at: publishedAt } of rows)
      found.push({
        collection,
        id,
        locale,
        translationGroup,
        slug,
        liveUrl: known.get(collection)?.routable
          ? liveUrl({ collection, id, slug, locale, status, publishedAt }, known.get(collection)?.url_pattern ?? null, i18n)
          : null,
      });
  }
  return found;
}

async function contentCollectionSlugs(db: Kysely<unknown>): Promise<string[]> {
  const { rows } = await sql<{ slug: string }>`SELECT slug FROM _emdash_collections`.execute(db);
  return rows.map(({ slug }) => slug).filter((slug) => COLLECTION_SLUG_PATTERN.test(slug));
}

interface ScopeInputs {
  linkedFileKeys: readonly string[];
  /** Known content collections, for finding what entries link to; empty unless searching or filtering by one. */
  collections: readonly string[];
  /** On SQLite, the id sets Postgres finds in subqueries, looked up beforehand. */
  sqlite: SqliteScopeInputs | null;
}

interface SqliteScopeInputs {
  /** ULIDs in the tables outside content, when filtering by usage. */
  otherUlids: readonly string[];
  /** File keys linked from entries whose slug matches the search. */
  searchLinkedKeys: readonly string[];
  /** File keys linked from the filtered collection's entries. */
  collectionLinkedKeys: readonly string[];
}

/**
 * The FROM and WHERE shared by the library page and its counts. ctx.media.list() is cursor-only with
 * no size filter or search, so numbered pages and the filters read the media table directly.
 */
function libraryScope(options: Omit<LibraryQuery, "page" | "perPage" | "sort">, inputs: ScopeInputs) {
  if (inputs.sqlite) return sqliteLibraryScope(options, inputs.linkedFileKeys, inputs.sqlite);
  const { linkedFileKeys, collections } = inputs;
  const candidates = options.candidatesFor ? upscaleCandidateFilter(options.candidatesFor) : sql``;
  const pattern = options.search ? likePattern(options.search) : "";
  // A file key is its storage key's ULID; content that only links to a file isn't in EmDash's usage index.
  const search = options.search
    ? sql`AND ${idIn(sql`SELECT m.id FROM media m WHERE m.filename ILIKE ${pattern} ESCAPE '\\'
        UNION ALL ${indexedUses(sql`s.content_slug ILIKE ${pattern} ESCAPE '\\'`)}
        UNION ALL ${mediaWithKeyIn(linkedKeysIn(collections, sql`t.slug ILIKE ${pattern} ESCAPE '\\'`))}`)}`
    : sql``;
  // Unused images have no content to belong to, so the unused views ignore the collection.
  const known = options.collection && collections.includes(options.collection) ? [options.collection] : [];
  const collection =
    options.collection && options.usage !== "unused"
      ? sql`AND ${idIn(sql`${indexedUses(sql`s.collection_slug = ${options.collection}`)}
          UNION ALL ${mediaWithKeyIn(linkedKeysIn(known, sql`TRUE`))}`)}`
      : sql``;
  const ids = options.ids ? sql`AND media.id = ANY(${[...options.ids]}::text[])` : sql``;
  const usage =
    options.usage === "unused"
      ? sql`AND NOT ${idIn(usedMediaIds(linkedFileKeys))}`
      : options.usage === "used"
        ? sql`AND ${idIn(usedMediaIds(linkedFileKeys))}`
        : sql``;
  const withCopy = options.withCopyOnly ? sql`AND copy.copy_id IS NOT NULL` : sql``;
  return {
    with: sql``,
    from: sql`FROM media ${LARGEST_COPY_JOIN}`,
    where: sql`WHERE status = 'ready' AND mime_type LIKE 'image/%' ${candidates} ${search} ${collection} ${ids} ${usage} ${withCopy}`,
  };
}

/**
 * Lowercases A-Z only, like SQLite's lower(), so both sides fold the same way.
 * shortcut: so "école" misses "ÉCOLE", which Postgres's ILIKE finds; needs case folding in JS if that matters.
 */
function sqliteSearchTerm(search: string | undefined): string | undefined {
  return search?.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** libraryScope on SQLite: each id set is an IN, which SQLite runs once, instead of Postgres's single EXISTS. */
function sqliteLibraryScope(
  options: Omit<LibraryQuery, "page" | "perPage" | "sort">,
  linkedFileKeys: readonly string[],
  inputs: SqliteScopeInputs,
) {
  const candidates = options.candidatesFor ? sqlite.upscaleCandidateFilter(options.candidatesFor) : sql``;
  const term = sqliteSearchTerm(options.search);
  // instr, not LIKE: D1 caps LIKE patterns at 50 bytes.
  const search = term
    ? sql`AND (instr(lower(media.filename), ${term}) > 0
        OR media.id IN (${indexedUses(sql`instr(lower(s.content_slug), ${term}) > 0`)})
        OR ${sqlite.fileKey(sql`media.storage_key`)} IN ${sqlite.jsonValues(inputs.searchLinkedKeys)})`
    : sql``;
  const collection =
    options.collection && options.usage !== "unused"
      ? sql`AND (media.id IN (${indexedUses(sql`s.collection_slug = ${options.collection}`)})
          OR ${sqlite.fileKey(sql`media.storage_key`)} IN ${sqlite.jsonValues(inputs.collectionLinkedKeys)})`
      : sql``;
  const ids = options.ids ? sql`AND media.id IN ${sqlite.jsonValues(options.ids)}` : sql``;
  // One list for ids and file keys, bound once: it holds every ULID in the other tables.
  const used = sql`(media.id IN (${indexedUses(sql`TRUE`)})
      OR media.id IN (SELECT value FROM used_ulids) OR ${sqlite.fileKey(sql`media.storage_key`)} IN (SELECT value FROM used_ulids))`;
  const usage = options.usage === "unused" ? sql`AND NOT ${used}` : options.usage === "used" ? sql`AND ${used}` : sql``;
  const withCopy = options.withCopyOnly ? sql`AND copy.copy_id IS NOT NULL` : sql``;
  return {
    with: options.usage ? sql`WITH used_ulids(value) AS ${sqlite.jsonValues([...inputs.otherUlids, ...linkedFileKeys])} ` : sql``,
    from: sql`FROM media ${SQLITE_LARGEST_COPY_JOIN}`,
    where: sql`WHERE status = 'ready' AND mime_type LIKE 'image/%' ${candidates} ${search} ${collection} ${ids} ${usage} ${withCopy}`,
  };
}

async function scopeInputs(db: Kysely<unknown>, options: Omit<LibraryQuery, "page" | "perPage" | "sort">): Promise<ScopeInputs> {
  const filtersByCollection = Boolean(options.collection && options.usage !== "unused");
  const [usageInputs, collections] = await Promise.all([
    options.usage ? (options.usageInputs ?? findUsageInputs()) : { linkedFileKeys: [], otherUlids: [] },
    options.search || filtersByCollection ? contentCollectionSlugs(db) : ([] as string[]),
  ]);
  const { linkedFileKeys, otherUlids } = usageInputs;
  if (isPostgres(db)) return { linkedFileKeys, collections, sqlite: null };
  const term = sqliteSearchTerm(options.search);
  const byCollection = filtersByCollection && options.collection && collections.includes(options.collection) ? options.collection : null;
  const columns = term || byCollection ? await sqlite.contentColumns(db) : new Map<string, string[]>();
  const [searchLinkedKeys, collectionLinkedKeys] = await Promise.all([
    term ? sqliteLinkedFileKeys(db, columns, collections, sql`instr(lower(t.slug), ${term}) > 0`) : [],
    byCollection ? sqliteLinkedFileKeys(db, columns, [byCollection], sql`TRUE`) : [],
  ]);
  return { linkedFileKeys, collections, sqlite: { otherUlids, searchLinkedKeys, collectionLinkedKeys } };
}

export async function countLibraryImages(options: Omit<LibraryQuery, "page" | "perPage" | "sort">): Promise<number> {
  const db = getDb();
  const scope = libraryScope(options, await scopeInputs(db, options));
  const { rows } = await sql<{ total: string | number }>`${scope.with}SELECT COUNT(*) AS total ${scope.from} ${scope.where}`.execute(db);
  return Number(rows[0]?.total ?? 0);
}

export async function listLibraryImages(options: LibraryQuery): Promise<LibraryPage> {
  const db = getDb();
  const scope = libraryScope(options, await scopeInputs(db, options));
  const { from, where } = scope;
  const order = (isPostgres(db) ? LIBRARY_ORDER : SQLITE_LIBRARY_ORDER)[options.sort ?? "newest"];

  const [{ rows }, { rows: countRows }] = await Promise.all([
    sql<{
      id: string;
      filename: string;
      mime_type: string;
      width: number | null;
      height: number | null;
      size: number | null;
      created_at: string;
      storage_key: string;
      copy_id: string | null;
      copy_filename: string | null;
      copy_mime_type: string | null;
      copy_width: number | null;
      copy_height: number | null;
      copy_storage_key: string | null;
      transparent: boolean;
    }>`${scope.with}SELECT id, filename, mime_type, width, height, size, created_at, storage_key,
         copy_id, copy_filename, copy_mime_type, copy_width, copy_height, copy_storage_key,
         ${IS_TRANSPARENT} AS transparent
       ${from} ${where}
       ORDER BY ${order} LIMIT ${options.perPage} OFFSET ${(options.page - 1) * options.perPage}`.execute(db),
    sql<{ total: string | number }>`${scope.with}SELECT COUNT(*) AS total ${from} ${where}`.execute(db),
  ]);

  return {
    items: rows.map((row) => ({
      id: row.id,
      filename: row.filename,
      mimeType: row.mime_type,
      width: row.width,
      height: row.height,
      size: row.size,
      createdAt: row.created_at,
      fileUrl: mediaFileUrl(row.storage_key),
      copy:
        row.copy_id && row.copy_storage_key
          ? {
              id: row.copy_id,
              filename: row.copy_filename ?? row.copy_id,
              fileUrl: mediaFileUrl(row.copy_storage_key),
              mimeType: row.copy_mime_type ?? "image/webp",
              width: row.copy_width,
              height: row.copy_height,
            }
          : null,
      transparent: Boolean(row.transparent),
    })),
    total: Number(countRows[0]?.total ?? 0),
  };
}

// EmDash's CONTENT_SOURCE_SCHEMA_VERSION; an EmDash upgrade that bumps it reads as "not ready" until reindexed.
const USAGE_INDEX_SCHEMA_VERSION = 2;

/** Mirrors EmDash's coverage check: every collection's content index is complete and current. */
export async function isUsageIndexComplete(): Promise<boolean> {
  try {
    const { rows } = await sql<{ status: string | null; schema_version: number | null; reconciliation_required: number | null }>`
      SELECT s.status, s.schema_version, s.reconciliation_required
      FROM _emdash_collections c
      LEFT JOIN _emdash_media_usage_index_status s
        ON s.adapter_id = 'content-media' AND s.scope_type = 'collection' AND s.scope_key = c.slug
    `.execute(getDb());
    return rows.every(
      (row) =>
        row.status === "complete" && Number(row.schema_version) === USAGE_INDEX_SCHEMA_VERSION && !Number(row.reconciliation_required),
    );
  } catch {
    // Older EmDash versions don't have the index tables.
    return false;
  }
}

export interface MediaUsage {
  entries: Array<{ collection: string; id: string; title: string | null }>;
  otherReferences: string[];
}

export function isInUse(usage: MediaUsage): boolean {
  return usage.entries.length > 0 || usage.otherReferences.length > 0;
}

const COLLECTION_SLUG_PATTERN = /^[a-z0-9_]+$/;
// The per-request pg pool holds a few connections and Workers cap open sockets at 6.
const SCANS_AT_A_TIME = 2;
// This plugin's own rows (copy pairs, batch results) name media ids but aren't uses.
const OTHER_REFERENCE_TABLES: ReadonlyArray<readonly [table: string, label: string, where?: RawBuilder<unknown>]> = [
  ["_emdash_seo", "SEO image"],
  ["_emdash_bylines", "Byline"],
  ["_emdash_byline_field_values", "Byline field"],
  ["_emdash_byline_field_group_values", "Byline field"],
  ["_emdash_sections", "Section"],
  ["_emdash_widgets", "Widget"],
  ["_emdash_menu_items", "Menu"],
  ["_emdash_redirects", "Redirect"],
  ["users", "User avatar"],
  ["taxonomies", "Taxonomy"],
  ["options", "Site settings"],
  ["_plugin_storage", "Another plugin's data", sql`t.plugin_id <> ${PLUGIN_ID}`],
];

function otherTableRows(table: string, where: RawBuilder<unknown> | undefined): RawBuilder<unknown> {
  return sql`${sql.table(table)} t WHERE ${where ?? sql`true`}`;
}

export function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

/**
 * Posts copy the media id and storage key into their JSON (featured image `id`/`meta.storageKey`,
 * rich-text `asset._ref`/`asset.url`), SEO images store the file URL, and bylines store the id.
 * Includes trashed entries (they can be restored) and current drafts, but not revision history.
 * The content scan is a full-text LIKE scan (~3 s on 8.6k local posts). The admin page skips it with
 * includeContent: false when EmDash's media usage index can answer for content instead.
 */
export async function findMediaUsage(
  mediaId: string,
  options: { includeContent?: boolean; entriesPerCollection?: number } = {},
): Promise<MediaUsage> {
  const db = getDb();
  const storageKey = await getStorageKey(db, mediaId);
  if (!storageKey) throw new UpscaleError(`Media item not found: ${mediaId}`);
  const postgres = isPostgres(db);
  // instr on SQLite: D1 caps LIKE patterns at 50 bytes.
  const contains = (column: RawBuilder<unknown>, text: string) =>
    postgres ? sql`${column} LIKE ${likePattern(text)} ESCAPE '\\'` : sql`instr(${column}, ${text}) > 0`;
  const matches = (column: RawBuilder<unknown>) => sql`(${contains(column, mediaId)} OR ${contains(column, storageKey)})`;

  // Without content, still look for links to the file, which EmDash's usage index doesn't track.
  const link = `/api/media/file/${storageKey.slice(0, 26)}`;
  const contentMatches = options.includeContent === false ? (column: RawBuilder<unknown>) => contains(column, link) : matches;

  const scanContent = async (): Promise<MediaUsage["entries"]> => {
    const limit = options.entriesPerCollection ?? 20;
    const [slugs, fieldColumns] = await Promise.all([contentCollectionSlugs(db), postgres ? null : sqlite.contentColumns(db)]);
    if (fieldColumns) {
      // Five collections per query, D1's UNION limit, each with its own LIMIT.
      const parts = slugs.map((slug) => {
        const columns = fieldColumns.get(slug) ?? [];
        return sql`SELECT * FROM (SELECT ${slug} AS collection, t.id, ${columns.includes("title") ? sql`t.title` : sql`NULL`} AS title
            FROM ${sql.table(`ec_${slug}`)} t
            WHERE ${contentMatches(sqlite.rowText(columns))}
              OR EXISTS (SELECT 1 FROM revisions r WHERE r.id = t.draft_revision_id AND ${contentMatches(sql`r.data`)})
            LIMIT ${limit})`;
      });
      return sqlite.unionAll<MediaUsage["entries"][number]>(db, parts);
    }
    const perCollection: MediaUsage["entries"][] = [];
    await runWithConcurrency([...slugs.entries()], SCANS_AT_A_TIME, async ([index, slug]) => {
      const { rows } = await sql<{ id: string; title: string | null }>`
            SELECT t.id, row_to_json(t)->>'title' AS title FROM ${sql.table(`ec_${slug}`)} t
            WHERE ${contentMatches(sql`row_to_json(t)::text`)}
              OR EXISTS (SELECT 1 FROM revisions r WHERE r.id = t.draft_revision_id AND ${contentMatches(sql`r.data`)})
            LIMIT ${limit}`.execute(db);
      perCollection[index] = rows.map((row) => ({ collection: slug, id: row.id, title: row.title }));
    });
    return perCollection.flat();
  };
  const scanOtherTables = async (): Promise<string[]> => {
    if (!postgres) {
      const columns = await sqlite.systemTableColumns(
        db,
        OTHER_REFERENCE_TABLES.map(([table]) => table),
      );
      const parts = OTHER_REFERENCE_TABLES.map(([table, label, where], index) => {
        const text = sqlite.rowText(columns[index]!);
        return sql`SELECT label FROM (SELECT ${label} AS label FROM ${otherTableRows(table, where)} AND ${matches(text)} LIMIT 1)`;
      });
      return [...new Set((await sqlite.unionAll<{ label: string }>(db, parts)).map((row) => row.label))];
    }
    const found: Array<string | null> = [];
    await runWithConcurrency([...OTHER_REFERENCE_TABLES.entries()], SCANS_AT_A_TIME, async ([index, [table, label, where]]) => {
      const { rows } = await sql`SELECT 1 FROM ${otherTableRows(table, where)} AND ${matches(sql`row_to_json(t)::text`)} LIMIT 1`.execute(
        db,
      );
      found[index] = rows.length > 0 ? label : null;
    });
    // Two byline tables share a label.
    return [...new Set(found.filter((label) => label !== null))];
  };

  // One after the other: each scan group already holds two of the request's few database connections.
  const entries = await scanContent();
  const otherReferences = await scanOtherTables();
  return { entries, otherReferences };
}

/**
 * Swaps the file columns of two media rows in one statement, so the original id points at the
 * upscaled file and the temporary row holds the original file. Each row is guarded on its own
 * storage key, which Postgres re-checks after waiting on a concurrent update, and the transaction
 * rolls back unless both rows changed, so a concurrent change updates nothing instead of half the pair.
 */
async function swapMediaFiles(
  db: Kysely<unknown>,
  swap: { originalId: string; originalKey: string; archiveId: string; upscaledKey: string; archivedFilename: string },
): Promise<void> {
  const run = async (trx: Kysely<unknown>) => {
    const result = await sql`
    UPDATE media AS target SET
      storage_key = source.storage_key,
      filename = CASE WHEN target.id = ${swap.archiveId} THEN ${swap.archivedFilename} ELSE source.filename END,
      mime_type = source.mime_type,
      size = source.size,
      width = source.width,
      height = source.height,
      blurhash = source.blurhash,
      dominant_color = source.dominant_color,
      content_hash = source.content_hash
    FROM media AS source
    WHERE ((target.id = ${swap.originalId} AND source.id = ${swap.archiveId}) OR (target.id = ${swap.archiveId} AND source.id = ${swap.originalId}))
      AND target.storage_key = CASE WHEN target.id = ${swap.originalId} THEN ${swap.originalKey} ELSE ${swap.upscaledKey} END
  `.execute(trx);
    if (Number(result.numAffectedRows ?? 0) !== 2)
      throw new UpscaleError("The media item changed while it was being upscaled; nothing was replaced");
  };
  if (!isPostgres(db)) return sqliteSwapMediaFiles(db, swap);
  await (db.isTransaction ? run(db) : db.transaction().execute(run));
}

/**
 * swapMediaFiles for SQLite and D1, which has no transactions. One statement is atomic, and SQLite runs
 * writes one at a time, so checking both storage keys up front means both rows change or neither does.
 */
async function sqliteSwapMediaFiles(db: Kysely<unknown>, swap: Parameters<typeof swapMediaFiles>[1]): Promise<void> {
  const result = await sql`
    UPDATE media AS target SET
      storage_key = source.storage_key,
      filename = CASE WHEN target.id = ${swap.archiveId} THEN ${swap.archivedFilename} ELSE source.filename END,
      mime_type = source.mime_type,
      size = source.size,
      width = source.width,
      height = source.height,
      blurhash = source.blurhash,
      dominant_color = source.dominant_color,
      content_hash = source.content_hash
    FROM media AS source
    WHERE ((target.id = ${swap.originalId} AND source.id = ${swap.archiveId}) OR (target.id = ${swap.archiveId} AND source.id = ${swap.originalId}))
      AND (SELECT count(*) FROM media g
        WHERE (g.id = ${swap.originalId} AND g.storage_key = ${swap.originalKey}) OR (g.id = ${swap.archiveId} AND g.storage_key = ${swap.upscaledKey})) = 2
  `.execute(db);
  if (Number(result.numAffectedRows ?? 0) !== 2)
    throw new UpscaleError("The media item changed while it was being upscaled; nothing was replaced");
}

/** Only removes the upload if it still holds the upscaled file; after a committed swap it holds the original. */
async function discardUpload(ctx: PluginContext, db: Kysely<unknown>, mediaId: string, upscaledKey: string): Promise<void> {
  try {
    if ((await getStorageKey(db, mediaId)) === upscaledKey) await requireMediaWrite(ctx).delete(mediaId);
  } catch (error) {
    // Best effort: the caller is already failing with the more useful error.
    ctx.log.warn("image_upscale_discard_failed", { mediaId, ...errorFields(error) });
  }
}

/** An earlier upscaled copy of this image that's at least as large as this upscale would be. */
async function findUpscaledCopy(ctx: PluginContext, mediaId: string, minPixels: number): Promise<string | null> {
  for (const { copyId } of await findCopies(ctx, mediaId)) {
    const copy = await ctx.media?.get(copyId);
    if (copy?.width && copy.height && copy.width * copy.height >= minPixels * MIN_COPY_AREA_RATIO) return copy.filename;
  }
  return null;
}

// Same tolerance as isExpectedOutput: the upscaler may round dimensions slightly.
const MIN_COPY_AREA_RATIO = 0.9;

/**
 * Copies made before the plugin linked them to their originals, found by name and shape:
 * "<name>-upscaled.webp|png", or "<name>.webp" (the older naming) made from a non-WebP "<name>.<ext>".
 * The name must point to exactly one original, and the copy must be newer, an upscale's worth larger,
 * and the same aspect ratio. Generic names like "image1.png" repeat hundreds of times, so they never match.
 */
export async function findUnlinkedCopies(): Promise<Array<{ originalId: string; copyId: string }>> {
  const minArea = MIN_SCALE * MIN_SCALE * MIN_OUTPUT_AREA_RATIO;
  const db = getDb();
  const postgres = isPostgres(db);
  const columns = postgres
    ? sql`regexp_replace(filename, '\\.[^.]*$', '') AS base, mime_type, width::float8 AS w, height::float8 AS h`
    : sql`${sqlite.baseName(sql`filename`)} AS base, mime_type, CAST(width AS REAL) AS w, CAST(height AS REAL) AS h`;
  const notArchived = postgres ? sql`filename !~ ${ARCHIVED_ORIGINAL_SQL_PATTERN}` : sql`NOT ${sqlite.isArchivedOriginal(sql`filename`)}`;
  const notUpscaled = postgres ? sql`base !~ '-upscaled$'` : sql`base NOT GLOB '*-upscaled'`;
  const { rows } = await sql<{ original_id: string; copy_id: string }>`
    WITH m AS (
      SELECT id, ${columns}, created_at
      FROM media
      WHERE status = 'ready' AND mime_type LIKE 'image/%' AND width > 0 AND height > 0
        AND ${notArchived}
    ),
    named_originals AS (
      SELECT base, min(id) AS id FROM m WHERE ${notUpscaled} GROUP BY base HAVING count(*) = 1
    ),
    non_webp_originals AS (
      SELECT base, min(id) AS id FROM m WHERE mime_type <> 'image/webp' GROUP BY base HAVING count(*) = 1
    ),
    candidates AS (
      SELECT n.id AS original_id, c.id AS copy_id FROM m c JOIN named_originals n ON c.base = n.base || '-upscaled'
      WHERE c.mime_type IN ('image/webp', 'image/png', 'image/jpeg')
      UNION
      SELECT n.id, c.id FROM m c JOIN non_webp_originals n ON c.base = n.base WHERE c.mime_type = 'image/webp'
    )
    SELECT p.original_id, p.copy_id
    FROM candidates p JOIN m o ON o.id = p.original_id JOIN m c ON c.id = p.copy_id
    WHERE c.created_at >= o.created_at
      AND c.w * c.h >= o.w * o.h * ${minArea}
      AND abs(c.w / c.h - o.w / o.h) <= (o.w / o.h) * ${MAX_ASPECT_DRIFT}
      AND NOT EXISTS (
        SELECT 1 FROM _plugin_storage s WHERE s.plugin_id = ${PLUGIN_ID} AND s.collection = ${COPIES_COLLECTION} AND s.id = c.id
      )
  `.execute(db);
  return rows.map((row) => ({ originalId: row.original_id, copyId: row.copy_id }));
}

/** Deletes only after a full usage scan finds nothing, and returns that usage either way. */
export async function deleteMediaIfUnused(ctx: PluginContext, mediaId: string): Promise<{ deleted: boolean; usage: MediaUsage }> {
  const usage = await findMediaUsage(mediaId);
  if (isInUse(usage)) return { deleted: false, usage };
  const deleted = await requireMediaWrite(ctx).delete(mediaId);
  if (deleted) {
    await forgetMedia(ctx, mediaId).catch((error: unknown) =>
      ctx.log.warn("image_upscale_forget_copy_failed", { mediaId, ...errorFields(error) }),
    );
  }
  return { deleted, usage };
}

/** Re-checks usage right before deleting, since content can change while the model runs. */
export async function deleteIfUnused(ctx: PluginContext, mediaId: string): Promise<boolean> {
  try {
    const { deleted, usage } = await deleteMediaIfUnused(ctx, mediaId);
    if (isInUse(usage)) ctx.log.warn("image_upscale_original_kept_in_use", { mediaId });
    return deleted;
  } catch (error) {
    ctx.log.warn("image_upscale_delete_original_failed", { mediaId, ...errorFields(error) });
    return false;
  }
}

const REACHABILITY_TIMEOUT_MS = 8000;
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Cloudflare Images fetches the source by URL, so upscaling fails when the site's images aren't
 * public (Cloudflare Access on staging and previews, or local dev). Asks the resizer for a tiny
 * rendition of one image to find out. Null when there's no image to try.
 */
export async function checkImagesReachable(ctx: PluginContext): Promise<boolean | null> {
  const { rows } = await sql<{ storage_key: string }>`
    SELECT storage_key FROM media
    WHERE status = 'ready' AND mime_type IN ('image/png', 'image/jpeg', 'image/webp')
    ORDER BY created_at DESC LIMIT 1
  `.execute(getDb());
  const storageKey = rows[0]?.storage_key;
  if (!storageKey) return null;
  const url = ctx.url(mediaFileUrl(storageKey));
  // A relative URL means the site has no public URL configured to fetch from.
  if (!URL.canParse(url) || LOCAL_HOSTNAMES.has(new URL(url).hostname)) return false;
  try {
    const response = await fetch(url, {
      headers: { Accept: "image/webp" },
      cf: { image: { width: 32, format: "webp" } },
      signal: AbortSignal.timeout(REACHABILITY_TIMEOUT_MS),
    });
    await response.body?.cancel();
    const failed = (response.headers.get("cf-resized") ?? "").includes("err=");
    return response.ok && !failed && (response.headers.get("content-type") ?? "").startsWith("image/");
  } catch {
    return false;
  }
}

export interface UpscaleOptions {
  deleteOriginal: boolean;
  settings: UpscaleSettings;
  /** Throw MediaInUseError instead of creating a new copy when content already uses the image. */
  skipIfInUse?: boolean;
  /** Throw UpscaledCopyExistsError instead of copying a used image that already has an upscaled copy. */
  skipIfCopyExists?: boolean;
  /** Upscale an image with transparent areas instead of throwing TransparentImageError; someone confirmed it. */
  allowTransparent?: boolean;
}

export interface UpscaleResult {
  mode: UpscaleMode;
  mediaId: string;
  originalMediaId: string;
  width: number | null;
  height: number | null;
  /** URL of the upscaled file. */
  fileUrl: string;
  originalDeleted: boolean;
  /** The original file's media item now (the "(original)" item after a replace), or null once deleted. */
  original: MediaPreview | null;
  upscaled: MediaPreview;
  /** Where the original was used when the upscale started. */
  usage: MediaUsage;
}

async function runModelUpscale(
  media: MediaWriteAccess,
  mediaId: string,
  upscaler: ModelUpscaler,
  plan: { targetMegapixels: number; outputWidth: number },
  settings: UpscaleSettings,
): Promise<ArrayBuffer> {
  const original = await media.readBytes(mediaId, { maxBytes: MAX_INPUT_BYTES });
  return runUpscaleModel(await getAi(), {
    upscaler,
    bytes: original.bytes,
    mimeType: original.mimeType,
    targetMegapixels: plan.targetMegapixels,
    outputWidth: plan.outputWidth,
    outputFormat: effectiveOutputFormat(settings),
    enhanceDetails: settings.enhanceDetails,
    gateway: settings.aiGateway,
  });
}

export async function upscaleMedia(ctx: PluginContext, mediaId: string, options: UpscaleOptions): Promise<UpscaleResult> {
  const media = requireMediaWrite(ctx);
  const item = await media.get(mediaId);
  if (!item) throw new UpscaleError(`Media item not found: ${mediaId}`);

  const plan = planUpscale(item, options.settings.targetMegapixels, options.settings.upscaler);
  if (!plan.upscale || !item.width || !item.height)
    throw new UpscaleError(SKIP_REASON_LABELS[plan.upscale ? "missing-dimensions" : plan.reason]);
  // Checked for every upscaler: AI upscalers generally work on colour only. The file is read even when
  // transparency is allowed, because animated and unreadable PNGs are refused either way.
  let transparent = false;
  if (mightHaveTransparency(item.mimeType)) {
    if (!options.allowTransparent && (await isKnownTransparent(ctx, mediaId))) throw new TransparentImageError(TRANSPARENT_IMAGE_MESSAGE);
    const { bytes } = await media.readBytes(mediaId, { maxBytes: MAX_INPUT_BYTES });
    transparent = hasTransparency(bytes);
    if (transparent) {
      await rememberTransparent(ctx, mediaId);
      if (!options.allowTransparent) throw new TransparentImageError(TRANSPARENT_IMAGE_MESSAGE);
    }
  }
  // Content that already uses the image points at the original file, so an in-place swap would
  // leave it on an "(original)" item that looks unused. Those images get a new media item instead.
  const usage = await findMediaUsage(mediaId);
  const inUse = isInUse(usage);
  if (inUse && options.skipIfInUse) throw new MediaInUseError("This image is already used in content");
  const mode: UpscaleMode = inUse ? "new" : "replace";
  const format = effectiveOutputFormat(options.settings);
  // Only copies can repeat: a replaced image is at target afterwards, so planUpscale skips it.
  const copyName = outputFilename(item.filename, format);
  if (inUse && options.skipIfCopyExists) {
    const existing = await findUpscaledCopy(ctx, mediaId, plan.outputWidth * plan.outputHeight);
    if (existing) throw new UpscaledCopyExistsError(`An upscaled copy already exists (${existing}).`);
  }

  const db = getDb();
  const originalKey = await getStorageKey(db, mediaId);
  if (!originalKey) throw new UpscaleError(`Media item not found: ${mediaId}`);
  const { upscaler } = options.settings;
  const upscaled =
    upscaler === "cloudflare-images"
      ? await upscaleWithCloudflareImages({
          sourceUrl: ctx.url(mediaFileUrl(originalKey)),
          width: plan.outputWidth,
          height: plan.outputHeight,
        })
      : await runModelUpscale(media, mediaId, upscaler, plan, options.settings);

  const uploaded = await media.upload(copyName, OUTPUT_MIME_TYPES[format], upscaled);

  const output = await media.get(uploaded.mediaId);
  if (!isExpectedOutput({ width: item.width, height: item.height }, plan, output ?? null)) {
    await discardUpload(ctx, db, uploaded.mediaId, uploaded.storageKey);
    throw new UpscaleError(
      `The upscaler returned ${output?.width ?? "?"}×${output?.height ?? "?"} instead of about ${plan.outputWidth}×${plan.outputHeight}`,
    );
  }

  let resultId = uploaded.mediaId;
  let originalMediaId = mediaId;
  if (mode === "replace") {
    try {
      await swapMediaFiles(db, {
        originalId: mediaId,
        originalKey,
        archiveId: uploaded.mediaId,
        upscaledKey: uploaded.storageKey,
        archivedFilename: archivedOriginalFilename(item.filename),
      });
    } catch (error) {
      await discardUpload(ctx, db, uploaded.mediaId, uploaded.storageKey);
      throw error;
    }
    // Site settings cache resolved media URLs (logo, favicon, default OG image).
    invalidateObjectCache(CacheNamespace.SETTINGS);
    resultId = mediaId;
    originalMediaId = uploaded.mediaId;
    if (transparent) await moveTransparentMark(ctx, mediaId, uploaded.mediaId);
  }

  // Nothing below throws, so a queue retry never repeats a finished upscale.
  const originalDeleted = options.deleteOriginal ? await deleteIfUnused(ctx, originalMediaId) : false;
  if (!originalDeleted) {
    await recordCopy(ctx, originalMediaId, resultId).catch((error: unknown) =>
      ctx.log.warn("image_upscale_record_copy_failed", { mediaId, resultId, ...errorFields(error) }),
    );
  }
  ctx.log.info("image_upscale_completed", { mediaId, resultId, mode, originalDeleted });
  const upscaledPreview: MediaPreview = {
    id: resultId,
    filename: copyName,
    fileUrl: mediaFileUrl(uploaded.storageKey),
    mimeType: OUTPUT_MIME_TYPES[format],
    width: output?.width ?? null,
    height: output?.height ?? null,
  };
  return {
    mode,
    mediaId: resultId,
    originalMediaId,
    width: upscaledPreview.width,
    height: upscaledPreview.height,
    fileUrl: upscaledPreview.fileUrl,
    originalDeleted,
    original: originalDeleted
      ? null
      : {
          id: originalMediaId,
          filename: mode === "replace" ? archivedOriginalFilename(item.filename) : item.filename,
          fileUrl: mediaFileUrl(originalKey),
          mimeType: item.mimeType,
          width: item.width,
          height: item.height,
        },
    upscaled: upscaledPreview,
    usage,
  };
}
