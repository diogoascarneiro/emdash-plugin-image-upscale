import {
  Badge,
  Banner,
  Button,
  Checkbox,
  Dialog,
  Empty,
  Loader,
  Radio,
  Tabs,
  Tooltip,
  useKumoToastManager,
  type BadgeVariant,
} from "@cloudflare/kumo";
import { StackIcon } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { callRoute, editorUrl, errorMessage } from "./admin-api";
import { ReplaceDialog, replaceSummaryText, type ReplaceOutcome, type ReplacePair, type ReplaceResults } from "./admin-replace";
import {
  countOf,
  ExternalLink,
  formatDimensions,
  ImagesReachableBanner,
  MediaFigure,
  plural,
  REVISIONS_NOTE,
  TRANSPARENCY_ADVICE,
  Thumbnail,
  useSite,
} from "./admin-shared";
import type { BatchCounts, BatchItemResult, BatchJobView, BatchOutcome, LibraryFilter, StoredResult } from "./batch";
import {
  browserRunUrl,
  countResults,
  pickedImagesLabel,
  saveBrowserRun,
  takeBrowserRun,
  type BatchImage,
  type BrowserRunPlan,
} from "./batch-run";
import { MAX_BATCH_IMAGES, upscaleChoice, UPSCALER_INFO, type UpscaleSettings } from "./plan";
import { runWithConcurrency } from "./pool";

const JOBS_POLL_MS = 5000;
const RESULTS_SHOWN = 100;

const OUTCOME_LABELS: Record<BatchOutcome, string> = { replaced: "Replaced", copied: "New copy", skipped: "Skipped", failed: "Failed" };
const OUTCOME_VARIANTS: Record<BatchOutcome, BadgeVariant> = {
  replaced: "success",
  copied: "success",
  skipped: "secondary",
  failed: "error",
};
const OUTCOMES = Object.keys(OUTCOME_LABELS) as BatchOutcome[];

function doneCount(counts: BatchCounts): number {
  return OUTCOMES.reduce((sum, outcome) => sum + counts[outcome], 0);
}

function countLabel(outcome: BatchOutcome, count: number): string {
  if (outcome === "copied") return count === 1 ? "1 new copy" : `${count} new copies`;
  return `${count} ${OUTCOME_LABELS[outcome].toLowerCase()}`;
}
const POSTS_LINKED = 3;

/** The posts using the original, linked so an editor can check them before replacing. */
function UsedInLinks({ entries }: { entries: NonNullable<ResultView["usedIn"]> }) {
  const shown = entries.slice(0, POSTS_LINKED);
  return (
    <span className="text-sm text-kumo-subtle">
      Used in{" "}
      {shown.map((entry, index) => (
        <span key={`${entry.collection}:${entry.id}`}>
          {index > 0 && ", "}
          <a href={editorUrl(entry.collection, entry.id)} target="_blank" rel="noopener noreferrer" className="text-kumo-link">
            {entry.title ?? entry.id}
          </a>
        </span>
      ))}
      {entries.length > POSTS_LINKED && ` and ${entries.length - POSTS_LINKED} more (all listed under Replace)`}
    </span>
  );
}

function CountBadges({ counts }: { counts: BatchCounts }) {
  return (
    <span className="flex flex-wrap gap-2">
      {OUTCOMES.filter((outcome) => counts[outcome] > 0).map((outcome) => (
        <Badge key={outcome} variant={OUTCOME_VARIANTS[outcome]}>
          {countLabel(outcome, counts[outcome])}
        </Badge>
      ))}
    </span>
  );
}

const BAR_SEGMENTS: Array<{ outcomes: BatchOutcome[]; className: string }> = [
  { outcomes: ["replaced", "copied"], className: "bg-kumo-success" },
  { outcomes: ["skipped"], className: "bg-kumo-badge-neutral" },
  { outcomes: ["failed"], className: "bg-kumo-danger" },
];

/** Progress coloured by outcome: green upscaled, grey skipped, red failed; the empty track is what's left. */
function OutcomeBar({ counts, total }: { counts: BatchCounts; total: number }) {
  const done = doneCount(counts);
  const outcomes = OUTCOMES.filter((outcome) => counts[outcome] > 0).map((outcome) => countLabel(outcome, counts[outcome]));
  const scale = Math.max(total, done, 1);
  return (
    <div
      role="img"
      aria-label={`${done} of ${total} done${outcomes.length > 0 ? `: ${outcomes.join(", ")}` : ""}`}
      className="flex h-2 w-full overflow-hidden rounded-full bg-kumo-fill"
    >
      {BAR_SEGMENTS.map(({ outcomes: segment, className }) => {
        const count = segment.reduce((sum, outcome) => sum + counts[outcome], 0);
        return count > 0 && <span key={className} className={className} style={{ width: `${(count / scale) * 100}%` }} />;
      })}
    </div>
  );
}

type ResultView = Pick<BatchItemResult, "filename" | "outcome" | "message" | "before" | "after" | "usedIn">;

/** A copy whose original is still used in posts, which "Replace in posts" can switch over. */
function replacePair(result: ResultView): ReplacePair | null {
  if (result.outcome !== "copied" || !result.before || !result.after || !result.usedIn?.length) return null;
  return { original: result.before, copy: result.after };
}

interface ResultRowProps {
  result: ResultView;
  replaced?: ReplaceOutcome;
  onReplace?: (pair: ReplacePair) => void;
}

function ResultRow({ result, replaced, onReplace }: ResultRowProps) {
  const [comparing, setComparing] = useState(false);
  const { before, after } = result;
  const usedIn = result.usedIn ?? [];
  const pair = replacePair(result);
  const { words } = useSite();
  return (
    <li className="grid gap-3 py-3">
      <div className="flex items-start gap-3">
        {after && (
          <span className="flex shrink-0 items-center gap-1 text-xs text-kumo-subtle" aria-hidden>
            {before && <Thumbnail image={before} size="md" />}
            {before && "→"}
            <Thumbnail image={after} size="md" />
          </span>
        )}
        <div className="grid min-w-0 flex-1 gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            <Badge variant={OUTCOME_VARIANTS[result.outcome]}>{OUTCOME_LABELS[result.outcome]}</Badge>
            <span className="truncate font-medium" title={result.filename}>
              {result.filename}
            </span>
          </span>
          {after && (
            <span className="text-sm text-kumo-subtle tabular-nums">
              {before ? `${formatDimensions(before.width, before.height)} → ` : ""}
              {formatDimensions(after.width, after.height)}
              {result.outcome === "copied" ? (usedIn.length > 0 ? "" : " · saved as a new image") : " · same media item"}
            </span>
          )}
          {after && result.outcome === "copied" && usedIn.length > 0 && <UsedInLinks entries={usedIn} />}
          {result.message && <span className="text-sm text-kumo-subtle">{result.message}</span>}
          {after && (
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
              {replaced ? (
                <span className={"error" in replaced ? "text-kumo-danger" : "font-medium text-kumo-success"}>
                  {replaceSummaryText(replaced, words)}
                </span>
              ) : (
                pair &&
                onReplace && (
                  <Button size="sm" variant="primary" onClick={() => onReplace(pair)}>
                    Replace in {countOf(usedIn.length, words)}
                  </Button>
                )
              )}
              {before && (
                <Button size="sm" variant="secondary" aria-expanded={comparing} onClick={() => setComparing((open) => !open)}>
                  {comparing ? "Hide comparison" : "Compare"}
                </Button>
              )}
              <ExternalLink href={after.fileUrl}>Open new image</ExternalLink>
            </div>
          )}
        </div>
      </div>
      {comparing && before && after && (
        <div className="grid gap-4 sm:grid-cols-2">
          <MediaFigure label="Before" image={before} />
          <MediaFigure label="After" image={after} />
        </div>
      )}
    </li>
  );
}

/** Replace state for a list of results: one dialog, and what each original's replace did. */
function useReplace() {
  const [targets, setTargets] = useState<ReplacePair[] | null>(null);
  const [replaced, setReplaced] = useState<ReplaceResults>(new Map());
  // Keeps the dialog's content while it animates closed.
  const lastTargets = useRef<ReplacePair[]>([]);
  if (targets) lastTargets.current = targets;
  const dialog = (
    <ReplaceDialog
      pairs={targets ?? lastTargets.current}
      open={targets !== null}
      onClose={() => setTargets(null)}
      onReplaced={(results) => setReplaced((current) => new Map([...current, ...results]))}
    />
  );
  const pending = (results: ResultView[]) =>
    results.flatMap((result) => {
      const pair = replacePair(result);
      const outcome = pair && replaced.get(pair.original.id);
      return pair && (!outcome || "error" in outcome) ? [pair] : [];
    });
  return { dialog, replaced, open: setTargets, pending };
}

// ---------------------------------------------------------------------------
// Batch bar: shown above the library while images are selected
// ---------------------------------------------------------------------------

type Runner = "browser" | "queue";

function estimatedCost(dollars: number): string {
  return dollars < 0.01 ? "under $0.01" : `about $${dollars.toFixed(2)}`;
}

interface BatchBarProps {
  selection: Map<string, string>;
  /** Set when "all matching" is chosen instead of picked images. */
  matching: { filter: LibraryFilter; total: number } | null;
  settings: UpscaleSettings;
  queueEnabled: boolean;
  onClear: () => void;
  jobsUrl: string;
}

export function BatchBar({ selection, matching, settings, queueEnabled, onClear, jobsUrl }: BatchBarProps) {
  const [runner, setRunner] = useState<Runner>("browser");
  const [deleteOriginals, setDeleteOriginals] = useState(false);
  const [allowTransparent, setAllowTransparent] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  // How many images the started server job has; the selection is only cleared once its dialog closes, since that removes this bar.
  const [queuedCount, setQueuedCount] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const count = matching ? Math.min(matching.total, MAX_BATCH_IMAGES) : selection.size;
  const label = matching ? `All ${count} matching images` : `${plural(count, "selected image")}`;
  const queued = runner === "queue" && queueEnabled;
  const { costPerImage } = UPSCALER_INFO[settings.upscaler];

  const openConfirm = () => {
    setRunner("browser");
    setDeleteOriginals(false);
    setAllowTransparent(false);
    setError(null);
    setConfirmOpen(true);
  };

  // Synchronous on purpose: browsers only allow a new tab straight from the click.
  const openBrowserRun = () => {
    const images: BatchImage[] = [...selection].map(([id, filename]) => ({ id, filename }));
    const plan: BrowserRunPlan = {
      selection: matching ? { matching: matching.filter } : { images },
      deleteOriginals,
      allowTransparent,
      targetMegapixels: settings.targetMegapixels,
      upscale: upscaleChoice(settings),
      label: matching ? label : pickedImagesLabel([...selection.values()], count),
      createdAt: Date.now(),
    };
    let runId: string;
    try {
      runId = saveBrowserRun(plan);
    } catch (cause) {
      setError(`The run couldn't be handed to a new tab because this browser's storage is unavailable or full: ${errorMessage(cause)}`);
      return;
    }
    const url = browserRunUrl(window.location.pathname, runId);
    if (window.open(url, "_blank") === null) {
      setError(`Your browser blocked the new tab. Allow pop-ups for this site, or open ${url} yourself.`);
      return;
    }
    setConfirmOpen(false);
    onClear();
  };

  const startServerJob = async () => {
    setStarting(true);
    setError(null);
    try {
      const job = await callRoute<BatchJobView>("batch/start", {
        selection: matching ? { matching: matching.filter } : { mediaIds: [...selection.keys()] },
        deleteOriginals,
        allowTransparent,
        expectedSettings: { upscaler: settings.upscaler, targetMegapixels: settings.targetMegapixels },
      });
      setConfirmOpen(false);
      setQueuedCount(job.total);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setStarting(false);
    }
  };

  return (
    <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4" aria-label="Batch upscale">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="font-semibold">{label}</span>
          <Button size="sm" variant="ghost" onClick={onClear}>
            Clear selection
          </Button>
        </div>
        <Button variant="primary" disabled={count === 0} onClick={openConfirm}>
          Upscale {plural(count, "image")}
        </Button>
      </div>

      <Dialog.Root open={confirmOpen} onOpenChange={(open) => !open && !starting && setConfirmOpen(false)}>
        <Dialog className="w-full max-w-md p-6" size="sm">
          <Dialog.Title className="text-lg font-semibold">Upscale {plural(count, "image")}?</Dialog.Title>
          <Dialog.Description render={<ul />} className="mt-2 grid list-disc gap-1 pl-4 text-sm text-kumo-subtle">
            <li>
              Images not used in content are replaced in place
              {deleteOriginals ? "; their originals are deleted." : "; their originals are kept."}
            </li>
            <li>Images used in content get a new, upscaled copy, and the original is kept.</li>
            <li>Images that can't be upscaled, or already have an upscaled copy, are skipped.</li>
            {matching && matching.total > MAX_BATCH_IMAGES && <li>A batch takes at most {MAX_BATCH_IMAGES} images.</li>}
            {costPerImage !== null && (
              <li>
                {`Estimated cost: ${estimatedCost(count * costPerImage)} with ${UPSCALER_INFO[settings.upscaler].label} through AI Gateway, `}
                {`at about $${costPerImage} per image (measured at 2 MP). Larger images may cost more; skipped images cost nothing.`}
              </li>
            )}
          </Dialog.Description>
          <div className="mt-5 grid gap-4">
            {queueEnabled ? (
              <Radio.Group
                legend="Run in"
                appearance="card"
                value={runner}
                onValueChange={(value) => setRunner(value === "queue" ? "queue" : "browser")}
              >
                <Radio.Item
                  value="browser"
                  label="This browser"
                  description={`Opens a new tab, which must stay open until the run finishes. ${settings.imagesAtATime} at a time.`}
                />
                <Radio.Item
                  value="queue"
                  label="Server queue"
                  description={`Keeps going after you close this tab. ${settings.imagesAtATime} at a time.`}
                />
              </Radio.Group>
            ) : (
              <p className="text-sm text-kumo-subtle">
                Runs in a new tab, which must stay open until the run finishes. {settings.imagesAtATime} at a time (change it in Settings).
              </p>
            )}
            <div className="grid gap-2">
              <Checkbox
                label="Delete the originals of images nothing uses"
                checked={deleteOriginals}
                onCheckedChange={(checked) => setDeleteOriginals(checked)}
              />
              {deleteOriginals && <p className="text-sm text-kumo-subtle">{REVISIONS_NOTE}</p>}
            </div>
            <div className="grid gap-2">
              <Checkbox
                label="Also upscale images with transparent areas"
                checked={allowTransparent}
                onCheckedChange={(checked) => setAllowTransparent(checked)}
              />
              {allowTransparent && (
                <p className="text-sm text-kumo-subtle">
                  Their see-through areas will likely turn into a solid color, usually white or black. {TRANSPARENCY_ADVICE}
                </p>
              )}
            </div>
            {error && <Banner variant="error" title="Couldn't start the batch" description={error} />}
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" disabled={starting} onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant={deleteOriginals ? "destructive" : "primary"}
              loading={starting}
              onClick={() => (queued ? void startServerJob() : openBrowserRun())}
            >
              {queued ? "Queue" : "Start"} {plural(count, "image")}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>

      <Dialog.Root open={queuedCount !== null} onOpenChange={(open) => !open && onClear()}>
        <Dialog className="w-full max-w-md p-6" size="sm">
          <Dialog.Title className="text-lg font-semibold">Batch started</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            {plural(queuedCount ?? 0, "image")} {queuedCount === 1 ? "is" : "are"} being upscaled on the server. It keeps going if you close
            this tab.
          </Dialog.Description>
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" onClick={onClear}>
              Stay in Media library
            </Button>
            <Button variant="primary" onClick={() => window.location.assign(jobsUrl)}>
              View batch jobs
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Batch jobs tab: server queue jobs
// ---------------------------------------------------------------------------

interface JobsResponse {
  queueEnabled: boolean;
  jobs: BatchJobView[];
}

/**
 * Whether the server queue is configured and how many queue jobs are running, re-read on each tab switch.
 * On the Jobs tab, BatchJobsTab polls and reports the running count through setRunning instead.
 */
export function useJobsOverview(tab: string): { queueEnabled: boolean; running: number; setRunning: (running: number) => void } {
  const [queueEnabled, setQueueEnabled] = useState(false);
  const [running, setRunning] = useState(0);
  const onJobsTab = tab === "jobs";
  useEffect(() => {
    if (onJobsTab) return;
    let cancelled = false;
    callRoute<JobsResponse>("batch/jobs")
      .then(({ queueEnabled, jobs }) => {
        if (cancelled) return;
        setQueueEnabled(queueEnabled);
        setRunning(jobs.filter((job) => job.status === "running").length);
      })
      // Keep what's known: one failed request shouldn't hide the queue.
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab, onJobsTab]);
  return { queueEnabled, running, setRunning };
}

const STATUS_BADGES: Record<BatchJobView["status"], { label: string; variant: BadgeVariant }> = {
  running: { label: "Running", variant: "info" },
  finished: { label: "Finished", variant: "success" },
  cancelled: { label: "Cancelled", variant: "secondary" },
};

function formatDateTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

function JobResults({ jobId, outcome }: { jobId: string; outcome: "failed" | "copied" }) {
  const [items, setItems] = useState<StoredResult[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (from: string | null) => {
      setLoading(true);
      try {
        const page = await callRoute<{ items: StoredResult[]; nextCursor: string | null }>("batch/results", {
          jobId,
          outcome,
          ...(from ? { cursor: from } : {}),
        });
        setItems((current) => (from ? [...current, ...page.items] : page.items));
        setCursor(page.nextCursor);
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setLoading(false);
      }
    },
    [jobId, outcome],
  );
  const replace = useReplace();
  const { words } = useSite();
  const pending = replace.pending(items);

  useEffect(() => {
    void load(null);
  }, [load]);

  if (error) return <Banner variant="error" title="Couldn't load the results" description={error} />;
  return (
    <div className="grid gap-2">
      {pending.length > 1 && (
        <Button size="sm" variant="primary" className="w-fit" onClick={() => replace.open(pending)}>
          Replace all {pending.length} shown in {words.area}
        </Button>
      )}
      <ul className="grid divide-y divide-kumo-line">
        {items.map((item) => (
          <ResultRow
            key={item.mediaId}
            result={item}
            replaced={item.before ? replace.replaced.get(item.before.id) : undefined}
            onReplace={(pair) => replace.open([pair])}
          />
        ))}
      </ul>
      {loading && <Loader size="sm" aria-label="Loading results" />}
      {cursor && !loading && (
        <Button size="sm" variant="secondary" className="w-fit" onClick={() => void load(cursor)}>
          Load more
        </Button>
      )}
      {replace.dialog}
    </div>
  );
}

function JobCard({ job, onChanged }: { job: BatchJobView; onChanged: () => void }) {
  const toasts = useKumoToastManager();
  const [busy, setBusy] = useState(false);
  const [showFailures, setShowFailures] = useState(false);
  const [showCopies, setShowCopies] = useState(false);
  const done = doneCount(job.counts);
  const notStarted = job.status === "cancelled" ? Math.max(job.total - done, 0) : 0;
  const allFailed = job.status === "finished" && job.counts.failed > 0 && job.counts.failed === done;
  const status = allFailed ? { label: "Failed", variant: "error" as const } : STATUS_BADGES[job.status];

  const act = async (route: "batch/cancel" | "batch/retry" | "batch/clear", success: string) => {
    setBusy(true);
    try {
      await callRoute(route, { jobId: job.id });
      toasts.add({ title: success, variant: "success" });
      onChanged();
    } catch (err) {
      toasts.add({ title: "That didn't work", description: errorMessage(err), variant: "error" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-0.5">
          <span className="flex min-w-0 flex-wrap items-center gap-2 font-semibold">
            <span className="break-words">{job.label}</span>
            <Badge variant={status.variant}>{status.label}</Badge>
          </span>
          <span className="text-sm text-kumo-subtle">
            {formatDateTime(job.createdAt)}
            {job.createdBy && ` · ${job.createdBy}`}
            {job.upscale && ` · ${UPSCALER_INFO[job.upscale.upscaler].label}`} · target {job.targetMegapixels} MP
            {job.deleteOriginals && " · deletes originals"}
            {job.allowTransparent && " · includes transparent images"}
          </span>
        </div>
        <div className="flex gap-2">
          {job.status === "running" && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void act("batch/cancel", "Job cancelled")}>
              Cancel
            </Button>
          )}
          {job.status !== "running" && job.counts.failed > 0 && (
            <Button size="sm" variant="secondary" loading={busy} onClick={() => void act("batch/retry", "Failed images queued again")}>
              Retry {plural(job.counts.failed, "failed image")}
            </Button>
          )}
          {job.status !== "running" && (
            <Tooltip
              content="Removes this job from the list. Upscaled images are kept in the media library."
              render={<Button size="sm" variant="ghost" loading={busy} onClick={() => void act("batch/clear", "Job cleared")} />}
            >
              Clear
            </Tooltip>
          )}
        </div>
      </div>
      <OutcomeBar counts={job.counts} total={job.total} />
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-kumo-subtle tabular-nums">
          {done} of {job.total} done
        </span>
        <CountBadges counts={job.counts} />
        {notStarted > 0 && <span className="text-sm text-kumo-subtle">{notStarted} never started</span>}
      </div>
      {job.counts.copied > 0 && (
        <div className="grid gap-2">
          <Button size="sm" variant="ghost" className="w-fit" aria-expanded={showCopies} onClick={() => setShowCopies((open) => !open)}>
            {showCopies ? "Hide new copies" : `Show new copies (${job.counts.copied})`}
          </Button>
          {showCopies && <JobResults jobId={job.id} outcome="copied" />}
        </div>
      )}
      {job.counts.failed > 0 && (
        <div className="grid gap-2">
          <Button size="sm" variant="ghost" className="w-fit" aria-expanded={showFailures} onClick={() => setShowFailures((open) => !open)}>
            {showFailures ? "Hide failures" : "Show failures"}
          </Button>
          {showFailures && <JobResults jobId={job.id} outcome="failed" />}
        </div>
      )}
    </li>
  );
}

export function BatchJobsTab({ onRunningChange }: { onRunningChange?: (running: number) => void }) {
  const toasts = useKumoToastManager();
  const [data, setData] = useState<JobsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

  const refresh = useCallback(async () => {
    try {
      setData(await callRoute<JobsResponse>("batch/jobs"));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    }
  }, []);

  const runningCount = data?.jobs.filter((job) => job.status === "running").length ?? 0;
  const running = runningCount > 0;
  useEffect(() => {
    if (data) onRunningChange?.(runningCount);
  }, [data, runningCount, onRunningChange]);
  useEffect(() => {
    void refresh();
    if (!running) return;
    const timer = setInterval(() => void refresh(), JOBS_POLL_MS);
    return () => clearInterval(timer);
  }, [refresh, running]);

  // One at a time, so a large backlog doesn't hit storage with every delete at once.
  const clearFinished = async (jobIds: string[]) => {
    setClearing(true);
    let cleared = 0;
    let lastError: unknown = null;
    for (const jobId of jobIds) {
      try {
        await callRoute("batch/clear", { jobId });
        cleared++;
      } catch (err) {
        lastError = err;
      }
    }
    if (cleared > 0) toasts.add({ title: `Cleared ${plural(cleared, "job")}`, variant: "success" });
    if (lastError) {
      toasts.add({
        title: `Couldn't clear ${plural(jobIds.length - cleared, "job")}`,
        description: errorMessage(lastError),
        variant: "error",
      });
    }
    setClearing(false);
    await refresh();
  };

  if (error) return <Banner variant="error" title="Couldn't load batch jobs" description={error} />;
  if (!data) return <Loader aria-label="Loading batch jobs" />;
  if (data.jobs.length === 0) {
    return (
      <Empty
        icon={<StackIcon size={32} />}
        title="No batch jobs yet"
        description={
          data.queueEnabled
            ? 'Select images in the media library, start a batch and choose "Server queue".'
            : "This site has no upscale queue, so batches run in a browser tab instead. The README explains how to add one."
        }
      />
    );
  }
  const finishedIds = data.jobs.filter((job) => job.status !== "running").map((job) => job.id);
  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-kumo-subtle">{plural(data.jobs.length, "job")}</span>
        {finishedIds.length > 0 && (
          <Tooltip
            content="Removes every job that isn't running. Upscaled images are kept in the media library."
            render={<Button size="sm" variant="ghost" loading={clearing} onClick={() => void clearFinished(finishedIds)} />}
          >
            Clear finished jobs
          </Tooltip>
        )}
      </div>
      <ul className="grid gap-4">
        {data.jobs.map((job) => (
          <JobCard key={job.id} job={job} onChanged={() => void refresh()} />
        ))}
      </ul>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Browser run: opened in its own tab
// ---------------------------------------------------------------------------

type RunStatus = "loading" | "running" | "stopped" | "done";

function failedResult(image: BatchImage, message: string): BatchItemResult {
  return { mediaId: image.id, filename: image.filename, outcome: "failed", message, resultMediaId: null };
}

/** What the run was confirmed with, sent with each request; older plans leave it to the current settings. */
function fixedSettings({ targetMegapixels, upscale }: BrowserRunPlan) {
  return { ...(targetMegapixels === undefined ? {} : { targetMegapixels }), ...(upscale ? { upscale } : {}) };
}

export function BatchRunPage() {
  const runId = new URLSearchParams(window.location.search).get("run");
  // Read once, then removed, so reloading this tab doesn't start the batch again.
  const [plan] = useState(() => (runId ? takeBrowserRun(runId) : null));
  const [settings, setSettings] = useState<UpscaleSettings | null>(null);
  const [images, setImages] = useState<BatchImage[] | null>(null);
  const [results, setResults] = useState<Map<string, BatchItemResult>>(new Map());
  const [status, setStatus] = useState<RunStatus>("loading");
  const [tab, setTab] = useState("results");
  const [error, setError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);
  const started = useRef(false);
  const replace = useReplace();
  const { words } = useSite();

  useEffect(() => {
    if (!plan) return;
    const selection = plan.selection;
    Promise.all([
      callRoute<UpscaleSettings>("settings"),
      "images" in selection
        ? Promise.resolve(selection.images)
        : callRoute<{ items: BatchImage[] }>("library/matching", { ...selection.matching, ...fixedSettings(plan) }).then(
            (page) => page.items,
          ),
    ])
      .then(([loadedSettings, loadedImages]) => {
        setSettings(loadedSettings);
        setImages(loadedImages);
      })
      .catch((err) => setError(errorMessage(err)));
  }, [plan]);

  const run = useCallback(
    async (queue: BatchImage[]) => {
      if (!plan || !settings) return;
      stopRequested.current = false;
      setStopping(false);
      setStatus("running");
      await runWithConcurrency(
        queue,
        settings.imagesAtATime,
        async (image) => {
          let result: BatchItemResult;
          try {
            result = await callRoute<BatchItemResult>("batch/upscale-one", {
              mediaId: image.id,
              deleteOriginal: plan.deleteOriginals,
              allowTransparent: plan.allowTransparent,
              ...fixedSettings(plan),
            });
          } catch (err) {
            result = failedResult(image, errorMessage(err));
          }
          setResults((current) => new Map(current).set(image.id, result));
        },
        () => stopRequested.current,
      );
      setStatus(stopRequested.current ? "stopped" : "done");
    },
    [plan, settings],
  );

  // Starts once, as soon as the images are known.
  useEffect(() => {
    if (!images || !settings || started.current) return;
    started.current = true;
    void run(images);
  }, [images, settings, run]);

  useEffect(() => {
    if (status !== "running") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [status]);

  if (!plan) {
    return (
      <Banner
        variant="error"
        title="This batch run isn't available"
        description="A run starts once, in the tab the media library opened, so reloading it doesn't upscale the images again. Start a new batch from the media library."
      />
    );
  }
  if (error) return <Banner variant="error" title="Couldn't start the batch" description={error} />;
  if (!images || !settings) {
    return (
      <div className="flex items-center gap-3 py-16">
        <Loader aria-hidden />
        <span className="text-kumo-subtle">Finding the images…</span>
      </div>
    );
  }

  const all = [...results.values()];
  const counts = countResults(all);
  const done = all.length;
  const left = images.filter((image) => !results.has(image.id));
  const failed = images.filter((image) => results.get(image.id)?.outcome === "failed");
  const shown = (tab === "failures" ? all.filter((result) => result.outcome === "failed") : all).slice(-RESULTS_SHOWN).reverse();
  const pendingReplaces = status === "running" ? [] : replace.pending(all);
  // "loading" is the moment between the images arriving and the run starting.
  const active = status === "running" || status === "loading";
  const statusTitle = active
    ? `${stopping ? "Stopping" : "Upscaling"}… ${done} of ${images.length} done`
    : status === "stopped"
      ? "Stopped"
      : counts.failed > 0
        ? `Finished: ${plural(counts.failed, "image")} failed`
        : "Finished";
  const statusNote = active
    ? stopping
      ? "Stopping after the images in progress…"
      : "Keep this tab open. Closing it stops the run; finished images are kept."
    : status === "stopped"
      ? `${plural(left.length, "image")} not started.`
      : `${
          pendingReplaces.length > 0
            ? `${plural(pendingReplaces.length, "image")} used in ${words.area} ${pendingReplaces.length === 1 ? "was" : "were"} saved as new copies, so those ${words.many} still show the old ${pendingReplaces.length === 1 ? "image" : "images"}. `
            : ""
        }You can close this tab.`;

  const retryFailed = () => {
    setResults((current) => {
      const next = new Map(current);
      for (const image of failed) next.delete(image.id);
      return next;
    });
    void run(failed);
  };

  return (
    <div className="grid gap-6">
      <header className="grid gap-1 border-b border-kumo-line pb-4">
        <h1 className="text-2xl font-semibold">Batch upscale</h1>
        <p className="text-sm break-words text-kumo-subtle">{plan.label}</p>
      </header>

      <ImagesReachableBanner />

      <section className="grid gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4" aria-label="Run status">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="grid gap-0.5">
            <h2 className="text-lg font-semibold">{statusTitle}</h2>
            {/* Announces start, stop and finish, not every image. */}
            <span className="sr-only" aria-live="polite">
              {active ? (stopping ? "Stopping…" : "Upscaling…") : statusTitle}
            </span>
            <p className="text-sm text-kumo-subtle tabular-nums">
              {done} of {images.length} done · {settings.imagesAtATime} at a time ·{" "}
              {UPSCALER_INFO[(plan.upscale ?? settings).upscaler].label} · target {plan.targetMegapixels ?? settings.targetMegapixels} MP
              {plan.deleteOriginals && " · deletes originals of unused images"}
              {plan.allowTransparent && " · includes transparent images"}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {pendingReplaces.length > 0 && (
              <Button variant="primary" onClick={() => replace.open(pendingReplaces)}>
                Replace {pendingReplaces.length === 1 ? "it" : `all ${pendingReplaces.length}`} in {words.area}
              </Button>
            )}
            {status === "running" && (
              <Button
                variant="secondary"
                disabled={stopping}
                onClick={() => {
                  stopRequested.current = true;
                  setStopping(true);
                }}
              >
                Stop
              </Button>
            )}
            {status === "stopped" && left.length > 0 && (
              <Button variant="primary" onClick={() => void run(left)}>
                Upscale the {plural(left.length, "image")} left
              </Button>
            )}
            {status !== "running" && failed.length > 0 && (
              <Button variant="secondary" onClick={retryFailed}>
                Retry {plural(failed.length, "failed image")}
              </Button>
            )}
          </div>
        </div>
        <OutcomeBar counts={counts} total={images.length} />
        <CountBadges counts={counts} />
        <p className="text-sm text-kumo-subtle">{statusNote}</p>
      </section>

      <div className="grid gap-3">
        <Tabs
          className="w-fit"
          value={tab}
          onValueChange={setTab}
          tabs={[
            { value: "results", label: `Results (${done})` },
            { value: "failures", label: `Failures (${counts.failed})` },
          ]}
        />
        {shown.length === 0 ? (
          <p className="text-sm text-kumo-subtle">{tab === "failures" ? "No failures." : "Nothing finished yet."}</p>
        ) : (
          <ul className="grid divide-y divide-kumo-line">
            {shown.map((result) => (
              <ResultRow
                key={result.mediaId}
                result={result}
                replaced={result.before ? replace.replaced.get(result.before.id) : undefined}
                onReplace={(pair) => replace.open([pair])}
              />
            ))}
          </ul>
        )}
        {(tab === "failures" ? counts.failed : done) > RESULTS_SHOWN && (
          <p className="text-sm text-kumo-subtle">Showing the latest {RESULTS_SHOWN}.</p>
        )}
      </div>
      {replace.dialog}
    </div>
  );
}
