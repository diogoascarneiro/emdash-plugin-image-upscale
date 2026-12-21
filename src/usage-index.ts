import type { MediaUsage } from "./upscale";

/** The fields this plugin reads from EmDash's GET /_emdash/api/media/{id}/usage. */
export interface UsageIndexResponse {
  items: Array<{ collection: string; contentId: string; title: string | null }>;
  nextCursor?: string;
  siteSettings: Array<{ setting: string }>;
  coverage: { status: "complete" | "never" | "running" | "partial" | "failed" | "stale" | "unknown" };
}

export type ResolvedUsage = MediaUsage & { hasMoreEntries?: boolean };

const SITE_SETTINGS_LABEL = "Site settings";

/**
 * EmDash's index covers content and site settings, but not SEO images, bylines, links to the file or the
 * other things the plugin scans, so `others` comes from the plugin's scan without the full content scan.
 * Returns null while the index is still being built, so callers fall back to the full scan.
 */
export function mergeIndexedUsage(indexed: UsageIndexResponse, others: MediaUsage): ResolvedUsage | null {
  if (indexed.coverage.status !== "complete") return null;
  const otherReferences = [...others.otherReferences];
  if (indexed.siteSettings.length > 0 && !otherReferences.includes(SITE_SETTINGS_LABEL)) otherReferences.push(SITE_SETTINGS_LABEL);
  const entries = indexed.items.map((item) => ({ collection: item.collection, id: item.contentId, title: item.title }));
  const indexedKeys = new Set(entries.map((entry) => `${entry.collection}:${entry.id}`));
  return {
    entries: [...entries, ...others.entries.filter((entry) => !indexedKeys.has(`${entry.collection}:${entry.id}`))],
    otherReferences,
    hasMoreEntries: Boolean(indexed.nextCursor),
  };
}

interface UsageSources {
  readIndex: () => Promise<UsageIndexResponse>;
  scan: (includeContent: boolean) => Promise<MediaUsage>;
}

/** Uses EmDash's usage index when it's complete, and the plugin's slower full scan otherwise. */
export async function findUsage({ readIndex, scan }: UsageSources): Promise<ResolvedUsage> {
  const [indexed, others] = await Promise.all([
    readIndex().catch((error: unknown) => {
      console.warn("[image-upscale] media usage index unavailable, using the full scan:", error);
      return null;
    }),
    scan(false),
  ]);
  // shortcut: the fallback re-scans the non-content tables too; cheap (~150 ms), split it if that grows.
  return (indexed && mergeIndexedUsage(indexed, others)) ?? scan(true);
}
