import {
  Badge,
  Banner,
  Button,
  Checkbox,
  Dialog,
  Empty,
  Input,
  Loader,
  Pagination,
  Radio,
  Select,
  Switch,
  Table,
  Tabs,
  Toasty,
  Tooltip,
  useKumoToastManager,
} from "@cloudflare/kumo";
import { ArrowLeftIcon, ArrowSquareOutIcon, CaretRightIcon, CheckCircleIcon, ImagesIcon, TrashIcon } from "@phosphor-icons/react";
import { apiFetch, parseApiResponse } from "emdash/plugin-utils";
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type SyntheticEvent } from "react";
import { callRoute, editorUrl, errorMessage, RouteError } from "./admin-api";
import { runWithConcurrency } from "./pool";
import { BatchBar, BatchJobsTab, BatchRunPage, useJobsOverview } from "./admin-batch";
import { pluginPageUrl } from "./batch-run";
import { DeleteBar, DeleteDialog, LinkOlderCopies, type DeleteTarget } from "./admin-cleanup";
import { ReplaceBar, ReplaceDialog, type ReplaceOutcome, type ReplacePair } from "./admin-replace";
import { InlineReplace } from "./admin-replace";
import {
  CollectionTag,
  ExternalLink,
  fallBackToOriginal,
  fileType,
  formatBytes,
  formatDate,
  formatDimensions,
  formatMegapixels,
  ImagesReachableBanner,
  MediaFigure,
  REVISIONS_NOTE,
  TRANSPARENCY_ADVICE,
  SiteProvider,
  thumbnailUrl,
  UsedInList,
  useSite,
  useSiteInfo,
  type ContentWords,
} from "./admin-shared";
import {
  archivedOriginalFilename,
  selectionAction,
  effectiveOutputFormat,
  isArchivedOriginal,
  LIBRARY_FILTERS,
  MAX_IMAGES_AT_A_TIME,
  MAX_TARGET_MEGAPIXELS,
  planUpscale,
  AI_GATEWAY_ID_PATTERN,
  CLOUDFLARE_WEBP_MAX_SIDE,
  MAX_OUTPUT_SIDE,
  MAX_SCALE,
  SKIP_REASON_LABELS,
  USAGE_INDEX_FILTERS,
  type LibraryFilterName,
  type OutputFormat,
  type SkipReason,
  type Upscaler,
  type UpscaleSettings,
  hasTypeFilter,
  isUpscaler,
  TRANSPARENT_IMAGE_CODE,
  TRANSPARENT_IMAGE_MESSAGE,
  UPSCALER_INFO,
  UPSCALERS,
} from "./plan";
import type { LibraryImage, LibraryPage, LibrarySort, MediaPreview, MediaUsage, UpscaleResult } from "./upscale";
import { findUsage, type ResolvedUsage, type UsageIndexResponse } from "./usage-index";

const THUMBNAIL_WIDTH = 144;
const THUMBNAIL_HEIGHT = 96;
const PREVIEW_WIDTH = 640;
const CLOUDFLARE_UPSCALE_DOCS = "https://developers.cloudflare.com/images/optimization/features/#upscale";
const SEARCH_DEBOUNCE_MS = 300;

function skipBadgeLabel(reason: SkipReason, targetMegapixels: number): string {
  const labels: Record<SkipReason, string> = {
    "unsupported-type": "Unsupported type",
    "missing-dimensions": "No dimensions",
    "too-large-file": "Over 10 MB",
    "already-at-target": `Already ${targetMegapixels} MP+`,
    "too-small": "Too small",
    "gain-too-small": "Gain too small",
  };
  return labels[reason];
}

// A 16:9 example makes "2 MP" concrete.
function exampleSize(megapixels: number): string {
  const width = Math.round(Math.sqrt((megapixels * 1_000_000 * 16) / 9));
  return `${width}×${Math.round((width * 9) / 16)}`;
}

const UPSCALER_NOTES: Record<Upscaler, string> = {
  "cloudflare-images": `Fast. WebP only, up to ${CLOUDFLARE_WEBP_MAX_SIDE} px per side.`,
  pruna: "May invent detail in small text.",
  "recraft-crisp": `Always ${MAX_SCALE}×, so files are large.`,
  "topaz-standard-2": "PNG or JPEG. Can't read WebP originals.",
  "topaz-high-fidelity-3": "For photos, and the slowest. PNG or JPEG. Can't read WebP originals.",
};

function upscalerNote(upscaler: Upscaler): string {
  const { costPerImage } = UPSCALER_INFO[upscaler];
  return costPerImage === null ? UPSCALER_NOTES[upscaler] : `Workers AI, about $${costPerImage} per image. ${UPSCALER_NOTES[upscaler]}`;
}

function outputFormatLabel(format: OutputFormat, upscaler: Upscaler): string {
  if (format === "webp") return upscaler === "pruna" ? "WebP (quality 90)" : "WebP (lossless)";
  return format === "png" ? "PNG (lossless)" : "JPEG";
}
const MEGAPIXEL_OPTIONS = Array.from({ length: MAX_TARGET_MEGAPIXELS }, (_, index) => index + 1);
const TARGET_ITEMS = Object.fromEntries(MEGAPIXEL_OPTIONS.map((mp) => [String(mp), `${mp} MP`]));
const OUTPUT_FORMAT_LABELS: Record<OutputFormat, string> = { webp: "WebP", png: "PNG", jpeg: "JPEG" };
const FILTER_LABELS: Record<LibraryFilterName, string> = {
  candidates: "Can be upscaled",
  all: "All images",
  unused: "Unused",
  "used-with-copy": "Used, with an upscaled copy",
  "unused-with-copy": "Unused, with an upscaled copy",
};

// The library offers upscaling. Cleanup goes in order: swap copies into posts, then delete what nothing uses.
const VIEW_FILTERS = {
  library: ["candidates", "all"],
  cleanup: ["used-with-copy", "unused-with-copy", "unused"],
} as const satisfies Record<string, readonly LibraryFilterName[]>;
type LibraryView = keyof typeof VIEW_FILTERS;

function filterItems(view: LibraryView, usageIndexReady: boolean): Record<string, string> {
  return Object.fromEntries(
    VIEW_FILTERS[view].map((name) => [
      name,
      USAGE_INDEX_FILTERS.has(name) && !usageIndexReady ? `${FILTER_LABELS[name]} (needs usage tracking)` : FILTER_LABELS[name],
    ]),
  );
}

const EMPTY_TITLES: Record<LibraryFilterName, string> = {
  candidates: "Nothing to upscale",
  all: "No images yet",
  unused: "Every image is used",
  "used-with-copy": "No used images with an upscaled copy",
  "unused-with-copy": "Nothing to clean up",
};

function viewFilter(view: LibraryView, value: string | null): LibraryFilterName {
  const filters: readonly string[] = VIEW_FILTERS[view];
  return LIBRARY_FILTERS.find((name) => name === value && filters.includes(name)) ?? VIEW_FILTERS[view][0];
}
const SORT_ITEMS: Record<LibrarySort, string> = { newest: "Newest first", oldest: "Oldest first", smallest: "Smallest first" };
const LIBRARY_SORTS: readonly LibrarySort[] = ["newest", "oldest", "smallest"];
export interface CleanupSummary {
  counts: Partial<Record<LibraryFilterName, number>> | null;
  olderCopiesChecked: { checkedAt: string; linked: number } | null;
}

function cleanupStepLabel(step: LibraryFilterName, words: ContentWords): string {
  if (step === "used-with-copy") return `1 · Replace in ${words.area}`;
  return step === "unused-with-copy" ? "2 · Ready to delete" : "Unused images";
}

function cleanupStepDescription(step: LibraryFilterName, words: ContentWords): string {
  if (step === "used-with-copy")
    return `Originals still shown or linked in ${words.area}, with an upscaled copy ready. Replace them, and they move to step 2.`;
  if (step === "unused-with-copy") return "Originals nothing uses any more, with an upscaled copy. Delete them once you've checked them.";
  return step === "unused" ? "Images nothing uses, with or without an upscaled copy." : "";
}

function listOf(words: string[], joiner: string): string {
  return words.length > 1 ? `${words.slice(0, -1).join(", ")} ${joiner} ${words.at(-1)}` : (words[0] ?? "");
}

/** The library's subtitle: what the filter shows, and why an image can or can't be upscaled. */
export function libraryDescription(filter: LibraryFilterName, { upscaler, targetMegapixels }: UpscaleSettings): string {
  const { label, inputTypes } = UPSCALER_INFO[upscaler];
  const names: Record<string, string> = { "image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WebP" };
  const types = Object.keys(names).flatMap((type) => (inputTypes.has(type) ? [names[type]!] : []));
  if (filter === "all")
    return `Every image. A tag shows why one can't be upscaled: it's already ${targetMegapixels} MP or more, over 10 MB, too small to reach 1 MP, would gain too little, or isn't a ${listOf(types, "or")}.`;
  return `Images below your ${targetMegapixels} MP target that ${label} can enlarge. Hidden: images already at ${targetMegapixels} MP or more, over 10 MB, too small to reach 1 MP or with too little to gain, and formats other than ${listOf(types, "and")}.`;
}

function CleanupStepLabel({ step, summary }: { step: LibraryFilterName; summary: CleanupSummary | null }) {
  const count = summary?.counts?.[step];
  return (
    <span className="flex items-center gap-1.5">
      {cleanupStepLabel(step, useSite().words)}
      {count !== undefined && <Badge variant="outline">{count.toLocaleString()}</Badge>}
    </span>
  );
}

// ---------------------------------------------------------------------------
// Media library tab
// ---------------------------------------------------------------------------

interface LibraryQuery {
  page: number;
  search: string;
  /** A collection slug, or "" for all. */
  collection: string;
  filter: LibraryFilterName;
  sort: LibrarySort;
}

/** The library route's input: the collection is left out when it's "all" or the view has no type filter. */
function libraryFilter({ search, collection, filter, sort }: LibraryQuery) {
  return { search, filter, sort, ...(collection && hasTypeFilter(filter) ? { collection } : {}) };
}

type LibraryResponse = LibraryPage & { perPage: number; usageIndexReady: boolean };

interface LibraryTabProps {
  view: LibraryView;
  settings: UpscaleSettings;
  query: LibraryQuery;
  /** Changes whenever the query comes from the URL instead of this tab. */
  urlVersion: number;
  onQueryChange: (query: LibraryQuery) => void;
  onSelect: (image: LibraryImage) => void;
  /** The link that opens an image, so rows can be opened in a new tab. */
  imageHref: (image: LibraryImage) => string;
  /** Picked images for a batch, by id, with their filenames. Kept while the search changes. */
  selection: Map<string, string>;
  onSelectionChange: (selection: Map<string, string>) => void;
  /** Original → copy for every image seen in the replace view, so picks from other pages and tab visits still resolve. */
  pairsSeen: Map<string, ReplacePair>;
  allMatching: boolean;
  onAllMatchingChange: (allMatching: boolean) => void;
  queueEnabled: boolean;
  /** Cleanup step counts and the last "Find older copies" run; null until loaded. */
  cleanupSummary: CleanupSummary | null;
  /** Called after anything that changes what the Cleanup steps hold. */
  onCleanupChanged: () => void;
}

function RowThumbnail({ image }: { image: Pick<LibraryImage, "fileUrl" | "mimeType"> }) {
  return (
    <img
      src={thumbnailUrl(image.fileUrl, image.mimeType, THUMBNAIL_WIDTH * 2)}
      onError={(event) => fallBackToOriginal(event, image.fileUrl)}
      alt=""
      loading="lazy"
      width={THUMBNAIL_WIDTH}
      height={THUMBNAIL_HEIGHT}
      className="h-24 w-36 shrink-0 rounded-md bg-kumo-tint object-contain p-1"
    />
  );
}

const ROW_USAGE_LIMIT = 20;
const ROW_USAGE_AT_A_TIME = 4;
type RowUsageEntry = { entries: MediaUsage["entries"]; more: boolean } | { error: true };

/** The posts using each listed image, read from EmDash's usage index (the replace view needs it complete anyway). */
function useRowUsage(ids: string[], enabled: boolean, refreshKey: number): Map<string, RowUsageEntry> {
  const [usage, setUsage] = useState<Map<string, RowUsageEntry>>(new Map());
  const key = enabled && ids.length > 0 ? `${refreshKey}:${ids.join(",")}` : "";
  useEffect(() => {
    setUsage(new Map());
    if (!key) return;
    let cancelled = false;
    void runWithConcurrency(
      key.slice(key.indexOf(":") + 1).split(","),
      ROW_USAGE_AT_A_TIME,
      async (id) => {
        let entry: RowUsageEntry;
        try {
          const response = await apiFetch(`/_emdash/api/media/${encodeURIComponent(id)}/usage?limit=${ROW_USAGE_LIMIT}`);
          const index = await parseApiResponse<UsageIndexResponse>(response, "EmDash's media usage index request failed");
          entry = {
            entries: index.items.map((item) => ({ collection: item.collection, id: item.contentId, title: item.title })),
            more: Boolean(index.nextCursor),
          };
        } catch {
          entry = { error: true };
        }
        if (!cancelled) setUsage((current) => new Map(current).set(id, entry));
      },
      () => cancelled,
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  return usage;
}

function RowUsage({ usage }: { usage: RowUsageEntry | undefined }) {
  const { words } = useSite();
  if (!usage) return <Loader size="sm" aria-label="Loading where it's used" />;
  if ("error" in usage) return <span className="text-sm text-kumo-subtle">Couldn't load</span>;
  const [first] = usage.entries;
  if (!first) return <span className="text-sm text-kumo-subtle">Not shown in {words.area}: linked, or in SEO, widgets or settings</span>;
  const others = usage.entries.length - 1;
  return (
    <span className="flex max-w-xs items-center gap-1 text-sm">
      <a href={editorUrl(first.collection, first.id)} target="_blank" rel="noopener noreferrer" className="truncate text-kumo-link">
        {first.title ?? first.id}
      </a>
      <CollectionTag collection={first.collection} />
      {(others > 0 || usage.more) && (
        <span className="shrink-0 text-kumo-subtle">
          +{others}
          {usage.more ? "+" : ""} more
        </span>
      )}
    </span>
  );
}

// Reading a reason or ticking a box shouldn't open the image.
function stopRowClick(event: SyntheticEvent) {
  event.stopPropagation();
}

/** A plain click opens the image in place; middle, Ctrl or Cmd click open it in a new tab like any link. */
function ImageLink({ href, onOpen, children }: { href: string; onOpen: () => void; children: ReactNode }) {
  const open = (event: MouseEvent<HTMLAnchorElement>) => {
    event.stopPropagation();
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onOpen();
  };
  return (
    <a href={href} onClick={open} className="truncate font-medium text-kumo-default hover:underline">
      {children}
    </a>
  );
}

/** True once `active` has lasted `delayMs`, so quick loads don't flash a spinner. */
function useDelayed(active: boolean, delayMs: number): boolean {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) return setShown(false);
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return shown;
}

function LibraryTab({
  view,
  settings,
  query,
  urlVersion,
  onQueryChange,
  onSelect,
  imageHref,
  selection,
  onSelectionChange,
  pairsSeen,
  allMatching,
  onAllMatchingChange,
  queueEnabled,
  cleanupSummary,
  onCleanupChanged,
}: LibraryTabProps) {
  const [deleting, setDeleting] = useState<DeleteTarget | null>(null);
  const [replaceOne, setReplaceOne] = useState<ReplacePair | null>(null);
  const [data, setData] = useState<LibraryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchText, setSearchText] = useState(query.search);
  const [refreshKey, setRefreshKey] = useState(0);
  const refresh = () => {
    setRefreshKey((key) => key + 1);
    onCleanupChanged();
  };

  useEffect(() => {
    if (searchText.trim() === query.search) return;
    const timer = setTimeout(() => onQueryChange({ ...query, search: searchText.trim(), page: 1 }), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText, query, onQueryChange]);
  // Back, Forward or the sidebar link changed the URL: its search wins over text typed here, including text still waiting.
  useEffect(() => setSearchText(query.search), [urlVersion]);

  const { page, search, collection, filter, sort } = query;
  const site = useSite();
  const slowLoad = useDelayed(loading && !!data, 250);
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    callRoute<LibraryResponse>("library", { page, ...libraryFilter(query) })
      .then((result) => {
        if (cancelled) return;
        // After upscales shrink the candidate list, the current page can end up past the last one.
        if (result.items.length === 0 && result.total > 0 && page > 1) {
          onQueryChange({ ...query, page: Math.ceil(result.total / result.perPage) });
          return;
        }
        setData(result);
        setError(null);
      })
      .catch((err) => !cancelled && setError(errorMessage(err)))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [page, search, collection, filter, sort, refreshKey]);

  const action = selectionAction(filter);
  const cleanup = action === "delete";
  const showsCopy = action !== "upscale";
  const usageIndexMissing = USAGE_INDEX_FILTERS.has(filter) && data?.usageIndexReady === false;
  // Delete views can pick any image, the replace view originals with a copy, the others images that can be upscaled.
  const canSelect = (image: LibraryImage) =>
    action === "delete" ||
    (action === "replace" ? image.copy !== null : planUpscale(image, settings.targetMegapixels, settings.upscaler).upscale);
  const rowUsage = useRowUsage(
    (data?.items ?? []).map((image) => image.id),
    action === "replace",
    refreshKey,
  );
  for (const image of data?.items ?? []) {
    if (!image.copy) continue;
    const usage = rowUsage.get(image.id);
    pairsSeen.set(image.id, { original: image, copy: image.copy, usedIn: usage && "entries" in usage ? usage.entries : undefined });
  }
  // In the replace view an image already has its copy, so opening it goes straight to replacing.
  const openImage = (image: LibraryImage) =>
    action === "replace" && image.copy ? setReplaceOne(pairsSeen.get(image.id) ?? null) : onSelect(image);
  const selectable = (data?.items ?? []).filter(canSelect);
  const pageSelected = selectable.length > 0 && selectable.every((image) => allMatching || selection.has(image.id));
  const pagePartlySelected = !pageSelected && selectable.some((image) => selection.has(image.id));

  const clearSelection = () => {
    onAllMatchingChange(false);
    onSelectionChange(new Map());
  };
  const toggleImage = (image: LibraryImage, checked: boolean) => {
    const next = new Map(selection);
    if (checked) next.set(image.id, image.filename);
    else next.delete(image.id);
    onSelectionChange(next);
  };
  const togglePage = (checked: boolean) => {
    const next = new Map(selection);
    for (const image of selectable) {
      if (checked) next.set(image.id, image.filename);
      else next.delete(image.id);
    }
    onSelectionChange(next);
  };

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <Input
            aria-label="Search by filename or slug"
            placeholder="Search by filename or slug…"
            className="w-full"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </div>
        {site.collections.length > 1 && hasTypeFilter(filter) && (
          <Select
            aria-label="Content type"
            value={collection}
            onValueChange={(value) => onQueryChange({ ...query, page: 1, collection: typeof value === "string" ? value : "" })}
            items={{ "": "All content types", ...Object.fromEntries(site.collections.map((type) => [type.slug, type.label])) }}
          />
        )}
        {view === "library" && (
          <Select
            aria-label="Filter"
            value={filter}
            onValueChange={(value) => onQueryChange({ ...query, page: 1, filter: viewFilter(view, value) })}
            items={filterItems(view, data?.usageIndexReady ?? true)}
          />
        )}
        <Select
          aria-label="Sort"
          value={sort}
          onValueChange={(value) => onQueryChange({ ...query, page: 1, sort: LIBRARY_SORTS.find((sort) => sort === value) ?? "newest" })}
          items={SORT_ITEMS}
        />
      </div>

      {(selection.size > 0 || allMatching) &&
        (action === "replace" ? (
          <ReplaceBar
            selected={selection.size}
            pairs={[...selection.keys()].flatMap((id) => pairsSeen.get(id) ?? [])}
            onClear={clearSelection}
            onReplaced={() => {
              clearSelection();
              refresh();
            }}
          />
        ) : cleanup ? (
          <DeleteBar
            selection={selection}
            matching={allMatching && data ? { filter: libraryFilter(query), total: data.total } : null}
            onClear={clearSelection}
            onDelete={setDeleting}
          />
        ) : (
          <BatchBar
            selection={selection}
            matching={allMatching && data ? { filter: libraryFilter(query), total: data.total } : null}
            settings={settings}
            queueEnabled={queueEnabled}
            onClear={clearSelection}
            jobsUrl={pageUrl("jobs")}
          />
        ))}

      {showsCopy && !usageIndexMissing && filter !== "unused" && cleanupSummary && (
        <LinkOlderCopies checked={cleanupSummary.olderCopiesChecked} onLinked={refresh} />
      )}
      {error && <Banner variant="error" title="Couldn't load images" description={error} />}
      {usageIndexMissing && (
        <Banner
          variant="alert"
          title="This view needs media usage tracking"
          description="EmDash's usage index isn't ready yet (it's stale or still indexing), so the plugin can't tell which images are used without scanning every post for each image. Finish setting up media usage tracking in EmDash's settings, then come back."
        />
      )}

      {loading && !data ? (
        <div className="flex justify-center py-16">
          <Loader aria-label="Loading images" />
        </div>
      ) : usageIndexMissing ? null : data && data.items.length === 0 ? (
        <Empty
          icon={<ImagesIcon size={32} />}
          title={
            search
              ? `No images match "${search}"`
              : collection && hasTypeFilter(filter)
                ? `No images used in ${site.collectionLabel(collection) ?? collection}`
                : EMPTY_TITLES[filter]
          }
          description={
            filter === "candidates"
              ? `Every image is already at ${settings.targetMegapixels} MP or can't be upscaled. Switch to "All images" to see them.`
              : filter === "used-with-copy" || filter === "unused-with-copy"
                ? 'Older copies show here once "Find older copies" links them to their originals.'
                : undefined
          }
        />
      ) : (
        data && (
          <>
            {pageSelected && !allMatching && filter !== "all" && action !== "replace" && data.total > selection.size && (
              <p className="flex flex-wrap items-center gap-2 text-sm text-kumo-subtle">
                Every image on this page is selected.
                <Button size="sm" variant="ghost" onClick={() => onAllMatchingChange(true)}>
                  Select all {data.total} matching images
                </Button>
              </p>
            )}
            {/* Always rendered, so screen readers announce the text when it appears. */}
            <span className="sr-only" role="status">
              {slowLoad ? "Loading images…" : ""}
            </span>
            {slowLoad && (
              <span className="flex items-center gap-2 text-sm text-kumo-subtle" aria-hidden>
                <Loader size="sm" /> Loading images…
              </span>
            )}
            <Table aria-busy={loading} className={slowLoad ? "opacity-50" : undefined}>
              <Table.Header>
                <Table.Row>
                  <Table.Head>
                    <Checkbox
                      aria-label={
                        action === "delete"
                          ? "Select every image on this page"
                          : action === "replace"
                            ? "Select every image on this page that has a copy"
                            : "Select every image on this page that can be upscaled"
                      }
                      checked={pageSelected}
                      indeterminate={pagePartlySelected}
                      disabled={allMatching || selectable.length === 0}
                      onCheckedChange={(checked) => togglePage(checked)}
                    />
                  </Table.Head>
                  {action === "replace" ? (
                    <>
                      <Table.Head>Original → copy</Table.Head>
                      <Table.Head>Used in</Table.Head>
                    </>
                  ) : (
                    <>
                      <Table.Head>
                        <span className="sr-only">Preview</span>
                      </Table.Head>
                      <Table.Head>File</Table.Head>
                      <Table.Head>{action === "upscale" ? "Resolution" : "Size"}</Table.Head>
                      {filter === "unused-with-copy" && <Table.Head>Upscaled copy</Table.Head>}
                      <Table.Head>Uploaded</Table.Head>
                    </>
                  )}
                  <Table.Head>
                    <span className="sr-only">Actions</span>
                  </Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {data.items.map((image) => {
                  const plan = planUpscale(image, settings.targetMegapixels, settings.upscaler);
                  return (
                    <Table.Row key={image.id} className="cursor-pointer" onClick={() => openImage(image)}>
                      <Table.Cell>
                        <span onClick={stopRowClick} onKeyDown={stopRowClick}>
                          <Checkbox
                            aria-label={`Select ${image.filename}`}
                            checked={canSelect(image) && (allMatching || selection.has(image.id))}
                            disabled={!canSelect(image) || allMatching}
                            onCheckedChange={(checked) => toggleImage(image, checked)}
                          />
                        </span>
                      </Table.Cell>
                      {action === "replace" ? (
                        <>
                          <Table.Cell>
                            <span className="flex min-w-0 items-center gap-2">
                              <RowThumbnail image={image} />
                              {image.copy && (
                                <>
                                  <span className="text-kumo-subtle" aria-hidden>
                                    →
                                  </span>
                                  <RowThumbnail image={image.copy} />
                                </>
                              )}
                              <span className="grid min-w-0 max-w-xs gap-0.5" title={image.filename}>
                                <ImageLink href={imageHref(image)} onOpen={() => openImage(image)}>
                                  {image.filename}
                                </ImageLink>
                                <span className="text-xs text-kumo-subtle tabular-nums">
                                  {formatDimensions(image.width, image.height)}
                                  {image.copy && ` → ${formatDimensions(image.copy.width, image.copy.height)}`}
                                </span>
                              </span>
                            </span>
                          </Table.Cell>
                          <Table.Cell>
                            <span onClick={stopRowClick} onKeyDown={stopRowClick}>
                              <RowUsage usage={rowUsage.get(image.id)} />
                            </span>
                          </Table.Cell>
                        </>
                      ) : (
                        <>
                          <Table.Cell>
                            <RowThumbnail image={image} />
                          </Table.Cell>
                          <Table.Cell>
                            <div className="grid max-w-xs gap-0.5" title={image.filename}>
                              <ImageLink href={imageHref(image)} onOpen={() => openImage(image)}>
                                {image.filename}
                              </ImageLink>
                              <span className="flex items-center gap-2 text-xs text-kumo-subtle">
                                {fileType(image.mimeType)} · {formatBytes(image.size)}
                                {isArchivedOriginal(image.filename) && <Badge variant="secondary">Kept original</Badge>}
                              </span>
                              {image.copy && action === "upscale" && (
                                <span className="truncate text-xs text-kumo-subtle" onClick={stopRowClick} onKeyDown={stopRowClick}>
                                  Copy:{" "}
                                  <a href={image.copy.fileUrl} target="_blank" rel="noopener noreferrer" className="text-kumo-link">
                                    {image.copy.filename}
                                  </a>
                                </span>
                              )}
                            </div>
                          </Table.Cell>
                          <Table.Cell className="whitespace-nowrap tabular-nums">
                            {action !== "upscale" ? (
                              <>
                                <div>{formatDimensions(image.width, image.height)}</div>
                                <div className="text-xs text-kumo-subtle">{formatMegapixels(image.width, image.height)}</div>
                              </>
                            ) : plan.upscale ? (
                              <>
                                <div>
                                  {formatDimensions(image.width, image.height)} <span className="text-kumo-subtle">→</span>{" "}
                                  <span className="font-medium">{formatDimensions(plan.outputWidth, plan.outputHeight)}</span>
                                </div>
                                <div className="text-xs text-kumo-subtle">
                                  {formatMegapixels(image.width, image.height)} → {formatMegapixels(plan.outputWidth, plan.outputHeight)} ·{" "}
                                  {plan.scale.toFixed(1)}× larger
                                </div>
                                {image.transparent && (
                                  <span onClick={stopRowClick} onKeyDown={stopRowClick}>
                                    <Tooltip content={TRANSPARENT_IMAGE_MESSAGE}>
                                      <Badge variant="secondary">Has transparency</Badge>
                                    </Tooltip>
                                  </span>
                                )}
                              </>
                            ) : (
                              <>
                                <div>{formatDimensions(image.width, image.height)}</div>
                                <span onClick={stopRowClick} onKeyDown={stopRowClick}>
                                  <Tooltip content={SKIP_REASON_LABELS[plan.reason]}>
                                    <Badge variant="secondary">{skipBadgeLabel(plan.reason, settings.targetMegapixels)}</Badge>
                                  </Tooltip>
                                </span>
                              </>
                            )}
                          </Table.Cell>
                          {filter === "unused-with-copy" && (
                            <Table.Cell className="whitespace-nowrap">
                              {image.copy && (
                                <span className="flex items-center gap-2" onClick={stopRowClick} onKeyDown={stopRowClick}>
                                  <RowThumbnail image={image.copy} />
                                  <span className="grid max-w-60 gap-0.5">
                                    <a
                                      href={image.copy.fileUrl}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="truncate text-kumo-link"
                                      title={image.copy.filename}
                                    >
                                      {image.copy.filename}
                                    </a>
                                    <span className="text-xs text-kumo-subtle tabular-nums">
                                      {formatDimensions(image.copy.width, image.copy.height)}
                                    </span>
                                  </span>
                                </span>
                              )}
                            </Table.Cell>
                          )}
                          <Table.Cell className="whitespace-nowrap text-kumo-subtle">{formatDate(image.createdAt)}</Table.Cell>
                        </>
                      )}
                      {/* The buttons' clicks reach the row, which opens the image. */}
                      <Table.Cell className="text-right">
                        {action === "replace" ? (
                          <Button size="sm" variant="secondary">
                            Replace…
                          </Button>
                        ) : plan.upscale && action === "upscale" ? (
                          <Button size="sm" variant="secondary">
                            Upscale
                          </Button>
                        ) : cleanup ? (
                          <span onClick={stopRowClick} onKeyDown={stopRowClick}>
                            <Button
                              size="sm"
                              variant="ghost"
                              shape="square"
                              className="text-kumo-danger"
                              icon={TrashIcon}
                              aria-label={`Delete ${image.filename}`}
                              onClick={() => setDeleting({ images: [{ id: image.id, filename: image.filename }] })}
                            />
                          </span>
                        ) : (
                          <Button size="sm" variant="ghost" shape="square" icon={CaretRightIcon} aria-label={`View ${image.filename}`} />
                        )}
                      </Table.Cell>
                    </Table.Row>
                  );
                })}
              </Table.Body>
            </Table>
            <Pagination
              page={page}
              setPage={(next) => onQueryChange({ ...query, page: next })}
              perPage={data.perPage}
              totalCount={data.total}
            />
          </>
        )
      )}
      {deleting && (
        <DeleteDialog
          target={deleting}
          imagesAtATime={settings.imagesAtATime}
          onClose={(ran) => {
            setDeleting(null);
            if (!ran) return;
            if ("matching" in deleting) clearSelection();
            else {
              const gone = new Set(deleting.images.map((image) => image.id));
              onSelectionChange(new Map([...selection].filter(([id]) => !gone.has(id))));
            }
            refresh();
          }}
        />
      )}
      {replaceOne && (
        <ReplaceDialog
          pairs={[replaceOne]}
          open
          onClose={() => setReplaceOne(null)}
          onReplaced={(results) => {
            if ([...results.values()].some((result) => !("error" in result))) refresh();
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single image: options and confirmation
// ---------------------------------------------------------------------------

const DETAIL_USAGE_SHOWN = 5;

function DetailUsage({ usage }: { usage: ResolvedUsage }) {
  const { words } = useSite();
  const places = usage.entries.length + usage.otherReferences.length;
  return (
    <div className="grid gap-1">
      <p className="font-medium">
        Used in {places}
        {usage.hasMoreEntries ? "+" : ""} {places === 1 && !usage.hasMoreEntries ? "place" : "places"}
      </p>
      {usage.entries.length > 0 && <UsedInList entries={usage.entries} limit={DETAIL_USAGE_SHOWN} more={usage.hasMoreEntries} />}
      {usage.otherReferences.length > 0 && (
        <p className="text-kumo-subtle">
          {usage.entries.length > 0 ? "Also: " : ""}
          {usage.otherReferences.join(", ")}
        </p>
      )}
      <p className="text-kumo-subtle">
        The upscale is saved as a new image, and this one is kept.
        {usage.entries.length > 0
          ? ` You can swap it into these ${words.many} on the next screen.`
          : " Insert the new image where you need it."}
      </p>
    </div>
  );
}

async function findMediaUsage(mediaId: string): Promise<ResolvedUsage> {
  return findUsage({
    readIndex: async () => {
      const response = await apiFetch(`/_emdash/api/media/${encodeURIComponent(mediaId)}/usage?limit=100`);
      return parseApiResponse<UsageIndexResponse>(response, "EmDash's media usage index request failed");
    },
    scan: (includeContent) => callRoute<MediaUsage>("usage", { mediaId, includeContent }),
  });
}

function useElapsedSeconds(running: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) return;
    setSeconds(0);
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return seconds;
}

/** Original and upscaled copy at the same size, split by a slider, so the difference in sharpness shows. */
function CompareSlider({ before, after }: { before: MediaPreview; after: MediaPreview }) {
  const [position, setPosition] = useState(50);
  const ratio = after.width && after.height ? `${after.width} / ${after.height}` : undefined;
  return (
    // Narrowed for tall images, so the whole comparison and its slider fit on the screen.
    <div
      className="mx-auto grid w-full gap-2"
      style={{ maxWidth: after.width && after.height ? `calc(70vh * ${after.width / after.height})` : undefined }}
    >
      <div className="relative overflow-hidden rounded-md bg-kumo-tint" style={{ aspectRatio: ratio }}>
        <img
          src={thumbnailUrl(after.fileUrl, after.mimeType, PREVIEW_WIDTH * 2)}
          onError={(event) => fallBackToOriginal(event, after.fileUrl)}
          alt={`Upscaled copy: ${after.filename}`}
          className="absolute inset-0 h-full w-full object-contain"
        />
        {/* The original's own file, stretched by the browser, as it looks on a high-resolution screen today. */}
        <img
          src={before.fileUrl}
          alt={`Original: ${before.filename}`}
          className="absolute inset-0 h-full w-full object-contain"
          style={{ clipPath: `inset(0 ${100 - position}% 0 0)` }}
        />
        <span
          className="pointer-events-none absolute inset-y-0 w-0.5 bg-kumo-base shadow-lg"
          style={{ left: `${position}%` }}
          aria-hidden
        />
      </div>
      <input
        type="range"
        min={0}
        max={100}
        value={position}
        onChange={(event) => setPosition(Number(event.target.value))}
        aria-label="Compare: drag left to see more of the upscaled copy"
        aria-valuetext={`${position}% original, ${100 - position}% upscaled copy`}
        className="w-full"
      />
      <div className="flex justify-between gap-2 text-xs text-kumo-subtle tabular-nums">
        <span>Before · {formatDimensions(before.width, before.height)}</span>
        <span>After · {formatDimensions(after.width, after.height)}</span>
      </div>
    </div>
  );
}

/** Original and upscaled copy next to each other, shown at the same size. */
function CompareSideBySide({ before, after }: { before: MediaPreview; after: MediaPreview }) {
  const figure = (label: string, image: MediaPreview, src: string) => (
    <figure className="grid gap-2">
      <img
        src={src}
        onError={(event) => fallBackToOriginal(event, image.fileUrl)}
        alt={`${label}: ${image.filename}`}
        className="w-full rounded-md bg-kumo-tint object-contain"
        style={{ aspectRatio: after.width && after.height ? `${after.width} / ${after.height}` : undefined }}
      />
      <figcaption className="text-xs text-kumo-subtle tabular-nums">
        {label} · {formatDimensions(image.width, image.height)}
      </figcaption>
    </figure>
  );
  return (
    <div className="grid gap-4 md:grid-cols-2">
      {figure("Before", before, before.fileUrl)}
      {figure("After", after, thumbnailUrl(after.fileUrl, after.mimeType, PREVIEW_WIDTH * 2))}
    </div>
  );
}

interface CopyComparisonProps {
  original: LibraryImage;
  copy: MediaPreview;
  usedIn: MediaUsage["entries"];
  onReplaced: (originalDeleted: boolean) => void;
}

/** Shown in place of the preview when the image already has an upscaled copy. */
function CopyComparison({ original, copy, usedIn, onReplaced }: CopyComparisonProps) {
  const [replacing, setReplacing] = useState(false);
  // Passed on once the dialog closes, so its results stay readable.
  const [outcome, setOutcome] = useState<ReplaceOutcome | null>(null);
  const [compareView, setCompareView] = useState("slider");
  const { words } = useSite();
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-base font-semibold">Compare with its upscaled copy</h3>
        <Tabs
          variant="segmented"
          size="sm"
          className="w-fit"
          aria-label="Comparison view"
          value={compareView}
          onValueChange={setCompareView}
          tabs={[
            { value: "slider", label: "Slider" },
            { value: "side-by-side", label: "Side by side" },
          ]}
        />
      </div>
      {compareView === "slider" ? <CompareSlider before={original} after={copy} /> : <CompareSideBySide before={original} after={copy} />}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {usedIn.length > 0 && (
          <Button size="sm" variant="primary" onClick={() => setReplacing(true)}>
            Replace in {words.area}…
          </Button>
        )}
        <ExternalLink href={copy.fileUrl}>Open copy</ExternalLink>
      </div>
      {replacing && (
        <ReplaceDialog
          pairs={[{ original, copy, usedIn }]}
          open
          onClose={() => {
            setReplacing(false);
            if (outcome && !("error" in outcome)) onReplaced(outcome.originalDeleted);
          }}
          onReplaced={(results) => setOutcome(results.get(original.id) ?? null)}
        />
      )}
    </div>
  );
}

interface CompletedUpscale {
  image: LibraryImage;
  result: UpscaleResult;
  deleteRequested: boolean;
  expectedMode: UpscaleResult["mode"];
}

interface ImageDetailProps {
  image: LibraryImage;
  settings: UpscaleSettings;
  onDone: (completed: CompletedUpscale) => void;
  onReplaced: (originalDeleted: boolean) => void;
}

function ImageDetail({ image, settings, onDone, onReplaced }: ImageDetailProps) {
  const [usage, setUsage] = useState<ResolvedUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [target, setTarget] = useState(settings.targetMegapixels);
  const [keepOriginal, setKeepOriginal] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);
  // Known from an earlier check, or found when an upscale is refused; upscaling it then needs a confirmation.
  const [transparent, setTransparent] = useState(image.transparent);
  const toasts = useKumoToastManager();
  // A copy runs without a dialog unless the image is known to be transparent, so the editor can leave the page while it's running.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [runError, setRunError] = useState<string | null>(null);
  const elapsed = useElapsedSeconds(pending);

  useEffect(() => {
    let cancelled = false;
    findMediaUsage(image.id)
      .then((result) => !cancelled && setUsage(result))
      .catch((err) => !cancelled && setUsageError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
  }, [image.id]);

  const inUse = !!usage && (usage.entries.length > 0 || usage.otherReferences.length > 0);
  // Mirrors the server, which re-checks usage and makes the final call.
  const replaces = !!usage && !inUse;
  const deleteOriginal = replaces && !keepOriginal;
  const plan = planUpscale(image, target, settings.upscaler);
  const format = OUTPUT_FORMAT_LABELS[effectiveOutputFormat(settings)];

  const run = useCallback(async () => {
    setPending(true);
    setRunError(null);
    try {
      // Only the dialog runs a known-transparent image, so allowing it here means someone confirmed it.
      const result = await callRoute<UpscaleResult>("upscale", {
        mediaId: image.id,
        targetMegapixels: target,
        deleteOriginal,
        allowTransparent: transparent,
      });
      if (!mounted.current) {
        toasts.add({ title: `Saved an upscaled copy of ${image.filename}`, variant: "success" });
        return;
      }
      setConfirmOpen(false);
      onDone({ image, result, deleteRequested: deleteOriginal, expectedMode: replaces ? "replace" : "new" });
    } catch (err) {
      if (!mounted.current) {
        const description =
          err instanceof RouteError && err.code === TRANSPARENT_IMAGE_CODE
            ? `${errorMessage(err)} Open the image again to confirm the upscale.`
            : errorMessage(err);
        toasts.add({ title: `Couldn't upscale ${image.filename}`, description, variant: "error" });
      } else if (err instanceof RouteError && err.code === TRANSPARENT_IMAGE_CODE) {
        setTransparent(true);
        setConfirmOpen(true);
      } else setRunError(errorMessage(err));
    } finally {
      if (mounted.current) setPending(false);
    }
  }, [image, target, deleteOriginal, replaces, transparent, onDone, toasts]);

  const confirmTitle = transparent
    ? "Upscale an image with transparency?"
    : deleteOriginal
      ? "Upscale and delete the original?"
      : "Replace this image with an upscaled copy?";
  const replaceOutcomes = [
    "Same media item: id, alt text and caption are unchanged",
    deleteOriginal ? "The original file is permanently deleted" : `Original kept as "${archivedOriginalFilename(image.filename)}"`,
    ...(deleteOriginal ? [REVISIONS_NOTE] : []),
  ];
  const outcomes = transparent
    ? [
        "This image has see-through areas, which will likely turn into a solid color, usually white or black",
        TRANSPARENCY_ADVICE,
        ...(replaces ? replaceOutcomes : ["It's used in content, so the upscale is saved as a new copy and the original isn't touched"]),
      ]
    : replaceOutcomes;

  return (
    <div className="grid gap-4">
      <ImagesReachableBanner />

      {/* A comparison gets the full width, with the upscale options under it. */}
      <div className={`grid items-start gap-4 ${image.copy ? "" : "md:grid-cols-2"}`}>
        <section className="grid min-w-0 gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
          {image.copy ? (
            <CopyComparison original={image} copy={image.copy} usedIn={usage?.entries ?? []} onReplaced={onReplaced} />
          ) : (
            <a href={image.fileUrl} target="_blank" rel="noopener noreferrer" className="flex justify-center rounded-md bg-kumo-tint p-2">
              <img
                src={thumbnailUrl(image.fileUrl, image.mimeType, PREVIEW_WIDTH)}
                onError={(event) => fallBackToOriginal(event, image.fileUrl)}
                alt={`Preview of ${image.filename}`}
                className="max-h-64 max-w-full rounded object-contain"
              />
            </a>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-kumo-subtle">
              {fileType(image.mimeType)} · {formatBytes(image.size)} · uploaded {formatDate(image.createdAt)}
            </span>
            <a href={image.fileUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-kumo-link">
              {image.copy ? "Open original" : "Open full size"} <ArrowSquareOutIcon size={14} aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </section>

        <section className="grid gap-4 rounded-lg border border-kumo-line bg-kumo-base p-4">
          <div>
            <h3 className="text-base font-semibold">{image.copy ? "Upscale again" : "Upscale"}</h3>
            <p className="text-sm text-kumo-subtle">
              {settings.upscaler === "cloudflare-images" ? (
                <>
                  Cloudflare Images AI upscaling (ESRGAN model), saved as {format}.{" "}
                  <ExternalLink href={CLOUDFLARE_UPSCALE_DOCS}>Learn more</ExternalLink>
                </>
              ) : (
                `${UPSCALER_INFO[settings.upscaler].label} on Workers AI, saved as ${format}.`
              )}
            </p>
          </div>

          <dl className="flex items-center justify-between gap-3 rounded-lg bg-kumo-tint p-3 tabular-nums">
            <div>
              <dt className="text-xs text-kumo-subtle">Now</dt>
              <dd className="font-semibold">{formatDimensions(image.width, image.height)}</dd>
              <dd className="text-xs text-kumo-subtle">{formatMegapixels(image.width, image.height)}</dd>
            </div>
            <div className="text-sm text-kumo-subtle" aria-hidden>
              {plan.upscale ? `→ ${plan.scale.toFixed(2)}× →` : "→"}
            </div>
            <div className="text-right">
              <dt className="text-xs text-kumo-subtle">After</dt>
              <dd className="font-semibold">{plan.upscale ? formatDimensions(plan.outputWidth, plan.outputHeight) : "Not upscaled"}</dd>
              <dd className="text-xs text-kumo-subtle">{plan.upscale ? formatMegapixels(plan.outputWidth, plan.outputHeight) : ""}</dd>
            </div>
          </dl>

          <Select label="Target" value={String(target)} onValueChange={(value) => setTarget(Number(value))} items={TARGET_ITEMS} />

          {!plan.upscale && (
            <Banner variant="alert" title="This image won't be upscaled at this target" description={SKIP_REASON_LABELS[plan.reason]} />
          )}
          {plan.upscale && transparent && <Banner variant="alert" title="Has transparent areas" description={TRANSPARENT_IMAGE_MESSAGE} />}

          <div className="border-t border-kumo-hairline pt-3 text-sm" aria-live="polite">
            {usageError ? (
              <Banner variant="error" title="Couldn't check where this image is used" description={usageError} />
            ) : !usage ? (
              <div className="flex items-start gap-2">
                <Loader size="sm" aria-hidden />
                <div>
                  <p className="font-medium">Checking where this image is used…</p>
                  <p className="text-kumo-subtle">Can take a few seconds.</p>
                </div>
              </div>
            ) : inUse ? (
              <DetailUsage usage={usage} />
            ) : (
              <div className="grid gap-3">
                <div className="grid gap-1">
                  <p className="font-medium">Not used in content</p>
                  <p className="text-kumo-subtle">The file is replaced in place. The id, alt text and caption are unchanged.</p>
                </div>
                <div className="grid gap-1">
                  <Switch label="Keep original" checked={keepOriginal} onCheckedChange={setKeepOriginal} />
                  <p className="text-kumo-subtle">
                    {keepOriginal ? `Saved as "${archivedOriginalFilename(image.filename)}".` : "The original file will be deleted."}
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* A copy changes nothing that exists, so it starts straight away; replacing in place or a transparent image asks first. */}
          {runError && !confirmOpen && <Banner variant="error" title="Upscale failed" description={runError} />}
          <span className="sr-only" aria-live="polite">
            {pending && !confirmOpen ? "Upscaling…" : ""}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              disabled={!plan.upscale || !usage}
              loading={pending && !confirmOpen}
              onClick={() => (replaces || transparent ? setConfirmOpen(true) : void run())}
            >
              {pending && !confirmOpen ? "Upscaling…" : "Upscale"}
            </Button>
            <span className="text-sm text-kumo-subtle">
              {pending && !confirmOpen ? `${elapsed} s so far. Keep this tab open.` : "Usually 10–30 seconds"}
            </span>
          </div>
        </section>
      </div>

      <Dialog.Root open={confirmOpen} onOpenChange={(open) => !open && !pending && setConfirmOpen(false)} disablePointerDismissal>
        <Dialog className="w-full max-w-md p-6" size="sm">
          <Dialog.Title className="text-lg font-semibold">{pending ? "Upscaling…" : confirmTitle}</Dialog.Title>
          {pending ? (
            <Dialog.Description className="mt-3 flex items-center gap-3 text-kumo-subtle">
              <Loader size="sm" aria-hidden />
              {elapsed} s so far. It usually takes 10–30 seconds; keep this tab open.
            </Dialog.Description>
          ) : (
            <Dialog.Description render={<ul />} className="mt-2 grid list-disc gap-1 pl-4 text-sm text-kumo-subtle">
              {plan.upscale && (
                <li>
                  {formatDimensions(image.width, image.height)} → {formatDimensions(plan.outputWidth, plan.outputHeight)}, saved as {format}
                </li>
              )}
              {outcomes.map((outcome) => (
                <li key={outcome}>{outcome}</li>
              ))}
            </Dialog.Description>
          )}
          {runError && <Banner className="mt-4" variant="error" title="Upscale failed" description={runError} />}
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" disabled={pending} onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button variant={deleteOriginal ? "destructive" : "primary"} loading={pending} onClick={run}>
              {pending ? "Upscaling…" : deleteOriginal ? "Upscale and delete" : transparent ? "Upscale anyway" : "Upscale"}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Result after an upscale
// ---------------------------------------------------------------------------

function resultOutcome({ image, result, deleteRequested, expectedMode }: CompletedUpscale): string {
  if (result.mode === "new" && expectedMode === "replace")
    return "Saved as a new media item instead, because a final check found the image is used in content. The original was kept.";
  if (result.mode === "new")
    return "Saved as a new media item. The original is still used where it was; insert the new image where you need it.";
  if (expectedMode === "new")
    return `A final check found the image isn't used anywhere, so the media item now uses the new file. The original was kept as "${archivedOriginalFilename(image.filename)}".`;
  if (result.originalDeleted) return "The media item now uses the new file. The original was deleted.";
  if (deleteRequested) return "The media item now uses the new file. The original was kept because it's now used in content.";
  return `The media item now uses the new file. The original was kept as "${archivedOriginalFilename(image.filename)}".`;
}

interface ResultViewProps {
  completed: CompletedUpscale;
  backLabel: string;
  findingNext: boolean;
  onNext: () => void;
  onBack: () => void;
}

function ResultView({ completed, backLabel, findingNext, onNext, onBack }: ResultViewProps) {
  const { image, result } = completed;
  const { original, upscaled } = result;
  const usedIn = result.mode === "new" ? result.usage.entries : [];
  const actions = (
    <>
      <Button variant={usedIn.length > 0 ? "secondary" : "primary"} loading={findingNext} onClick={onNext}>
        Next image to upscale
      </Button>
      <Button variant="ghost" onClick={onBack}>
        Back to {backLabel.toLowerCase()}
      </Button>
    </>
  );

  return (
    <section className="grid max-w-3xl gap-4 rounded-lg border border-kumo-line bg-kumo-base p-4">
      <div className="flex items-start gap-2" aria-live="polite">
        <CheckCircleIcon weight="fill" size={20} className="mt-0.5 shrink-0 text-kumo-success" aria-hidden />
        <div>
          <h2 className="font-semibold">
            Upscaled {image.filename} to {formatDimensions(result.width, result.height)}
          </h2>
          <p className="text-sm text-kumo-subtle">{resultOutcome(completed)}</p>
        </div>
      </div>
      <div className={`grid gap-4 ${original ? "sm:grid-cols-2" : ""}`}>
        {original && <MediaFigure label="Before" image={original} />}
        <MediaFigure label="After" image={upscaled} />
      </div>
      {usedIn.length > 0 && original ? (
        <InlineReplace pair={{ original, copy: upscaled }} actions={actions} />
      ) : (
        <>
          {usedIn.length > 0 && (
            <div className="grid gap-1 border-t border-kumo-hairline pt-3">
              <h3 className="text-sm font-semibold">Used in</h3>
              <UsedInList entries={usedIn} />
            </div>
          )}
          <div className="flex flex-wrap gap-2">{actions}</div>
        </>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------

function HowItWorks() {
  return (
    <section className="grid gap-2 rounded-lg border border-kumo-line bg-kumo-tint p-4 text-sm">
      <h2 className="text-base font-semibold">How it works</h2>
      <ul className="grid list-disc gap-1 pl-4 text-kumo-subtle">
        <li>
          Cloudflare Images fetches each image from its public URL, so images behind Cloudflare Access can't be upscaled with it. The
          Workers AI upscalers read the file directly.
        </li>
        <li>
          Images with transparent areas ask for confirmation first: those areas will likely turn into a solid color, usually white or black.
          Batches skip them unless you tick the option, and automatic upscaling always skips them. Animated PNGs are never upscaled.
        </li>
        <li>
          Cloudflare Images saves WebP up to {CLOUDFLARE_WEBP_MAX_SIDE} px per side, so wide images stop there. Pruna and Topaz go up to{" "}
          {MAX_OUTPUT_SIDE} px. Recraft always upscales {MAX_SCALE}×, up to {UPSCALER_INFO["recraft-crisp"].maxOutputSide} px.
        </li>
        <li>Images used in content get a new, upscaled copy that you swap in. Unused images are replaced in place.</li>
        <li>{REVISIONS_NOTE}</li>
      </ul>
    </section>
  );
}

function sameSettings(a: UpscaleSettings, b: UpscaleSettings): boolean {
  return (Object.keys(a) as Array<keyof UpscaleSettings>).every((key) => a[key] === b[key]);
}

function SettingsTab({ settings, onSaved }: { settings: UpscaleSettings; onSaved: (settings: UpscaleSettings) => void }) {
  const toasts = useKumoToastManager();
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [aiBinding, setAiBinding] = useState<boolean | null>(null);
  useEffect(() => {
    callRoute<{ available: boolean }>("ai-binding")
      .then(({ available }) => setAiBinding(available))
      .catch(() => setAiBinding(null));
  }, []);
  const update = <K extends keyof UpscaleSettings>(key: K, value: UpscaleSettings[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));
  const dirty = !sameSettings(draft, settings);
  const info = UPSCALER_INFO[draft.upscaler];
  const usesWorkersAi = draft.upscaler !== "cloudflare-images";
  const gatewayValid = AI_GATEWAY_ID_PATTERN.test(draft.aiGateway);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      // The gateway field is hidden for Cloudflare Images, so an invalid leftover falls back to the saved one.
      const values = gatewayValid ? draft : { ...draft, aiGateway: settings.aiGateway };
      const saved = await callRoute<UpscaleSettings>("settings/save", values);
      onSaved(saved);
      setDraft(saved);
      toasts.add({ title: "Settings saved", variant: "success" });
    } catch (err) {
      setSaveError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="grid gap-4">
      <div className="grid items-start gap-4 md:grid-cols-2">
        <div className="grid gap-4">
          <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
            <div>
              <h2 className="text-base font-semibold">Resolution</h2>
              <p className="text-sm text-kumo-subtle">
                {info.sizing === "fixed"
                  ? `Images below the target are upscaled ${MAX_SCALE}×, up to ${info.maxOutputSide} px per side: ${info.label} can't be given a size.`
                  : `Images below the target are upscaled to it, at most ${MAX_SCALE}× and ${info.maxOutputSide} px per side.`}
                {usesWorkersAi ? "" : " Output is WebP."}
              </p>
            </div>
            <Select
              label="Upscaler"
              value={draft.upscaler}
              onValueChange={(value) => isUpscaler(value) && update("upscaler", value)}
              renderValue={(value) => (isUpscaler(value) ? UPSCALER_INFO[value].label : "")}
              items={Object.fromEntries(
                UPSCALERS.map((upscaler) => {
                  const needsBinding = upscaler !== "cloudflare-images" && aiBinding === false;
                  return [
                    upscaler,
                    {
                      label: (
                        <span className="grid">
                          {UPSCALER_INFO[upscaler].label}
                          <span className="text-xs text-kumo-subtle">
                            {needsBinding ? "Needs the AI binding in the wrangler config" : upscalerNote(upscaler)}
                          </span>
                        </span>
                      ),
                      disabled: needsBinding,
                    },
                  ];
                }),
              )}
            />
            <Radio.Group
              legend="Target"
              appearance="segmented"
              orientation="horizontal"
              value={String(draft.targetMegapixels)}
              onValueChange={(value) => update("targetMegapixels", Number(value))}
              description={
                info.sizing === "fixed" ? "Only decides which images are upscaled." : `About ${exampleSize(draft.targetMegapixels)} at 16:9`
              }
            >
              {MEGAPIXEL_OPTIONS.map((mp) => (
                <Radio.Item key={mp} value={String(mp)} label={`${mp} MP`} />
              ))}
            </Radio.Group>
            {usesWorkersAi && (
              <>
                <Select
                  label="Output format"
                  value={effectiveOutputFormat(draft)}
                  onValueChange={(value) => {
                    const format = info.formats.find((option) => option === value);
                    if (format) update("outputFormat", format);
                  }}
                  items={Object.fromEntries(info.formats.map((format) => [format, outputFormatLabel(format, draft.upscaler)]))}
                />
                {draft.upscaler === "pruna" && (
                  <div className="grid gap-1">
                    <Switch
                      label="Enhance fine details"
                      checked={draft.enhanceDetails}
                      onCheckedChange={(checked) => update("enhanceDetails", checked)}
                    />
                    <p className="text-sm text-kumo-subtle">Sharper textures, but the model may invent detail in small text or diagrams.</p>
                  </div>
                )}
                <Input
                  label="AI Gateway"
                  value={draft.aiGateway}
                  onChange={(event) => update("aiGateway", event.target.value.trim())}
                  error={gatewayValid ? undefined : "Letters, numbers, dashes and underscores, up to 64 characters."}
                  description={`${info.label} is billed through this gateway's AI Gateway credits, so it needs authentication on and Unified billing. "default" is created on first use.`}
                />
              </>
            )}
          </section>

          <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
            <div>
              <h2 className="text-base font-semibold">Batch upscaling</h2>
              <p className="text-sm text-kumo-subtle">For batches in the browser and on the server queue, and for automatic upscaling.</p>
            </div>
            <Radio.Group
              legend="Images at a time"
              appearance="segmented"
              orientation="horizontal"
              value={String(draft.imagesAtATime)}
              onValueChange={(value) => update("imagesAtATime", Number(value))}
            >
              {Array.from({ length: MAX_IMAGES_AT_A_TIME }, (_, index) => (
                <Radio.Item key={index} value={String(index + 1)} label={String(index + 1)} />
              ))}
            </Radio.Group>
          </section>
        </div>

        <div className="grid gap-4">
          <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
            <div>
              <h2 className="text-base font-semibold">Automatic upscaling</h2>
              <p className="text-sm text-kumo-subtle">Runs on the server queue shortly after each upload.</p>
            </div>
            <div className="grid gap-1">
              <Switch
                label="Upscale new uploads"
                checked={draft.autoUpscale}
                onCheckedChange={(checked) => update("autoUpscale", checked)}
              />
              <p className="text-sm text-kumo-subtle">Only images below the target.</p>
            </div>
            <div className="grid gap-1 pl-7">
              <Switch
                label="Delete originals after 24 hours"
                checked={draft.autoUpscale && draft.autoDeleteOriginal}
                disabled={!draft.autoUpscale}
                onCheckedChange={(checked) => update("autoDeleteOriginal", checked)}
              />
              <p className="text-sm text-kumo-subtle">Skipped if the original is used in content by then. {REVISIONS_NOTE}</p>
            </div>
          </section>

          <HowItWorks />
        </div>
      </div>

      {(dirty || saving) && (
        <div className="sticky bottom-4 grid gap-2 rounded-lg border border-kumo-line bg-kumo-base px-4 py-2 shadow-lg">
          {saveError && (
            <div role="alert">
              <Banner variant="error" title="Couldn't save settings" description={saveError} />
            </div>
          )}
          <div className="flex items-center justify-between gap-3">
            <span className="text-sm text-kumo-subtle">Unsaved changes</span>
            <span className="flex gap-2">
              <Button
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  setDraft(settings);
                  setSaveError(null);
                }}
              >
                Discard
              </Button>
              <Button variant="primary" loading={saving} disabled={usesWorkersAi && !gatewayValid} onClick={save}>
                Save changes
              </Button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

/** Sidebar entries, listed in index.ts too. Old `?tab=` links still land on the right page. */
const PAGE_PATHS = { library: "/library", cleanup: "/cleanup", jobs: "/jobs", settings: "/settings" } as const;
type PageName = keyof typeof PAGE_PATHS;
const PAGE_TITLES: Record<PageName, string> = { library: "Media library", cleanup: "Cleanup", jobs: "Batch jobs", settings: "Settings" };

function pageUrl(page: PageName): string {
  return pluginPageUrl(window.location.pathname, PAGE_PATHS[page]);
}

/** The library query and the open image live in the URL, so reloads, shared links and Back work. */
export function readUrlState(view: LibraryView, search: string): { query: LibraryQuery; imageId: string | null } {
  const params = new URLSearchParams(search);
  const page = Number(params.get("page"));
  return {
    imageId: params.get("image"),
    query: {
      page: Number.isInteger(page) && page > 0 ? page : 1,
      search: params.get("q") ?? "",
      collection: params.get("type") ?? "",
      filter: viewFilter(view, params.get("filter")),
      sort: LIBRARY_SORTS.find((sort) => sort === params.get("sort")) ?? "newest",
    },
  };
}

/** The query string for a library view, leaving out defaults; "" when everything is default. */
export function urlSearch(view: LibraryView, query: LibraryQuery, imageId: string | null): string {
  const params = new URLSearchParams();
  if (query.filter !== VIEW_FILTERS[view][0]) params.set("filter", query.filter);
  if (query.search) params.set("q", query.search);
  if (query.collection && hasTypeFilter(query.filter)) params.set("type", query.collection);
  if (query.sort !== "newest") params.set("sort", query.sort);
  if (query.page > 1) params.set("page", String(query.page));
  if (imageId) params.set("image", imageId);
  return params.size > 0 ? `?${params}` : "";
}

function urlFor(view: LibraryView, query: LibraryQuery, imageId: string | null): string {
  return `${window.location.pathname}${urlSearch(view, query, imageId)}${window.location.hash}`;
}

// The router can deliver popstate or run effects just before it swaps pages; leave other pages' URLs alone.
function onPage(view: LibraryView): boolean {
  return window.location.pathname.replace(/\/+$/, "").endsWith(PAGE_PATHS[view]);
}

// Marks history entries this page pushed, so its own Back button can pop them instead of adding another.
const IMAGE_ENTRY = "imageUpscaleImage";

interface HistoryWindow {
  history: Pick<History, "state" | "pushState" | "replaceState" | "back">;
  location: Pick<Location, "search">;
}

/**
 * Puts an opened image in history. `replace` swaps it in the same entry, so Back still returns to the list.
 * Opening the image that's already shown adds nothing, so a double call can't leave Back on the same image.
 */
export function showImageEntry(win: HistoryWindow, url: string, imageId: string, replace = false): void {
  if (!replace && new URLSearchParams(win.location.search).get("image") === imageId) return;
  const state = { ...win.history.state, [IMAGE_ENTRY]: replace ? win.history.state?.[IMAGE_ENTRY] : true };
  if (replace) win.history.replaceState(state, "", url);
  else win.history.pushState(state, "", url);
}

/** Goes Back when this page pushed the image's entry; false when there's none and the caller closes it in place. */
export function leaveImageEntry(win: HistoryWindow): boolean {
  if (!win.history.state?.[IMAGE_ENTRY]) return false;
  win.history.back();
  return true;
}

/** Opening an image pushes a history entry; the browser's Back returns to the list through popstate. */
function useImageUrl(view: LibraryView) {
  const [initial] = useState(() => readUrlState(view, window.location.search));
  const [query, setQuery] = useState(initial.query);
  const [imageId, setImageId] = useState(initial.imageId);
  const [urlVersion, setUrlVersion] = useState(0);
  useEffect(() => {
    const sync = () => {
      if (!onPage(view)) return;
      const state = readUrlState(view, window.location.search);
      setQuery(state.query);
      setImageId(state.imageId);
      setUrlVersion((version) => version + 1);
    };
    // The sidebar link to this same page only pushes a URL, which fires no popstate.
    const syncPush = (event: Event & { navigationType?: string }) => event.navigationType === "push" && sync();
    const { navigation } = window as { navigation?: EventTarget }; // Not in TypeScript's DOM types yet.
    window.addEventListener("popstate", sync);
    navigation?.addEventListener("currententrychange", syncPush);
    return () => {
      window.removeEventListener("popstate", sync);
      navigation?.removeEventListener("currententrychange", syncPush);
    };
  }, [view]);
  // replaceState keeps the admin router's history entry and state.
  useEffect(() => {
    if (!onPage(view)) return;
    const url = urlFor(view, query, imageId);
    if (url !== `${window.location.pathname}${window.location.search}${window.location.hash}`)
      window.history.replaceState(window.history.state, "", url);
  }, [view, query, imageId]);
  const open = useCallback(
    (id: string, { replace = false } = {}) => {
      showImageEntry(window, urlFor(view, query, id), id, replace);
      setImageId(id);
    },
    [view, query],
  );
  const close = useCallback(() => {
    if (!leaveImageEntry(window)) setImageId(null);
  }, []);
  return { query, setQuery, imageId, urlVersion, open, close, href: (id: string) => urlFor(view, query, id) };
}

function useSettings() {
  const [settings, setSettings] = useState<UpscaleSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    callRoute<UpscaleSettings>("settings")
      .then(setSettings)
      .catch((err) => setError(errorMessage(err)));
  }, []);
  return { settings, setSettings, error };
}

function PageLoader() {
  return (
    <div className="flex justify-center py-16">
      <Loader aria-label="Loading" />
    </div>
  );
}

interface PageHeaderProps {
  page: PageName;
  settings: UpscaleSettings;
  subtitle?: ReactNode;
  tabs?: ReactNode;
}

function PageHeader({ page, settings, subtitle, tabs }: PageHeaderProps) {
  return (
    <header className="grid gap-3 border-b border-kumo-line pb-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 max-w-3xl gap-1">
          <h1 className="text-2xl font-semibold">{PAGE_TITLES[page]}</h1>
          {subtitle && <p className="break-words text-sm text-kumo-subtle">{subtitle}</p>}
        </div>
        <Badge variant="secondary">
          {UPSCALER_INFO[settings.upscaler].label} · target {settings.targetMegapixels} MP
        </Badge>
      </div>
      {tabs}
    </header>
  );
}

interface PageShellProps {
  children: (settings: UpscaleSettings, setSettings: (settings: UpscaleSettings) => void) => ReactNode;
}

/** Each sidebar page: the settings and site info every page needs, and toasts. */
function PageShell({ children }: PageShellProps) {
  const { settings, setSettings, error } = useSettings();
  const site = useSiteInfo();
  if (error) return <Banner variant="error" title="Couldn't load the image upscale plugin" description={error} />;
  if (!settings || !site) return <PageLoader />;
  return (
    // Plugin pages bundle their own copy of Kumo, which can't see the admin's toast provider.
    <Toasty>
      <SiteProvider value={site}>
        <div className="grid gap-6">{children(settings, setSettings)}</div>
      </SiteProvider>
    </Toasty>
  );
}

/** The image `imageId` names: the one clicked if it's that one, otherwise loaded by id, and again when `version` changes. */
function useOpenImage(imageId: string | null, clicked: LibraryImage | null, version: number) {
  const [loaded, setLoaded] = useState<LibraryImage | { error: string } | null>(null);
  const known = clicked && clicked.id === imageId ? clicked : null;
  useEffect(() => {
    setLoaded(null);
    if (!imageId || known) return;
    let cancelled = false;
    callRoute<LibraryImage>("image", { mediaId: imageId })
      .then((image) => !cancelled && setLoaded(image))
      .catch((err) => !cancelled && setLoaded({ error: errorMessage(err) }));
    return () => {
      cancelled = true;
    };
  }, [imageId, known, version]);
  return known ?? loaded;
}

function LibraryPageContent({ view, settings }: { view: LibraryView; settings: UpscaleSettings }) {
  const toasts = useKumoToastManager();
  const url = useImageUrl(view);
  const [clicked, setClicked] = useState<LibraryImage | null>(null);
  const [imageVersion, setImageVersion] = useState(0);
  const image = useOpenImage(url.imageId, clicked, imageVersion);
  // The clicked row is only a head start: once it's left, it may be upscaled or replaced, so opening it again loads it fresh.
  useEffect(() => {
    if (clicked && clicked.id !== url.imageId) setClicked(null);
  }, [clicked, url.imageId]);
  const [completed, setCompleted] = useState<CompletedUpscale | null>(null);
  const [findingNext, setFindingNext] = useState(false);
  const [selection, setSelection] = useState<Map<string, string>>(new Map());
  const pairsSeen = useRef(new Map<string, ReplacePair>()).current;
  const [allMatching, setAllMatching] = useState(false);
  const { queueEnabled } = useJobsOverview(view);
  const [cleanupSummary, setCleanupSummary] = useState<CleanupSummary | null>(null);
  const [cleanupVersion, setCleanupVersion] = useState(0);
  const onCleanupChanged = useCallback(() => setCleanupVersion((version) => version + 1), []);
  useEffect(() => {
    if (view !== "cleanup") return;
    let cancelled = false;
    callRoute<CleanupSummary>("cleanup/summary")
      .then((summary) => !cancelled && setCleanupSummary(summary))
      // The counts are a hint; the steps work without them.
      .catch(() => !cancelled && setCleanupSummary((current) => current ?? { counts: null, olderCopiesChecked: null }));
    return () => {
      cancelled = true;
    };
  }, [view, cleanupVersion]);
  // "All matching" belongs to one search and filter.
  useEffect(() => setAllMatching(false), [url.query.search, url.query.filter, url.query.collection]);
  const action = selectionAction(url.query.filter);
  useEffect(() => setSelection(new Map()), [action]);
  // A result belongs to the image it was made from; Back or another image leaves it.
  useEffect(() => {
    if (completed && completed.image.id !== url.imageId) setCompleted(null);
  }, [completed, url.imageId]);
  // Originals kept in "new copy" mode stay below target, so "Next image" has to skip them.
  const upscaledIds = useRef(new Set<string>());

  const openImage = useCallback(
    (next: LibraryImage, options?: { replace?: boolean }) => {
      setClicked(next);
      url.open(next.id, options);
    },
    [url],
  );

  const handleDone = useCallback((done: CompletedUpscale) => {
    upscaledIds.current.add(done.image.id).add(done.result.mediaId);
    setCleanupVersion((version) => version + 1);
    setCompleted(done);
  }, []);

  const handleReplaced = (originalDeleted: boolean) => {
    onCleanupChanged();
    if (originalDeleted) {
      setSelection((current) => new Map([...current].filter(([id]) => id !== url.imageId)));
      url.close();
      return;
    }
    setClicked(null);
    setImageVersion((version) => version + 1);
  };

  const openNextCandidate = useCallback(async () => {
    setFindingNext(true);
    try {
      // shortcut: only scans the first page of candidates; page through if editors keep 25+ in-use originals.
      const firstPage = await callRoute<LibraryResponse>("library", {
        ...libraryFilter(url.query),
        search: "",
        filter: "candidates",
        page: 1,
      });
      const next = firstPage.items.find((candidate) => !upscaledIds.current.has(candidate.id));
      if (next) openImage(next, { replace: true });
      else toasts.add({ title: "No more images to upscale", variant: "success" });
    } catch (err) {
      toasts.add({ title: "Couldn't find the next image", description: errorMessage(err), variant: "error" });
    } finally {
      setFindingNext(false);
    }
  }, [url.query, openImage, toasts]);

  const site = useSite();
  const backLabel = PAGE_TITLES[view];
  const openName = completed ? completed.image.filename : image && !("error" in image) ? image.filename : null;
  const subtitle = url.imageId
    ? openName && (
        <>
          Viewing <span className="font-medium text-kumo-default">{openName}</span>
        </>
      )
    : view === "cleanup"
      ? cleanupStepDescription(url.query.filter, site.words)
      : libraryDescription(url.query.filter, settings);
  const cleanupTabs = view === "cleanup" && !url.imageId && (
    <Tabs
      variant="segmented"
      className="w-fit max-w-full"
      aria-label="Cleanup step"
      value={url.query.filter}
      onValueChange={(value) => url.setQuery({ ...url.query, page: 1, filter: viewFilter(view, value) })}
      tabs={VIEW_FILTERS.cleanup.map((step) => ({ value: step, label: <CleanupStepLabel step={step} summary={cleanupSummary} /> }))}
    />
  );
  const content = () => {
    if (completed) {
      return (
        <ResultView completed={completed} backLabel={backLabel} findingNext={findingNext} onNext={openNextCandidate} onBack={url.close} />
      );
    }
    if (url.imageId) {
      if (!image) return <PageLoader />;
      if ("error" in image) {
        return (
          <div className="grid gap-4">
            <Button variant="ghost" size="sm" icon={ArrowLeftIcon} className="w-fit" onClick={url.close}>
              {backLabel}
            </Button>
            <Banner variant="error" title="Couldn't open this image" description={image.error} />
          </div>
        );
      }
      return <ImageDetail key={image.id} image={image} settings={settings} onDone={handleDone} onReplaced={handleReplaced} />;
    }
    return (
      <div className="grid gap-4">
        {view === "library" && <ImagesReachableBanner />}
        <LibraryTab
          view={view}
          settings={settings}
          query={url.query}
          urlVersion={url.urlVersion}
          onQueryChange={url.setQuery}
          onSelect={openImage}
          imageHref={(row) => url.href(row.id)}
          selection={selection}
          onSelectionChange={setSelection}
          pairsSeen={pairsSeen}
          allMatching={allMatching}
          onAllMatchingChange={setAllMatching}
          queueEnabled={queueEnabled}
          cleanupSummary={cleanupSummary}
          onCleanupChanged={onCleanupChanged}
        />
      </div>
    );
  };
  return (
    <>
      <PageHeader page={view} settings={settings} subtitle={subtitle} tabs={cleanupTabs} />
      {content()}
    </>
  );
}

/** The plugin's root URL, which before 0.2 held every page and took `?tab=`: sends links to the matching page. */
function RootRedirect() {
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get("tab");
    params.delete("tab");
    const page = tab === "cleanup" || tab === "jobs" || tab === "settings" ? tab : "library";
    window.location.replace(`${pageUrl(page)}${params.size > 0 ? `?${params}` : ""}${window.location.hash}`);
  }, []);
  return <PageLoader />;
}

function LibraryPage() {
  return <PageShell>{(settings) => <LibraryPageContent view="library" settings={settings} />}</PageShell>;
}

function CleanupPage() {
  return <PageShell>{(settings) => <LibraryPageContent view="cleanup" settings={settings} />}</PageShell>;
}

function JobsPage() {
  return (
    <PageShell>
      {(settings) => (
        <>
          <PageHeader page="jobs" settings={settings} subtitle="Batches running on the server queue. Jobs are removed after 30 days." />
          <BatchJobsTab />
        </>
      )}
    </PageShell>
  );
}

function SettingsPage() {
  return (
    <PageShell>
      {(settings, setSettings) => (
        <>
          <PageHeader page="settings" settings={settings} />
          <SettingsTab settings={settings} onSaved={setSettings} />
        </>
      )}
    </PageShell>
  );
}

function BatchRun() {
  const site = useSiteInfo();
  if (!site) return <PageLoader />;
  return (
    <SiteProvider value={site}>
      <BatchRunPage />
    </SiteProvider>
  );
}

export const pages = {
  "/": RootRedirect,
  "/library": LibraryPage,
  "/cleanup": CleanupPage,
  "/jobs": JobsPage,
  "/settings": SettingsPage,
  // Not in the sidebar: the library opens it in a new tab for a browser batch run.
  "/batch-run": BatchRun,
};
