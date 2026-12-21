import { Banner, Button, Checkbox, Dialog, Loader, Meter, useKumoToastManager } from "@cloudflare/kumo";
import { useRef, useState } from "react";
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

interface DeleteBarProps {
  selection: Map<string, string>;
  /** Set when "all matching" is chosen instead of picked images. */
  matching: { filter: LibraryFilter; total: number } | null;
  imagesAtATime: number;
  onClear: () => void;
  onDeleted: () => void;
}

/** Selection bar for the cleanup views: deletes images, each re-checked with a full usage scan first. */
export function DeleteBar({ selection, matching, imagesAtATime, onClear, onDeleted }: DeleteBarProps) {
  const [open, setOpen] = useState(false);
  const [images, setImages] = useState<BatchImage[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [results, setResults] = useState<DeleteResult[] | null>(null);
  const [running, setRunning] = useState(false);
  const count = matching ? Math.min(matching.total, MAX_BATCH_IMAGES) : selection.size;
  const label = matching ? `All ${count} matching images` : plural(count, "selected image");

  // Ignores a slow list from an earlier opening.
  const latestRequest = useRef(0);
  const openDialog = () => {
    const request = ++latestRequest.current;
    setOpen(true);
    setConfirmed(false);
    setResults(null);
    setLoadError(null);
    if (!matching) {
      setImages([...selection].map(([id, filename]) => ({ id, filename })));
      return;
    }
    setImages(null);
    callRoute<{ items: BatchImage[] }>("library/matching", matching.filter)
      .then((page) => request === latestRequest.current && setImages(page.items))
      .catch((err) => request === latestRequest.current && setLoadError(errorMessage(err)));
  };

  const run = async () => {
    if (!images) return;
    setRunning(true);
    const collected: DeleteResult[] = [];
    setResults([]);
    await runWithConcurrency(images, imagesAtATime, async (image) => {
      let result: DeleteResult;
      try {
        const { deleted, usage } = await callRoute<{ deleted: boolean; usage: MediaUsage }>("media/delete", { mediaId: image.id });
        result = deleted ? { image, status: "deleted" } : { image, status: "in-use", usage };
      } catch (err) {
        result = { image, status: "failed", message: errorMessage(err) };
      }
      collected.push(result);
      setResults([...collected]);
    });
    setRunning(false);
  };

  const close = () => {
    setOpen(false);
    if (results) onDeleted();
  };

  const finished = results !== null && !running;
  const deleted = results?.filter((result) => result.status === "deleted").length ?? 0;
  const skipped = results?.filter((result) => result.status !== "deleted") ?? [];

  return (
    <section
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4"
      aria-label="Delete images"
    >
      <div className="flex items-center gap-3">
        <span className="font-semibold">{label}</span>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear selection
        </Button>
      </div>
      <Button variant="destructive" disabled={count === 0} onClick={openDialog}>
        Delete {plural(count, "image")}
      </Button>

      <Dialog.Root open={open} onOpenChange={(next) => !next && !running && close()} disablePointerDismissal>
        <Dialog className="max-h-[90vh] w-full max-w-md overflow-y-auto p-6" size="sm">
          <Dialog.Title className="text-lg font-semibold">
            {finished ? `Deleted ${plural(deleted, "image")}` : `Delete ${plural(images?.length ?? count, "image")} permanently?`}
          </Dialog.Title>

          {results ? (
            <div className="mt-3 grid gap-3 text-sm" aria-live="polite">
              <Meter
                label="Progress"
                value={images?.length ? (results.length / images.length) * 100 : 100}
                customValue={`${results.length} / ${images?.length ?? 0}`}
              />
              {finished && skipped.length > 0 && (
                <div className="grid gap-2">
                  <p className="font-medium">{plural(skipped.length, "image")} not deleted</p>
                  <ul className="grid divide-y divide-kumo-line rounded-lg border border-kumo-line">
                    {skipped.map((result) => (
                      <li key={result.image.id} className="grid gap-1 px-3 py-2">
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
                <li>The files and their media items are removed. This can't be undone.</li>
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
            {results ? (
              <Button variant="primary" disabled={running} onClick={close}>
                {running ? "Deleting…" : "Done"}
              </Button>
            ) : (
              <>
                <Button variant="secondary" onClick={close}>
                  Cancel
                </Button>
                <Button variant="destructive" disabled={!images || images.length === 0 || !confirmed} onClick={() => void run()}>
                  Delete {plural(images?.length ?? count, "image")}
                </Button>
              </>
            )}
          </div>
        </Dialog>
      </Dialog.Root>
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
