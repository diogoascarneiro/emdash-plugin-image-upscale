import { sql, type Kysely, type RawBuilder } from "kysely";
import { MAX_INPUT_BYTES, MAX_SCALE, MIN_SCALE, UPSCALER_INFO, type Upscaler } from "./plan";

// SQLite and D1 versions of the queries that use Postgres features. SQLite has no regex or row_to_json,
// and D1 takes at most 5 parts in one UNION, 100 bound values per query and 50-byte LIKE or GLOB
// patterns, so sets of ids are built by separate queries and passed back in as one JSON value.
// D1 Free also allows only 50 queries per request, so scans are grouped and column lists looked up once.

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

const UNION_PARTS = 5;

/** Runs `parts` as UNION ALL queries of at most 5 parts each, D1's limit, and returns every row. */
export async function unionAll<Row>(db: Kysely<unknown>, parts: readonly RawBuilder<unknown>[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (let start = 0; start < parts.length; start += UNION_PARTS) {
    const query = sql.join(parts.slice(start, start + UNION_PARTS), sql` UNION ALL `);
    rows.push(...(await sql<Row>`${query}`.execute(db)).rows);
  }
  return rows;
}

// shortcut: keyed by table name alone, so one isolate must serve one database; key by database if that changes.
const columnsByTable = new Map<string, readonly string[]>();

/**
 * Column names of EmDash's own tables. They only change with a migration, which comes with a deploy and so a
 * fresh isolate, so each is read once per isolate. D1 allows pragma_table_info for one named table per call.
 */
export async function systemTableColumns(db: Kysely<unknown>, tables: readonly string[]): Promise<Array<readonly string[]>> {
  const missing = tables.filter((table) => !columnsByTable.has(table));
  if (missing.length > 0) {
    const rows = await unionAll<{ table_name: string; name: string }>(
      db,
      missing.map((table) => sql`SELECT ${sql.lit(table)} AS table_name, name FROM pragma_table_info(${sql.lit(table)})`),
    );
    for (const table of missing) {
      const columns = rows.filter((row) => row.table_name === table).map((row) => row.name);
      // A missing table would otherwise read as one nothing uses.
      if (columns.length === 0) throw new Error(`Table ${table} not found`);
      columnsByTable.set(table, columns);
    }
  }
  return tables.map((table) => columnsByTable.get(table)!);
}

/** For tests that count queries from a cold isolate. */
export function forgetSystemTableColumns(): void {
  columnsByTable.clear();
}

/**
 * A reference field bound to a relation keeps its values in another table and has no column. Same rule as
 * EmDash's isStoragelessFieldRow, which it doesn't export; JSON it can't read counts as having a column.
 */
function hasColumn(field: { type: string; validation: string | null }): boolean {
  if (field.type !== "reference" || !field.validation) return true;
  try {
    const validation: unknown = JSON.parse(field.validation);
    const relation = typeof validation === "object" && validation !== null ? Reflect.get(validation, "relation") : undefined;
    return !(typeof relation === "string" && relation.length > 0);
  } catch {
    return true;
  }
}

/** Every content collection's field columns, in one query. Editors add fields at any time, so this isn't cached. */
export async function contentColumns(db: Kysely<unknown>): Promise<Map<string, string[]>> {
  const { rows } = await sql<{ collection: string; field: string; type: string; validation: string | null }>`
    SELECT c.slug AS collection, f.slug AS field, f.type, f.validation
    FROM _emdash_fields f JOIN _emdash_collections c ON c.id = f.collection_id`.execute(db);
  const columns = new Map<string, string[]>();
  for (const row of rows) if (hasColumn(row)) columns.set(row.collection, [...(columns.get(row.collection) ?? []), row.field]);
  return columns;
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

export interface ContentTable {
  table: string;
  /** The field columns to read. */
  columns: readonly string[];
}

/**
 * The file keys that entries of content tables matching `where` (on `t`), and their current drafts, link to by URL.
 * Walks each document from one "/api/media/file/" to the next, since there's no regex.
 */
export async function linkedFileKeysIn(
  db: Kysely<unknown>,
  tables: readonly ContentTable[],
  where: RawBuilder<unknown>,
): Promise<string[]> {
  const keys = new Set<string>();
  for (let start = 0; start < tables.length; start += UNION_PARTS) {
    // Each entry's draft is read with it, so one collection is one part of D1's 5-part UNION.
    const docs = sql.join(
      tables.slice(start, start + UNION_PARTS).map(
        ({ table, columns }) =>
          sql`SELECT ${rowText(columns)} || ' ' || coalesce((SELECT r.data FROM revisions r WHERE r.id = t.draft_revision_id), '')
              FROM ${sql.table(table)} t WHERE ${where}`,
      ),
      sql` UNION ALL `,
    );
    for (const { key } of await linkedKeysInDocs(db, docs)) keys.add(key);
  }
  return [...keys];
}

async function linkedKeysInDocs(db: Kysely<unknown>, docs: RawBuilder<unknown>): Promise<Array<{ key: string }>> {
  const { rows } = await sql<{ key: string }>`
    WITH RECURSIVE docs(doc) AS (${docs}),
    hits(rest) AS (
      SELECT substr(doc, instr(doc, ${FILE_LINK}) + ${FILE_LINK.length}) FROM docs WHERE instr(doc, ${FILE_LINK}) > 0
      UNION ALL
      SELECT substr(rest, instr(rest, ${FILE_LINK}) + ${FILE_LINK.length}) FROM hits WHERE instr(rest, ${FILE_LINK}) > 0
    )
    SELECT DISTINCT key FROM (SELECT substr(rest, 1, 26) AS key FROM hits)
    WHERE length(key) = 26 AND trim(key, ${ULID_CHARACTERS}) = ''`.execute(db);
  return rows;
}

export type ScannedTable = readonly [table: string, where: RawBuilder<unknown>];

/** Every ULID in the rows of `tables` matching their `where` (on `t`): media ids, or the file keys storage keys start with. */
export async function ulidsIn(db: Kysely<unknown>, tables: readonly ScannedTable[]): Promise<string[]> {
  const columns = await systemTableColumns(
    db,
    tables.map(([table]) => table),
  );
  const parts = tables.map(
    ([table, where], index) => sql`SELECT ${rowText(columns[index]!)} AS doc FROM ${sql.table(table)} t WHERE ${where}`,
  );
  // shortcut: reads these rows into the Worker and binds their ULIDs as one JSON value, which D1 caps at about 2 MB
  // (~60k ULIDs); fine for settings-sized tables, filter in SQL if one grows large.
  const rows = await unionAll<{ doc: string }>(db, parts);
  return [...new Set(rows.flatMap((row) => row.doc.match(ULID) ?? []))];
}
