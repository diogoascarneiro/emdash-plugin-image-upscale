import { Banner, Button, Checkbox, Dialog, Loader, Meter, useKumoToastManager } from "@cloudflare/kumo";
import { useEffect, useRef, useState } from "react";
import { callRoute, errorMessage } from "./admin-api";
import { formatDate, plural, REVISIONS_NOTE, UsedInList } from "./admin-shared";
import type { BatchImage } from "./batch-run";
import type { LibraryFilter } from "./batch";
import { MAX_BATCH_IMAGES } from "./plan";
import { runWithConcurrency } from "./pool";
import type { MediaUsage } from "./upscale";

const NAMES_SHOWN = 10;

type DeleteResult = { image: BatchImage } & (
  { status: "deleted" } | { status: "in-use"; usage: MediaUsage } | { status: "failed"; message: string }
);

/** How long a confirmed delete waits, since EmDash can't restore a deleted file. */
const UNDO_SECONDS = 10;

/** Picked images, or every image matching a search and filter, looked up when the dialog opens. */
export type DeleteTarget = { images: BatchImage[] } | { matching: LibraryFilter; count: number };

interface DeleteDialogProps {
  target: DeleteTarget;
  imagesAtATime: number;
  /** `ran` is true once deleting started, so some images may be gone. */
  onClose: (ran: boolean) => void;
}

/** Confirms, waits UNDO_SECONDS, then deletes images one by one, each re-checked with a full usage scan first. Mount it to open it. */
export function DeleteDialog({ target, imagesAtATime, onClose }: DeleteDialogProps) {
  const [images, setImages] = useState<BatchImage[] | null>("images" in target ? target.images : null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [secondsLeft, setSecondsLeft] = useState<number | null>(null);
  const [results, setResults] = useState<DeleteResult[] | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopRequested = useRef(false);
  // A ref, so the countdown ending and a "Delete now" click at the same moment can't both start a run.
  const started = useRef(false);
  const count = images?.length ?? ("images" in target ? target.images.length : target.count);

  useEffect(() => {
    if ("images" in target) return;
    let cancelled = false;
    callRoute<{ items: BatchImage[] }>("library/matching", target.matching)
      .then((page) => !cancelled && setImages(page.items))
      .catch((err) => !cancelled && setLoadError(errorMessage(err)));
    return () => {
      cancelled = true;
    };
    // The target is fixed while the dialog is open.
  }, []);

  const run = async () => {
    if (!images || started.current) return;
    started.current = true;
    setSecondsLeft(null);
    setRunning(true);
    const collected: DeleteResult[] = [];
    setResults([]);
    await runWithConcurrency(
      images,
      imagesAtATime,
      async (image) => {
        let result: DeleteResult;
        try {
          const { deleted, usage } = await callRoute<{ deleted: boolean; usage: MediaUsage }>("media/delete", { mediaId: image.id });
          result = deleted ? { image, status: "deleted" } : { image, status: "in-use", usage };
        } catch (err) {
          result = { image, status: "failed", message: errorMessage(err) };
        }
        collected.push(result);
        setResults([...collected]);
      },
      () => stopRequested.current,
    );
    setRunning(false);
  };

  // Leaving the page mid-run stops it, since there's no dialog left to show the results.
  useEffect(() => {
    stopRequested.current = false;
    return () => {
      stopRequested.current = true;
    };
  }, []);

  const waiting = secondsLeft !== null;
  // Unmounting (closing the dialog, leaving the page) clears the timer, so nothing is deleted.
  useEffect(() => {
    if (secondsLeft === null) return;
    const timer = setTimeout(() => (secondsLeft > 1 ? setSecondsLeft(secondsLeft - 1) : void run()), 1000);
    return () => clearTimeout(timer);
  }, [secondsLeft]);

  const close = () => onClose(results !== null);
  const finished = results !== null && !running;
  const deleted = results?.filter((result) => result.status === "deleted").length ?? 0;
  const skipped = results?.filter((result) => result.status !== "deleted") ?? [];
  const left = count - (results?.length ?? 0);
  const title = finished
    ? `Deleted ${plural(deleted, "image")}`
    : running
      ? `Deleting… ${results?.length ?? 0} of ${count}`
      : waiting
        ? `Deleting ${plural(count, "image")} in ${plural(secondsLeft, "second")}`
        : `Delete ${plural(count, "image")} permanently?`;

  return (
    <Dialog.Root open onOpenChange={(next) => !next && !running && close()} disablePointerDismissal>
      <Dialog className="max-h-[90vh] w-full max-w-md overflow-y-auto p-6" size="sm">
        <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>

        {results ? (
          <div className="mt-3 grid gap-3 text-sm">
            {running && (
              <>
                <Meter label="Progress" value={(results.length / count) * 100} customValue={`${results.length} / ${count}`} />
                <p className="text-kumo-subtle">
                  {stopping
                    ? "Stopping after the images in progress…"
                    : "Stopping keeps the images that are left. Deleted ones can't be restored."}
                </p>
              </>
            )}
            <p className={finished && left > 0 ? "text-kumo-subtle" : "sr-only"} role="status">
              {finished ? (left > 0 ? `Stopped: ${plural(left, "image")} kept.` : title) : ""}
            </p>
            {finished && skipped.length > 0 && (
              <div className="grid gap-2">
                <p className="font-medium">{plural(skipped.length, "image")} not deleted</p>
                <ul className="grid divide-y divide-kumo-line rounded-lg border border-kumo-line">
                  {skipped.map((result) => (
                    <li key={result.image.id} className="grid min-w-0 gap-1 px-3 py-2">
                      <span className="truncate font-medium">{result.image.filename}</span>
                      {result.status === "in-use" ? (
                        <>
                          <span className="text-kumo-subtle">
                            It's used now{result.usage.otherReferences.length > 0 && ` (${result.usage.otherReferences.join(", ")})`}:
                          </span>
                          <UsedInList entries={result.usage.entries} />
                        </>
                      ) : (
                        result.status === "failed" && <span className="text-kumo-danger">{result.message}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : waiting ? (
          <div className="mt-3 grid gap-3 text-sm">
            <Dialog.Description className="text-kumo-subtle" role="status">
              Nothing is deleted yet. Undo, or close this tab, to keep {count === 1 ? "the image" : "the images"}.
            </Dialog.Description>
            <Meter label="Time left to undo" value={(secondsLeft / UNDO_SECONDS) * 100} customValue={`${secondsLeft} s`} />
          </div>
        ) : loadError ? (
          <Banner className="mt-3" variant="error" title="Couldn't list the images" description={loadError} />
        ) : !images ? (
          <span className="mt-3 flex items-center gap-2 text-sm text-kumo-subtle">
            <Loader size="sm" aria-hidden /> Finding the images…
          </span>
        ) : (
          <div className="mt-3 grid gap-3 text-sm">
            <ul className="grid divide-y divide-kumo-line rounded-lg border border-kumo-line">
              {images.slice(0, NAMES_SHOWN).map((image) => (
                <li key={image.id} className="truncate px-3 py-1.5">
                  {image.filename}
                </li>
              ))}
              {images.length > NAMES_SHOWN && <li className="px-3 py-1.5 text-kumo-subtle">and {images.length - NAMES_SHOWN} more</li>}
            </ul>
            <Dialog.Description render={<ul />} className="grid list-disc gap-1 pl-4 text-kumo-subtle">
              <li>The files and their media items are removed. You have {UNDO_SECONDS} seconds to undo; after that it's permanent.</li>
              <li>Each image is checked again with a full content scan first. Any image that's used now is skipped, not deleted.</li>
              <li>Upscaled copies of these images are kept.</li>
              <li>{REVISIONS_NOTE}</li>
            </Dialog.Description>
            <Checkbox
              label="I understand these images will be permanently deleted"
              checked={confirmed}
              onCheckedChange={(checked) => setConfirmed(checked === true)}
            />
          </div>
        )}

        <div className="mt-6 flex justify-end gap-2">
          {finished ? (
            <Button key="done" variant="primary" autoFocus onClick={close}>
              Done
            </Button>
          ) : running ? (
            <Button
              key="stop"
              variant="secondary"
              autoFocus
              disabled={stopping}
              onClick={() => {
                stopRequested.current = true;
                setStopping(true);
              }}
            >
              {stopping ? "Stopping…" : "Stop"}
            </Button>
          ) : waiting ? (
            <>
              {/* Keyed so focus moves to Undo: a reused button would leave it on "Delete now", one Enter from skipping the wait. */}
              <Button key="undo" variant="secondary" autoFocus onClick={close}>
                Undo
              </Button>
              <Button key="delete-now" variant="destructive" onClick={() => void run()}>
                Delete now
              </Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                disabled={!images || images.length === 0 || !confirmed}
                onClick={() => setSecondsLeft(UNDO_SECONDS)}
              >
                Delete {plural(count, "image")}
              </Button>
            </>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

interface DeleteBarProps {
  selection: Map<string, string>;
  /** Set when "all matching" is chosen instead of picked images. */
  matching: { filter: LibraryFilter; total: number } | null;
  onClear: () => void;
  onDelete: (target: DeleteTarget) => void;
}

/** Selection bar for the cleanup views that delete. */
export function DeleteBar({ selection, matching, onClear, onDelete }: DeleteBarProps) {
  const count = matching ? Math.min(matching.total, MAX_BATCH_IMAGES) : selection.size;
  return (
    <section
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4"
      aria-label="Delete images"
    >
      <div className="flex items-center gap-3">
        <span className="font-semibold">{matching ? `All ${count} matching images` : plural(count, "selected image")}</span>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear selection
        </Button>
      </div>
      <Button
        variant="destructive"
        disabled={count === 0}
        onClick={() =>
          onDelete(matching ? { matching: matching.filter, count } : { images: [...selection].map(([id, filename]) => ({ id, filename })) })
        }
      >
        Delete {plural(count, "image")}
      </Button>
    </section>
  );
}

/** Links copies made before the plugin recorded pairs, matched by name and shape on the server. A one-time task, so after a run it shrinks to a line. */
export function LinkOlderCopies({ checked, onLinked }: { checked: { checkedAt: string; linked: number } | null; onLinked: () => void }) {
  const toasts = useKumoToastManager();
  const [linking, setLinking] = useState(false);
  const link = async () => {
    setLinking(true);
    try {
      const { linked } = await callRoute<{ linked: number }>("copies/link-older");
      toasts.add({
        title: linked === 0 ? "No unlinked older copies found" : linked === 1 ? "Linked 1 older copy" : `Linked ${linked} older copies`,
        variant: "success",
      });
      onLinked();
    } catch (err) {
      toasts.add({ title: "Couldn't look for older copies", description: errorMessage(err), variant: "error" });
    } finally {
      setLinking(false);
    }
  };
  if (checked) {
    return (
      <p className="flex flex-wrap items-center gap-1 text-sm text-kumo-subtle">
        Older copies checked on {formatDate(checked.checkedAt)} · {checked.linked.toLocaleString()} linked ·
        <Button size="sm" variant="ghost" loading={linking} onClick={() => void link()}>
          Check again
        </Button>
      </p>
    );
  }
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-tint p-3">
      <div className="grid gap-0.5">
        <span className="font-medium">Link copies made before pairing existed?</span>
        <span className="text-sm text-kumo-subtle">
          Finds upscaled copies made before the plugin linked them to their originals, matched by name and shape. Run it once.
        </span>
      </div>
      <Button variant="primary" loading={linking} onClick={() => void link()}>
        Find older copies
      </Button>
    </div>
  );
}
