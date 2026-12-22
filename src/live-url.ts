export interface LiveUrlEntry {
  collection: string;
  id: string;
  slug: string | null;
  locale: string | null;
  status: string | null;
  publishedAt: string | Date | null;
}

export interface LiveUrlI18n {
  defaultLocale: string;
  prefixDefaultLocale?: boolean;
}

/**
 * A published entry's public path, or null when it isn't live. Same rule as the admin's own "View" links, which
 * EmDash doesn't export: the collection's URL pattern, date tokens in UTC, and a locale prefix.
 */
export function liveUrl(entry: LiveUrlEntry, urlPattern: string | null, i18n: LiveUrlI18n | null): string | null {
  if (entry.status !== "published" || !entry.slug) return null;
  const published = entry.publishedAt ? new Date(entry.publishedAt) : null;
  const pad = (value: number) => String(value).padStart(2, "0");
  const tokens: Record<string, string> = {
    slug: encodeURIComponent(entry.slug),
    id: encodeURIComponent(entry.id),
    ...(published && !Number.isNaN(published.getTime())
      ? {
          year: String(published.getUTCFullYear()),
          month: pad(published.getUTCMonth() + 1),
          day: pad(published.getUTCDate()),
          hour: pad(published.getUTCHours()),
          minute: pad(published.getUTCMinutes()),
          second: pad(published.getUTCSeconds()),
        }
      : {}),
  };
  const path = (urlPattern || `/${entry.collection}/{slug}`).replace(/\{(\w+)\}/g, (match, key: string) => tokens[key] ?? match);
  if (/\{\w+\}/.test(path)) return null;
  const prefix = entry.locale && i18n && (entry.locale !== i18n.defaultLocale || i18n.prefixDefaultLocale) ? `/${entry.locale}` : "";
  return `${prefix}/${path.replace(/^[/\\]+/, "")}`;
}
