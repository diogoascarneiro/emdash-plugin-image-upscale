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
import { ArrowLeftIcon, ArrowSquareOutIcon, CaretRightIcon, CheckCircleIcon, ImagesIcon } from "@phosphor-icons/react";
import { apiFetch, parseApiResponse } from "emdash/plugin-utils";
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { callRoute, editorUrl, errorMessage } from "./admin-api";
import { runWithConcurrency } from "./pool";
import { BatchBar, BatchJobsTab, BatchRunPage, useJobsOverview } from "./admin-batch";
import { DeleteBar, LinkOlderCopies } from "./admin-cleanup";
import { ReplaceBar, ReplaceDialog, type ReplacePair } from "./admin-replace";
import { InlineReplace } from "./admin-replace";
import {
  fallBackToOriginal,
  fileType,
  formatBytes,
  formatDate,
  formatDimensions,
  formatMegapixels,
  ImagesReachableBanner,
  MediaFigure,
  REVISIONS_NOTE,
  thumbnailUrl,
  UsedInList,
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
  SKIP_REASON_LABELS,
  USAGE_INDEX_FILTERS,
  type LibraryFilterName,
  type OutputFormat,
  type SkipReason,
  type Upscaler,
  type UpscaleSettings,
} from "./plan";
import type { LibraryImage, LibraryPage, LibrarySort, MediaUsage, UpscaleResult } from "./upscale";
import { findUsage, type ResolvedUsage, type UsageIndexResponse } from "./usage-index";

const THUMBNAIL_WIDTH = 80;
const PREVIEW_WIDTH = 640;
const SEARCH_DEBOUNCE_MS = 300;

function skipBadgeLabel(reason: SkipReason, targetMegapixels: number): string {
  const labels: Record<SkipReason, string> = {
    "unsupported-type": "Unsupported type",
    "missing-dimensions": "No dimensions",
    "too-large-file": "Over 10 MB",
    "has-transparency": "Has transparency",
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

const UPSCALER_LABELS: Record<Upscaler, string> = {
  "cloudflare-images": "Cloudflare Images",
  pruna: "Pruna (Workers AI)",
};
const MEGAPIXEL_OPTIONS = Array.from({ length: MAX_TARGET_MEGAPIXELS }, (_, index) => index + 1);
const TARGET_ITEMS = Object.fromEntries(MEGAPIXEL_OPTIONS.map((mp) => [String(mp), `${mp} MP`]));
const OUTPUT_FORMAT_LABELS: Record<OutputFormat, string> = { webp: "WebP", png: "PNG" };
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

const CLEANUP_STEP_LABELS: Partial<Record<LibraryFilterName, string>> = {
  "used-with-copy": "1 · Replace in posts",
  "unused-with-copy": "2 · Delete replaced",
  unused: "Unused images",
};
const CLEANUP_STEP_DESCRIPTIONS: Partial<Record<LibraryFilterName, string>> = {
  "used-with-copy": "Originals still used in posts that have an upscaled copy. Replace them, and they move to step 2.",
  "unused-with-copy": "Originals nothing uses any more, with an upscaled copy. Delete them once you've checked them.",
  unused: "Images nothing uses, with or without an upscaled copy.",
};

function CleanupStepLabel({ step, summary }: { step: LibraryFilterName; summary: CleanupSummary | null }) {
  const count = summary?.counts?.[step];
  return (
    <span className="flex items-center gap-1.5">
      {CLEANUP_STEP_LABELS[step]}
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
  filter: LibraryFilterName;
  sort: LibrarySort;
}

type LibraryResponse = LibraryPage & { perPage: number; usageIndexReady: boolean };

interface LibraryTabProps {
  view: LibraryView;
  settings: UpscaleSettings;
  query: LibraryQuery;
  onQueryChange: (query: LibraryQuery) => void;
  onSelect: (image: LibraryImage) => void;
  /** Picked images for a batch, by id, with their filenames. Kept while the search changes. */
  selection: Map<string, string>;
  onSelectionChange: (selection: Map<string, string>) => void;
  /** Original → copy for every image seen in the replace view, so picks from other pages and tab visits still resolve. */
  pairsSeen: Map<string, ReplacePair>;
  allMatching: boolean;
  onAllMatchingChange: (allMatching: boolean) => void;
  queueEnabled: boolean;
  onQueued: () => void;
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
      height={THUMBNAIL_WIDTH}
      className="h-10 w-10 shrink-0 rounded-md object-cover"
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
  if (!usage) return <Loader size="sm" aria-label="Loading where it's used" />;
  if ("error" in usage) return <span className="text-sm text-kumo-subtle">Couldn't load</span>;
  const [first] = usage.entries;
  if (!first) return <span className="text-sm text-kumo-subtle">Not in posts (SEO, widgets or settings)</span>;
  const others = usage.entries.length - 1;
  return (
    <span className="flex max-w-xs items-center gap-1 text-sm">
      <a href={editorUrl(first.collection, first.id)} target="_blank" rel="noopener noreferrer" className="truncate text-kumo-link">
        {first.title ?? first.id}
      </a>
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

function LibraryTab({
  view,
  settings,
  query,
  onQueryChange,
  onSelect,
  selection,
  onSelectionChange,
  pairsSeen,
  allMatching,
  onAllMatchingChange,
  queueEnabled,
  onQueued,
  cleanupSummary,
  onCleanupChanged,
}: LibraryTabProps) {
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

  const { page, search, filter, sort } = query;
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    callRoute<LibraryResponse>("library", { page, search, filter, sort })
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
  }, [page, search, filter, sort, refreshKey]);

  const action = selectionAction(filter);
  const cleanup = action === "delete";
  const showsCopy = action !== "upscale";
  const usageIndexMissing = USAGE_INDEX_FILTERS.has(filter) && data?.usageIndexReady === false;
  // Delete views can pick any image, the replace view originals with a copy, the others images that can be upscaled.
  const canSelect = (image: LibraryImage) =>
    action === "delete" || (action === "replace" ? image.copy !== null : planUpscale(image, settings.targetMegapixels).upscale);
  for (const image of data?.items ?? []) if (image.copy) pairsSeen.set(image.id, { original: image, copy: image.copy });
  const rowUsage = useRowUsage(
    (data?.items ?? []).map((image) => image.id),
    action === "replace",
    refreshKey,
  );
  // In the replace view an image already has its copy, so opening it goes straight to replacing.
  const openImage = (image: LibraryImage) =>
    action === "replace" && image.copy ? setReplaceOne({ original: image, copy: image.copy }) : onSelect(image);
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
      {view === "cleanup" && (
        <div className="grid gap-2">
          <Tabs
            variant="segmented"
            aria-label="Cleanup step"
            value={filter}
            onValueChange={(value) => onQueryChange({ ...query, page: 1, filter: viewFilter(view, value) })}
            tabs={VIEW_FILTERS.cleanup.map((step) => ({ value: step, label: <CleanupStepLabel step={step} summary={cleanupSummary} /> }))}
          />
          <p className="text-sm text-kumo-subtle">{CLEANUP_STEP_DESCRIPTIONS[filter] ?? ""}</p>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <Input
            aria-label="Search by filename"
            placeholder="Search by filename…"
            className="w-full"
            value={searchText}
            onChange={(event) => setSearchText(event.target.value)}
          />
        </div>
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
            matching={allMatching && data ? { filter: { search, filter, sort }, total: data.total } : null}
            imagesAtATime={settings.imagesAtATime}
            onClear={clearSelection}
            onDeleted={() => {
              clearSelection();
              refresh();
            }}
          />
        ) : (
          <BatchBar
            selection={selection}
            matching={allMatching && data ? { filter: { search, filter, sort }, total: data.total } : null}
            settings={settings}
            queueEnabled={queueEnabled}
            onClear={clearSelection}
            onQueued={onQueued}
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
          title={search ? `No images match "${search}"` : EMPTY_TITLES[filter]}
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
            <Table aria-busy={loading}>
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
                  const plan = planUpscale(image, settings.targetMegapixels);
                  return (
                    <Table.Row key={image.id} className="group cursor-pointer" onClick={() => openImage(image)}>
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
                              <span className="grid min-w-0 max-w-xs gap-0.5">
                                <span className="truncate font-medium" title={image.filename}>
                                  {image.filename}
                                </span>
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
                            <div className="grid max-w-xs gap-0.5">
                              <span className="truncate font-medium" title={image.filename}>
                                {image.filename}
                              </span>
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
                                  <span className="grid max-w-[14rem] gap-0.5">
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
                      <Table.Cell className="text-right">
                        {action === "replace" ? (
                          <Button size="sm" variant="secondary" onClick={() => openImage(image)}>
                            Replace…
                          </Button>
                        ) : plan.upscale && action === "upscale" ? (
                          // Shown on the hovered or focused row only, so the page isn't a column of buttons.
                          <Button
                            size="sm"
                            variant="secondary"
                            className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100"
                            onClick={() => openImage(image)}
                          >
                            Upscale
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            shape="square"
                            icon={CaretRightIcon}
                            aria-label={`View ${image.filename}`}
                            onClick={() => openImage(image)}
                          />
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
  const places = usage.entries.length + usage.otherReferences.length;
  const hidden = usage.entries.length - DETAIL_USAGE_SHOWN;
  return (
    <div className="grid gap-1">
      <p className="font-medium">
        Used in {places}
        {usage.hasMoreEntries ? "+" : ""} {places === 1 && !usage.hasMoreEntries ? "place" : "places"}
      </p>
      {usage.entries.length > 0 && <UsedInList entries={usage.entries.slice(0, DETAIL_USAGE_SHOWN)} />}
      {(hidden > 0 || usage.hasMoreEntries) && (
        <p className="text-kumo-subtle">
          and {Math.max(hidden, 0)}
          {usage.hasMoreEntries ? "+" : ""} more posts
        </p>
      )}
      {usage.otherReferences.length > 0 && (
        <p className="text-kumo-subtle">
          {usage.entries.length > 0 ? "Also: " : ""}
          {usage.otherReferences.join(", ")}
        </p>
      )}
      <p className="text-kumo-subtle">
        The upscale is saved as a new image and this one stays.
        {usage.entries.length > 0 ? " You can swap it into these posts on the next screen." : " Insert the new image where you need it."}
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

interface CompletedUpscale {
  image: LibraryImage;
  result: UpscaleResult;
  deleteRequested: boolean;
  expectedMode: UpscaleResult["mode"];
}

interface ImageDetailProps {
  image: LibraryImage;
  settings: UpscaleSettings;
  onBack: () => void;
  onDone: (completed: CompletedUpscale) => void;
}

function ImageDetail({ image, settings, onBack, onDone }: ImageDetailProps) {
  const [usage, setUsage] = useState<ResolvedUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [target, setTarget] = useState(settings.targetMegapixels);
  const [keepOriginal, setKeepOriginal] = useState(true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const toasts = useKumoToastManager();
  // A copy runs without a dialog, so the editor can leave the page while it's running.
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
  const plan = planUpscale(image, target);
  const format = OUTPUT_FORMAT_LABELS[effectiveOutputFormat(settings)];

  const run = useCallback(async () => {
    setPending(true);
    setRunError(null);
    try {
      const result = await callRoute<UpscaleResult>("upscale", { mediaId: image.id, targetMegapixels: target, deleteOriginal });
      if (!mounted.current) {
        toasts.add({ title: `Saved an upscaled copy of ${image.filename}`, variant: "success" });
        return;
      }
      setConfirmOpen(false);
      onDone({ image, result, deleteRequested: deleteOriginal, expectedMode: replaces ? "replace" : "new" });
    } catch (err) {
      if (!mounted.current) toasts.add({ title: `Couldn't upscale ${image.filename}`, description: errorMessage(err), variant: "error" });
      else setRunError(errorMessage(err));
    } finally {
      if (mounted.current) setPending(false);
    }
  }, [image, target, deleteOriginal, replaces, onDone, toasts]);

  const confirmTitle = deleteOriginal ? "Upscale and delete the original?" : "Replace this image with an upscaled copy?";
  const outcomes = [
    "Same media item: id, alt text and caption stay",
    deleteOriginal ? "The original file is permanently deleted" : `Original kept as "${archivedOriginalFilename(image.filename)}"`,
    ...(deleteOriginal ? [REVISIONS_NOTE] : []),
  ];

  return (
    <div className="grid gap-4">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Button variant="ghost" size="sm" icon={ArrowLeftIcon} onClick={onBack}>
          Media library
        </Button>
        <span className="text-kumo-subtle">/</span>
        <h2 className="truncate font-semibold" title={image.filename}>
          {image.filename}
        </h2>
      </div>

      <ImagesReachableBanner />

      <div className="grid items-start gap-4 md:grid-cols-2">
        <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
          <a href={image.fileUrl} target="_blank" rel="noopener noreferrer" className="flex justify-center rounded-md bg-kumo-tint p-2">
            <img
              src={thumbnailUrl(image.fileUrl, image.mimeType, PREVIEW_WIDTH)}
              onError={(event) => fallBackToOriginal(event, image.fileUrl)}
              alt={`Preview of ${image.filename}`}
              className="max-h-64 max-w-full rounded object-contain"
            />
          </a>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-kumo-subtle">
              {fileType(image.mimeType)} · {formatBytes(image.size)} · uploaded {formatDate(image.createdAt)}
            </span>
            <a href={image.fileUrl} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-kumo-link">
              Open full size <ArrowSquareOutIcon size={14} aria-hidden />
              <span className="sr-only">(opens in a new tab)</span>
            </a>
          </div>
        </section>

        <section className="grid gap-4 rounded-lg border border-kumo-line bg-kumo-base p-4">
          <div>
            <h3 className="text-base font-semibold">Upscale</h3>
            <p className="text-sm text-kumo-subtle">
              {UPSCALER_LABELS[settings.upscaler]}, saved as {format}.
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
                  <p className="text-kumo-subtle">The file is replaced in place. The id, alt text and caption stay.</p>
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

          {/* A copy changes nothing that exists, so it starts straight away; replacing in place asks first. */}
          {runError && !confirmOpen && <Banner variant="error" title="Upscale failed" description={runError} />}
          <span className="sr-only" aria-live="polite">
            {pending && !confirmOpen ? "Upscaling…" : ""}
          </span>
          <div className="flex flex-wrap items-center gap-3">
            <Button
              variant="primary"
              disabled={!plan.upscale || !usage}
              loading={pending && !confirmOpen}
              onClick={() => (replaces ? setConfirmOpen(true) : void run())}
            >
              {pending && !confirmOpen ? "Upscaling…" : inUse ? "Save upscaled copy" : "Upscale"}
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
              {pending ? "Upscaling…" : deleteOriginal ? "Upscale and delete" : "Upscale"}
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
    return "Saved as a new media item. The original stays where it's used; insert the new image where you need it.";
  if (expectedMode === "new")
    return `A final check found the image isn't used anywhere, so the media item now uses the new file. The original was kept as "${archivedOriginalFilename(image.filename)}".`;
  if (result.originalDeleted) return "The media item now uses the new file. The original was deleted.";
  if (deleteRequested) return "The media item now uses the new file. The original was kept because it's now used in content.";
  return `The media item now uses the new file. The original was kept as "${archivedOriginalFilename(image.filename)}".`;
}

interface ResultViewProps {
  completed: CompletedUpscale;
  findingNext: boolean;
  onNext: () => void;
  onBack: () => void;
}

function ResultView({ completed, findingNext, onNext, onBack }: ResultViewProps) {
  const { image, result } = completed;
  const { original, upscaled } = result;
  const usedIn = result.mode === "new" ? result.usage.entries : [];
  const actions = (
    <>
      <Button variant={usedIn.length > 0 ? "secondary" : "primary"} loading={findingNext} onClick={onNext}>
        Next image to upscale
      </Button>
      <Button variant="ghost" onClick={onBack}>
        Back to library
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
  const usesPruna = draft.upscaler === "pruna";
  const gatewayValid = AI_GATEWAY_ID_PATTERN.test(draft.aiGateway);

  const save = async () => {
    setSaving(true);
    setSaveError(null);
    try {
      // The gateway field is hidden unless Pruna is picked, so an invalid leftover falls back to the saved one.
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
    <div className="grid max-w-xl gap-4">
      <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
        <div>
          <h2 className="text-base font-semibold">Resolution</h2>
          <p className="text-sm text-kumo-subtle">
            Images below the target are upscaled to it, at most 4× and 4000 px per side.
            {usesPruna ? "" : " Output is WebP."}
          </p>
        </div>
        <Select
          label="Upscaler"
          value={draft.upscaler}
          onValueChange={(value) => update("upscaler", value === "pruna" ? "pruna" : "cloudflare-images")}
          renderValue={(value) => UPSCALER_LABELS[value === "pruna" ? "pruna" : "cloudflare-images"]}
          items={{
            "cloudflare-images": UPSCALER_LABELS["cloudflare-images"],
            pruna: {
              label:
                aiBinding === false ? (
                  <span className="grid">
                    {UPSCALER_LABELS.pruna}
                    <span className="text-xs text-kumo-subtle">Needs the AI binding in the wrangler config</span>
                  </span>
                ) : (
                  UPSCALER_LABELS.pruna
                ),
              disabled: aiBinding === false,
            },
          }}
        />
        <Radio.Group
          legend="Target"
          appearance="segmented"
          orientation="horizontal"
          value={String(draft.targetMegapixels)}
          onValueChange={(value) => update("targetMegapixels", Number(value))}
          description={`About ${exampleSize(draft.targetMegapixels)} at 16:9`}
        >
          {MEGAPIXEL_OPTIONS.map((mp) => (
            <Radio.Item key={mp} value={String(mp)} label={`${mp} MP`} />
          ))}
        </Radio.Group>
        {usesPruna && (
          <>
            <Select
              label="Output format"
              value={effectiveOutputFormat(draft)}
              onValueChange={(value) => update("outputFormat", value === "png" ? "png" : "webp")}
              items={{ webp: "WebP (quality 90)", png: "PNG (lossless)" }}
            />
            <div className="grid gap-1">
              <Switch
                label="Enhance fine details"
                checked={draft.enhanceDetails}
                onCheckedChange={(checked) => update("enhanceDetails", checked)}
              />
              <p className="text-sm text-kumo-subtle">Sharper textures, but the model may invent detail in small text or diagrams.</p>
            </div>
            <Input
              label="AI Gateway"
              value={draft.aiGateway}
              onChange={(event) => update("aiGateway", event.target.value.trim())}
              error={gatewayValid ? undefined : "Letters, numbers, dashes and underscores, up to 64 characters."}
              description={`Pruna is billed through this gateway's AI Gateway credits, so it needs authentication on and Unified billing. "default" is created on first use.`}
            />
          </>
        )}
      </section>

      <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
        <div>
          <h2 className="text-base font-semibold">Automatic upscaling</h2>
          <p className="text-sm text-kumo-subtle">Runs on the server queue shortly after each upload.</p>
        </div>
        <div className="grid gap-1">
          <Switch label="Upscale new uploads" checked={draft.autoUpscale} onCheckedChange={(checked) => update("autoUpscale", checked)} />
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
              <Button variant="primary" loading={saving} disabled={usesPruna && !gatewayValid} onClick={save}>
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
// Page
// ---------------------------------------------------------------------------

const TABS = ["library", "cleanup", "jobs", "settings"] as const;
type Tab = (typeof TABS)[number];

function isLibraryView(tab: Tab): tab is LibraryView {
  return tab in VIEW_FILTERS;
}

function defaultQuery(view: LibraryView): LibraryQuery {
  return { page: 1, search: "", filter: VIEW_FILTERS[view][0], sort: "newest" };
}

/** The tab and library query live in the URL so a reload or a shared link opens the same view. */
function readUrlState(): { tab: Tab; query: LibraryQuery } {
  const params = new URLSearchParams(window.location.search);
  const tab = TABS.find((name) => name === params.get("tab")) ?? "library";
  const view = isLibraryView(tab) ? tab : "library";
  const page = Number(params.get("page"));
  return {
    tab,
    query: {
      page: Number.isInteger(page) && page > 0 ? page : 1,
      search: params.get("q") ?? "",
      filter: viewFilter(view, params.get("filter")),
      sort: LIBRARY_SORTS.find((sort) => sort === params.get("sort")) ?? "newest",
    },
  };
}

// replaceState keeps the admin router's history entry and state, and Back still leaves the page.
function writeUrlState(tab: Tab, query: LibraryQuery) {
  const params = new URLSearchParams();
  if (tab !== "library") params.set("tab", tab);
  if (isLibraryView(tab)) {
    const defaults = defaultQuery(tab);
    if (query.filter !== defaults.filter) params.set("filter", query.filter);
    if (query.search) params.set("q", query.search);
    if (query.sort !== defaults.sort) params.set("sort", query.sort);
    if (query.page > 1) params.set("page", String(query.page));
  }
  const search = params.size > 0 ? `?${params}` : "";
  if (search === window.location.search) return;
  window.history.replaceState(window.history.state, "", `${window.location.pathname}${search}${window.location.hash}`);
}

function TabLabel({ label, count, suffix = "" }: { label: string; count: number | undefined; suffix?: string }) {
  if (!count) return label;
  return (
    <span className="flex items-center gap-1.5">
      {label}
      <Badge variant={suffix ? "info" : "outline"}>
        {count.toLocaleString()}
        {suffix}
      </Badge>
    </span>
  );
}

function ImageUpscalePage() {
  const toasts = useKumoToastManager();
  const [initialUrlState] = useState(readUrlState);
  const [tab, setTab] = useState<Tab>(initialUrlState.tab);
  const [settings, setSettings] = useState<UpscaleSettings | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [selected, setSelected] = useState<LibraryImage | null>(null);
  const [completed, setCompleted] = useState<CompletedUpscale | null>(null);
  const [findingNext, setFindingNext] = useState(false);
  const [libraryQuery, setLibraryQuery] = useState<LibraryQuery>(initialUrlState.query);
  const [selection, setSelection] = useState<Map<string, string>>(new Map());
  const pairsSeen = useRef(new Map<string, ReplacePair>()).current;
  const [allMatching, setAllMatching] = useState(false);
  const { queueEnabled, running: runningJobs, setRunning: setRunningJobs } = useJobsOverview(tab);
  const [cleanupSummary, setCleanupSummary] = useState<CleanupSummary | null>(null);
  const [cleanupVersion, setCleanupVersion] = useState(0);
  const onCleanupChanged = useCallback(() => setCleanupVersion((version) => version + 1), []);
  useEffect(() => {
    let cancelled = false;
    callRoute<CleanupSummary>("cleanup/summary")
      .then((summary) => !cancelled && setCleanupSummary(summary))
      // The counts are a hint; the tabs work without them.
      .catch(() => !cancelled && setCleanupSummary((current) => current ?? { counts: null, olderCopiesChecked: null }));
    return () => {
      cancelled = true;
    };
  }, [cleanupVersion]);
  // "All matching" belongs to one search and filter.
  useEffect(() => setAllMatching(false), [libraryQuery.search, libraryQuery.filter]);
  const action = selectionAction(libraryQuery.filter);
  useEffect(() => setSelection(new Map()), [action]);
  useEffect(() => writeUrlState(tab, libraryQuery), [tab, libraryQuery]);
  // Originals kept in "new copy" mode stay below target, so "Next image" has to skip them.
  const upscaledIds = useRef(new Set<string>());

  useEffect(() => {
    callRoute<UpscaleSettings>("settings")
      .then(setSettings)
      .catch((err) => setSettingsError(errorMessage(err)));
  }, []);

  const handleDone = useCallback((done: CompletedUpscale) => {
    upscaledIds.current.add(done.image.id).add(done.result.mediaId);
    setCleanupVersion((version) => version + 1);
    setSelected(null);
    setCompleted(done);
  }, []);

  const backToLibrary = useCallback(() => {
    setSelected(null);
    setCompleted(null);
  }, []);

  const openNextCandidate = useCallback(async () => {
    setFindingNext(true);
    try {
      // shortcut: only scans the first page of candidates; page through if editors keep 25+ in-use originals.
      const firstPage = await callRoute<LibraryResponse>("library", { ...libraryQuery, search: "", filter: "candidates", page: 1 });
      const next = firstPage.items.find((image) => !upscaledIds.current.has(image.id));
      setCompleted(null);
      if (next) setSelected(next);
      else toasts.add({ title: "No more images to upscale", variant: "success" });
    } catch (err) {
      toasts.add({ title: "Couldn't find the next image", description: errorMessage(err), variant: "error" });
    } finally {
      setFindingNext(false);
    }
  }, [libraryQuery, toasts]);

  if (settingsError) return <Banner variant="error" title="Couldn't load the image upscale plugin" description={settingsError} />;
  if (!settings) {
    return (
      <div className="flex justify-center py-16">
        {/* i18n-ignore: plugin admin is English-only and has no access to the site catalog */}
        <Loader aria-label="Loading" />
      </div>
    );
  }

  return (
    <div className="grid gap-6">
      <header className="grid gap-4 border-b border-kumo-line pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold">Image upscale</h1>
            <p className="text-sm text-kumo-subtle">Make small images sharper so they look good on high-resolution screens.</p>
          </div>
          <Badge variant="secondary">
            {UPSCALER_LABELS[settings.upscaler]} · target {settings.targetMegapixels} MP
          </Badge>
        </div>
        <Tabs
          className="w-fit"
          value={tab}
          onValueChange={(value) => {
            const next = TABS.find((name) => name === value) ?? "library";
            setTab(next);
            if (next === "cleanup") onCleanupChanged();
            const filters: readonly string[] = isLibraryView(next) ? VIEW_FILTERS[next] : [];
            // Coming back from Settings or Jobs keeps the search; only Library ↔ Cleanup starts over.
            if (isLibraryView(next) && !filters.includes(libraryQuery.filter))
              setLibraryQuery({ ...defaultQuery(next), sort: libraryQuery.sort });
            backToLibrary();
          }}
          tabs={[
            { value: "library", label: "Media library" },
            { value: "cleanup", label: <TabLabel label="Cleanup" count={cleanupSummary?.counts?.["used-with-copy"]} /> },
            ...(queueEnabled || tab === "jobs"
              ? [{ value: "jobs", label: <TabLabel label="Batch jobs" count={runningJobs} suffix=" running" /> }]
              : []),
            { value: "settings", label: "Settings" },
          ]}
        />
      </header>

      {tab === "settings" ? (
        <SettingsTab settings={settings} onSaved={setSettings} />
      ) : tab === "jobs" ? (
        <BatchJobsTab onRunningChange={setRunningJobs} />
      ) : completed ? (
        <ResultView completed={completed} findingNext={findingNext} onNext={openNextCandidate} onBack={backToLibrary} />
      ) : selected ? (
        <ImageDetail key={selected.id} image={selected} settings={settings} onBack={backToLibrary} onDone={handleDone} />
      ) : (
        <div className="grid gap-4">
          {tab === "library" && <ImagesReachableBanner />}
          <LibraryTab
            key={tab}
            view={isLibraryView(tab) ? tab : "library"}
            settings={settings}
            query={libraryQuery}
            onQueryChange={setLibraryQuery}
            onSelect={setSelected}
            selection={selection}
            onSelectionChange={setSelection}
            pairsSeen={pairsSeen}
            allMatching={allMatching}
            onAllMatchingChange={setAllMatching}
            queueEnabled={queueEnabled}
            onQueued={() => setTab("jobs")}
            cleanupSummary={cleanupSummary}
            onCleanupChanged={onCleanupChanged}
          />
        </div>
      )}
    </div>
  );
}

// Plugin pages bundle their own copy of Kumo, which can't see the admin's toast provider.
function ImageUpscalePageWithToasts() {
  return (
    <Toasty>
      <ImageUpscalePage />
    </Toasty>
  );
}

// Not in the sidebar: the library opens it in a new tab for a browser batch run.
export const pages = {
  "/": ImageUpscalePageWithToasts,
  "/batch-run": BatchRunPage,
};
