import { Banner, Button } from "@cloudflare/kumo";
import { ArrowSquareOutIcon } from "@phosphor-icons/react";
import { useEffect, useId, useState, type SyntheticEvent } from "react";
import { callRoute, editorUrl } from "./admin-api";
import type { MediaPreview, MediaUsage } from "./upscale";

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

const THUMB_SIZES = { sm: "h-10 w-10", md: "h-12 w-16" } as const;

export function Thumbnail({ image, size = "sm" }: { image: Pick<MediaPreview, "fileUrl" | "mimeType">; size?: keyof typeof THUMB_SIZES }) {
  return (
    <img
      src={thumbnailUrl(image.fileUrl, image.mimeType, 160)}
      onError={(event) => fallBackToOriginal(event, image.fileUrl)}
      alt=""
      loading="lazy"
      className={`${THUMB_SIZES[size]} shrink-0 rounded-md bg-kumo-tint object-cover`}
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

export function UsedInList({ entries }: { entries: MediaUsage["entries"] }) {
  return (
    <ul className="grid list-disc gap-0.5 pl-5 text-sm">
      {entries.map((entry) => (
        <li key={`${entry.collection}:${entry.id}`}>
          <a href={editorUrl(entry.collection, entry.id)} target="_blank" rel="noopener noreferrer" className="text-kumo-link">
            {entry.title ?? entry.id}
          </a>
        </li>
      ))}
    </ul>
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

/** Shown wherever an image can be deleted: the usage check reads current content and drafts, not older revisions. */
export const REVISIONS_NOTE =
  "Older post revisions aren't checked. If an editor restores a revision that used a deleted image, the image shows as missing.";
