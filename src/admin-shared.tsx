import { Banner, Button } from "@cloudflare/kumo";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useId, useState, type SyntheticEvent } from "react";
import { callRoute, editorUrl } from "./admin-api";
import { groupTranslations, type TranslatableEntry } from "./translations";
import type { EntryInfo, MediaPreview, MediaUsage, SiteInfo } from "./upscale";

// Same approach as the admin media library: a small /_image rendition, falling back to the original.
export function thumbnailUrl(fileUrl: string, mimeType: string, width: number): string {
  if (mimeType === "image/svg+xml") return fileUrl;
  const href = `${window.location.origin}${fileUrl}`;
  return `/_image?${new URLSearchParams({ href, w: String(width), f: "webp" })}`;
}

export function fallBackToOriginal(event: SyntheticEvent<HTMLImageElement>, fileUrl: string) {
  const img = event.currentTarget;
  if (img.dataset.fallback) return;
  img.dataset.fallback = "1";
  img.src = fileUrl;
}

export function formatDimensions(width: number | null | undefined, height: number | null | undefined): string {
  return width && height ? `${width}×${height}` : "Unknown";
}

export function formatMegapixels(width: number | null | undefined, height: number | null | undefined): string {
  return width && height ? `${((width * height) / 1_000_000).toFixed(2)} MP` : "";
}

export function formatBytes(bytes: number | null): string {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatDate(value: string): string {
  const date = new Date(value.includes("T") ? value : value.replace(" ", "T"));
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function fileType(mimeType: string): string {
  return mimeType.replace("image/", "").toUpperCase();
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** What the UI calls content: the collection's own name on single-collection sites ("post"), "entry" otherwise. */
export interface ContentWords {
  one: string;
  many: string;
  /** "Replace in posts" on the blog, "Replace in content" with several collections. */
  area: string;
}

export interface Site extends SiteInfo {
  words: ContentWords;
  /** The collection's label where there's more than one collection to tell apart, otherwise null. */
  collectionLabel: (slug: string) => string | null;
}

export function siteFromInfo(info: SiteInfo): Site {
  const only = info.collections.length === 1 ? info.collections[0] : undefined;
  const many = only?.label.toLowerCase() ?? "entries";
  const words = {
    one: (only?.labelSingular ?? (only ? only.label.replace(/s$/i, "") : "entry")).toLowerCase(),
    many,
    area: only ? many : "content",
  };
  const labels = new Map(info.collections.map((collection) => [collection.slug, collection.label]));
  return { ...info, words, collectionLabel: (slug) => (info.collections.length > 1 ? (labels.get(slug) ?? slug) : null) };
}

const SiteContext = createContext<Site>(siteFromInfo({ defaultLocale: null, collections: [] }));
export const SiteProvider = SiteContext.Provider;

export function useSite(): Site {
  return useContext(SiteContext);
}

/** Loads the site's collections and default locale once per page; null while loading. */
export function useSiteInfo(): Site | null {
  const [site, setSite] = useState<Site | null>(null);
  useEffect(() => {
    callRoute<SiteInfo>("site-info")
      .then((info) => setSite(siteFromInfo(info)))
      // Only labels and grouping depend on it; the generic words still work.
      .catch(() => setSite(siteFromInfo({ defaultLocale: null, collections: [] })));
  }, []);
  return site;
}

export function countOf(count: number, words: ContentWords): string {
  return `${count} ${count === 1 ? words.one : words.many}`;
}

const THUMB_SIZES = { sm: "h-10 w-10", md: "h-12 w-16" } as const;

export function Thumbnail({ image, size = "sm" }: { image: Pick<MediaPreview, "fileUrl" | "mimeType">; size?: keyof typeof THUMB_SIZES }) {
  return (
    <img
      src={thumbnailUrl(image.fileUrl, image.mimeType, 160)}
      onError={(event) => fallBackToOriginal(event, image.fileUrl)}
      alt=""
      loading="lazy"
      className={`${THUMB_SIZES[size]} shrink-0 rounded-md bg-kumo-tint object-contain`}
    />
  );
}

export function ExternalLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-kumo-link">
      {children} <ArrowSquareOutIcon size={14} aria-hidden />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  );
}

/** A large before/after preview with a link to each full-size file. */
export function MediaFigure({ label, image }: { label: string; image: MediaPreview }) {
  return (
    <figure className="grid gap-1">
      <a href={image.fileUrl} target="_blank" rel="noopener noreferrer" className="flex justify-center rounded-md bg-kumo-tint p-2">
        <img
          src={thumbnailUrl(image.fileUrl, image.mimeType, 640)}
          onError={(event) => fallBackToOriginal(event, image.fileUrl)}
          alt={`${label}: ${image.filename}`}
          className="max-h-48 max-w-full rounded object-contain"
        />
      </a>
      <figcaption className="flex flex-wrap justify-between gap-2 text-xs text-kumo-subtle">
        <span>
          {label} · {formatDimensions(image.width, image.height)} · {fileType(image.mimeType)}
        </span>
        <ExternalLink href={image.fileUrl}>Open</ExternalLink>
      </figcaption>
    </figure>
  );
}

/** Locale and translation group for usage entries, which EmDash's usage API leaves out. */
export function useEntryInfo(entries: MediaUsage["entries"]): Map<string, EntryInfo> {
  const [info, setInfo] = useState<Map<string, EntryInfo>>(new Map());
  // The route takes up to 500; past that, the rest just aren't grouped.
  const key = entries
    .slice(0, 500)
    .map((entry) => `${entry.collection}:${entry.id}`)
    .join(",");
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    callRoute<EntryInfo[]>("entries/info", {
      entries: key.split(",").map((pair) => ({ collection: pair.split(":")[0], id: pair.split(":")[1] })),
    })
      .then((rows) => !cancelled && setInfo(new Map(rows.map((row) => [`${row.collection}:${row.id}`, row]))))
      // Without it, entries just aren't grouped.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [key]);
  return info;
}

export function LocaleTag({ locale }: { locale: string | null | undefined }) {
  if (!locale) return null;
  return <span className="shrink-0 rounded border border-kumo-line px-1 text-xs text-kumo-subtle">{locale}</span>;
}

export function CollectionTag({ collection }: { collection: string }) {
  const label = useSite().collectionLabel(collection);
  return label ? <span className="shrink-0 rounded bg-kumo-tint px-1 text-xs text-kumo-subtle">{label}</span> : null;
}

interface UsedInListProps {
  entries: MediaUsage["entries"];
  /** Entries after the first `limit` (translations count with their entry) are summed up in a line. */
  limit?: number;
  /** More entries exist than were loaded. */
  more?: boolean;
}

/** Entries that use an image, translations listed under the entry in the default locale. */
export function UsedInList({ entries, limit = Infinity, more = false }: UsedInListProps) {
  const site = useSite();
  const info = useEntryInfo(entries);
  const annotated: Array<MediaUsage["entries"][number] & TranslatableEntry> = entries.map((entry) => ({
    ...entry,
    locale: info.get(`${entry.collection}:${entry.id}`)?.locale,
    translationGroup: info.get(`${entry.collection}:${entry.id}`)?.translationGroup,
  }));
  const link = (entry: (typeof annotated)[number]) => (
    <a href={editorUrl(entry.collection, entry.id)} target="_blank" rel="noopener noreferrer" className="text-kumo-link">
      {entry.title ?? entry.id}
    </a>
  );
  const groups = groupTranslations(annotated, site.defaultLocale);
  const hidden = groups.slice(limit).reduce((sum, group) => sum + 1 + group.translations.length, 0);
  return (
    <>
      <ul className="grid list-disc gap-0.5 pl-4 text-sm">
        {groups.slice(0, limit).map(({ main, translations }) => (
          <li key={`${main.collection}:${main.id}`}>
            <span className="inline-flex flex-wrap items-center gap-1">
              {link(main)}
              <LocaleTag locale={translations.length > 0 ? main.locale : undefined} />
              <CollectionTag collection={main.collection} />
            </span>
            {translations.length > 0 && (
              <span className="block text-kumo-subtle">
                ↳ {plural(translations.length, "translation")}:{" "}
                {translations.map((entry, index) => (
                  <span key={entry.id}>
                    {index > 0 && ", "}
                    <a
                      href={editorUrl(entry.collection, entry.id)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-kumo-link"
                      title={entry.title ?? entry.id}
                      aria-label={`${entry.title ?? entry.id}${entry.locale ? ` (${entry.locale})` : ""}`}
                    >
                      {entry.locale ?? entry.title ?? entry.id}
                    </a>
                  </span>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
      {(hidden > 0 || more) && (
        <p className="text-sm text-kumo-subtle">
          and {hidden}
          {more ? "+" : ""} more {hidden === 1 && !more ? site.words.one : site.words.many}
        </p>
      )}
    </>
  );
}

/** Where a post can be opened: EmDash's editor, and the public page when it's live. */
export function EntryLinks({ collection, id, liveUrl }: { collection: string; id: string; liveUrl: string | null | undefined }) {
  return (
    <span className="flex flex-wrap items-center gap-3">
      <ExternalLink href={editorUrl(collection, id)}>Edit in EmDash</ExternalLink>
      {liveUrl && <ExternalLink href={liveUrl}>View live</ExternalLink>}
    </span>
  );
}

/** Asks the server once per page whether Cloudflare Images can fetch this site's images. */
function useImagesReachable(): boolean | null {
  const [reachable, setReachable] = useState<boolean | null>(null);
  useEffect(() => {
    callRoute<{ reachable: boolean | null }>("images-reachable")
      .then((result) => setReachable(result.reachable))
      .catch(() => setReachable(null));
  }, []);
  return reachable;
}

export function ImagesReachableBanner() {
  const [showFix, setShowFix] = useState(false);
  const detailsId = useId();
  if (useImagesReachable() !== false) return null;
  return (
    <Banner
      variant="alert"
      title="Upscaling won't work here: this site's images aren't public."
      action={
        <Button size="sm" variant="ghost" aria-expanded={showFix} aria-controls={detailsId} onClick={() => setShowFix((open) => !open)}>
          {showFix ? "Hide details" : "How to fix"}
        </Button>
      }
      description={
        showFix ? (
          <span id={detailsId}>
            Cloudflare Images downloads each image from its public URL. Here the images are behind Cloudflare Access, or not reachable from
            the internet (like local dev). To test, allow public access to <code>/_emdash/api/media/file/*</code>.
          </span>
        ) : undefined
      }
    />
  );
}

export const TRANSPARENCY_ADVICE =
  "We recommend Topaz Gigapixel High Fidelity 3 for images with transparency, and even then the result may not be perfect.";

/** Shown wherever an image can be deleted: the usage check reads current content and drafts, not older revisions. */
export const REVISIONS_NOTE =
  "Older post revisions aren't checked. If an editor restores a revision that used a deleted image, the image shows as missing.";
