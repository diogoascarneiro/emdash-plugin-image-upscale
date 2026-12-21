import { sql, type Kysely, type RawBuilder } from "kysely";
import { MAX_INPUT_BYTES, MAX_SCALE, MIN_SCALE, UPSCALER_INFO, type Upscaler } from "./plan";

// SQLite and D1 versions of the queries that use Postgres features. SQLite has no regex or row_to_json,
// and D1 takes at most 5 parts in one UNION, 100 bound values per query and 50-byte LIKE or GLOB
// patterns, so sets of ids are built by separate queries and passed back in as one JSON value.

const FILE_LINK = "/api/media/file/";
const ULID = /[0-9A-HJKMNP-TV-Z]{26}/g;
const ULID_CHARACTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A subquery over `values`, bound as a single JSON parameter. */
export function jsonValues(values: readonly string[]): RawBuilder<unknown> {
  return sql`(SELECT value FROM json_each(${JSON.stringify(values)}))`;
}

/** A media file key: the storage key's leading ULID. */
export function fileKey(storageKey: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`substr(${storageKey}, 1, 26)`;
}

/** Column names, or none when the table doesn't exist. D1 allows pragma_table_info for one named table. */
export async function tableColumns(db: Kysely<unknown>, table: string): Promise<string[]> {
  const { rows } = await sql<{ name: string }>`SELECT name FROM pragma_table_info(${sql.lit(table)})`.execute(db);
  return rows.map((row) => row.name);
}

/** Every column of `t` as one text, the stand-in for Postgres's row_to_json(t)::text. */
export function rowText(columns: readonly string[]): RawBuilder<unknown> {
  if (columns.length === 0) return sql`''`;
  return sql.join(
    columns.map((column) => sql`coalesce(CAST(${sql.id("t", column)} AS TEXT), '')`),
    sql` || ' ' || `,
  );
}

/** The filename without its last extension, like regexp_replace(filename, '\.[^.]*$', ''). */
export function baseName(column: RawBuilder<unknown>): RawBuilder<unknown> {
  // rtrim strips every trailing character that isn't a dot, so it keeps the name up to its last dot.
  const head = sql`rtrim(${column}, replace(${column}, '.', ''))`;
  return sql`(CASE WHEN instr(${column}, '.') > 0 THEN substr(${head}, 1, length(${head}) - 1) ELSE ${column} END)`;
}

/** Mirrors plan.ts isArchivedOriginal, / \(original\)(\.[^.]+)?$/, with GLOB. */
export function isArchivedOriginal(column: RawBuilder<unknown>): RawBuilder<unknown> {
  // The regex needs a character after the dot, which baseName doesn't.
  return sql`(${column} GLOB '* (original)' OR (${baseName(column)} GLOB '* (original)' AND ${column} NOT GLOB '*.'))`;
}

/** upscale.ts upscaleCandidateFilter for SQLite, which has min/max instead of least/greatest and may lack floor(). */
export function upscaleCandidateFilter({ targetMegapixels, upscaler }: { targetMegapixels: number; upscaler: Upscaler }) {
  const pixels = sql`(CAST(width AS REAL) * height)`;
  // CAST AS INTEGER truncates, which is floor for these non-negative values.
  const wholeMegapixels = sql`CAST(min(${targetMegapixels}, ${pixels} * ${MAX_SCALE ** 2} / 1000000) AS INTEGER)`;
  const info = UPSCALER_INFO[upscaler];
  const sideScale = sql`(CAST(${info.maxOutputSide} AS REAL) / NULLIF(max(width, height), 0))`;
  const bySide = sql`(${pixels} * ${sideScale} * ${sideScale} / 1000000)`;
  const reachableMegapixels =
    info.sizing === "fixed"
      ? sql`min(${pixels} * ${MAX_SCALE ** 2} / 1000000, ${bySide})`
      : info.sizing === "exact"
        ? sql`min(${wholeMegapixels}, ${bySide})`
        : sql`CAST(min(${wholeMegapixels}, ${bySide}) AS INTEGER)`;
  return sql`AND mime_type IN (${sql.join([...info.inputTypes])}) AND width > 0 AND height > 0
    AND (size IS NULL OR size <= ${MAX_INPUT_BYTES})
    AND ${pixels} < ${targetMegapixels * 1_000_000}
    AND ${reachableMegapixels} >= 1
    AND ${reachableMegapixels} * 1000000 / NULLIF(${pixels}, 0) >= ${MIN_SCALE ** 2}
    AND NOT ${isArchivedOriginal(sql`filename`)}`;
}

/**
 * The file keys that entries of one content table matching `where` (on `t`), and their current drafts,
 * link to by URL. Walks each document from one "/api/media/file/" to the next, since there's no regex.
 */
export async function linkedFileKeysIn(db: Kysely<unknown>, table: string, where: RawBuilder<unknown>): Promise<string[]> {
  const columns = await tableColumns(db, table);
  if (columns.length === 0) return [];
  const { rows } = await sql<{ key: string }>`
    WITH RECURSIVE docs(doc) AS (
      SELECT ${rowText(columns)} FROM ${sql.table(table)} t WHERE ${where}
      UNION ALL SELECT r.data FROM ${sql.table(table)} t JOIN revisions r ON r.id = t.draft_revision_id WHERE ${where}
    ),
    hits(rest) AS (
      SELECT substr(doc, instr(doc, ${FILE_LINK}) + ${FILE_LINK.length}) FROM docs WHERE instr(doc, ${FILE_LINK}) > 0
      UNION ALL
      SELECT substr(rest, instr(rest, ${FILE_LINK}) + ${FILE_LINK.length}) FROM hits WHERE instr(rest, ${FILE_LINK}) > 0
    )
    SELECT DISTINCT key FROM (SELECT substr(rest, 1, 26) AS key FROM hits)
    WHERE length(key) = 26 AND trim(key, ${ULID_CHARACTERS}) = ''`.execute(db);
  return rows.map((row) => row.key);
}

/** Every ULID in the rows of `table` matching `where` (on `t`): media ids, or the file keys storage keys start with. */
export async function ulidsIn(db: Kysely<unknown>, table: string, where: RawBuilder<unknown>): Promise<string[]> {
  const columns = await tableColumns(db, table);
  if (columns.length === 0) return [];
  // shortcut: reads these rows into the Worker and binds their ULIDs as one JSON value, which D1 caps at about 2 MB
  // (~60k ULIDs); fine for settings-sized tables, filter in SQL if one grows large.
  const { rows } = await sql<{ doc: string }>`SELECT ${rowText(columns)} AS doc FROM ${sql.table(table)} t WHERE ${where}`.execute(db);
  return [...new Set(rows.flatMap((row) => row.doc.match(ULID) ?? []))];
}
