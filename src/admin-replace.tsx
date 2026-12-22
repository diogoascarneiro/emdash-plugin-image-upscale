import { Badge, Banner, Button, Checkbox, Dialog, Loader, Radio, Switch, type BadgeVariant } from "@cloudflare/kumo";
import { CaretDownIcon, CaretRightIcon } from "@phosphor-icons/react";
import { useEffect, useState, type ReactNode } from "react";
import { editorUrl, errorMessage, replaceApi } from "./admin-api";
import {
  countOf,
  EntryLinks,
  formatDimensions,
  LocaleTag,
  plural,
  REVISIONS_NOTE,
  Thumbnail,
  useEntryInfo,
  useSite,
  type ContentWords,
} from "./admin-shared";
import { groupTranslations } from "./translations";
import { archivedOriginalFilename } from "./plan";
import { runWithConcurrency } from "./pool";
import {
  deletesOriginal,
  goesLive,
  postKey,
  previewPosts,
  previewReplace,
  replaceInPosts,
  type PostOutcome,
  type PostPreview,
  type PublishingState,
  type ReplaceSummary,
} from "./replace";
import type { MediaPreview, MediaUsage } from "./upscale";

export interface ReplacePair {
  original: MediaPreview;
  copy: MediaPreview;
  /** Posts already known to show the original, listed straight away while the full scan looks for links to it. */
  usedIn?: MediaUsage["entries"];
}

export type ReplaceOutcome = ReplaceSummary | { error: string };
/** Keyed by the original's media id. */
export type ReplaceResults = Map<string, ReplaceOutcome>;

/** One line for a result row: how many posts changed, and how many still need an editor. */
export function replaceSummaryText(outcome: ReplaceOutcome, words: ContentWords): string {
  if ("error" in outcome) return `Replace failed: ${outcome.error}`;
  const count = (outcomes: PostOutcome[]) => outcome.posts.filter((post) => outcomes.includes(post.outcome)).length;
  const done = count(["published", "draft-saved", "updated", "needs-publishing"]);
  const attention = count(["needs-publishing", "failed"]);
  const drafts = count(["draft-saved"]);
  return [
    done > 0 ? `✓ Replaced in ${countOf(done, words)}` : "Not replaced",
    drafts > 0 ? `${drafts} saved as ${drafts === 1 ? "a draft" : "drafts"}` : "",
    attention > 0 ? `${attention} need${attention === 1 ? "s" : ""} attention` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

const STATE_LABELS: Record<PublishingState, { label: string; variant: BadgeVariant }> = {
  draft: { label: "Draft", variant: "secondary" },
  published: { label: "Published", variant: "secondary" },
  "published-with-changes": { label: "Unpublished edits", variant: "warning" },
  scheduled: { label: "Scheduled", variant: "warning" },
};

// What a replace does to posts that don't follow the Publish / Save as draft choice, shown under the ticked row.
function postNote(post: PostPreview, publish: Publish): string | undefined {
  if (post.state === "scheduled") return "Saved to its scheduled update, which publishes it.";
  if (post.state === "published-with-changes" && publish === "publish")
    return "Saved as a draft only, so its other edits aren't published.";
  if (post.savesLive && publish === "draft") return "Its collection has no drafts, so the live page changes now.";
  return undefined;
}

export const POST_OUTCOME_LABELS: Record<PostOutcome, { label: string; variant: BadgeVariant }> = {
  published: { label: "Published", variant: "success" },
  "draft-saved": { label: "Saved as draft", variant: "info" },
  updated: { label: "Draft updated", variant: "info" },
  "needs-publishing": { label: "Needs publishing", variant: "warning" },
  unchanged: { label: "Not changed", variant: "secondary" },
  failed: { label: "Failed", variant: "error" },
};

const PREVIEWS_AT_A_TIME = 2;

type Publish = "publish" | "draft";
type Preview = {
  posts: PostPreview[];
  otherReferences: string[];
  /** Only the posts known up front so far: the full scan is still running, or failed. */
  partial?: "scanning" | "failed";
};
type LoadedPreview = Preview | { error: string };

function PostLink({ collection, id, title }: { collection: string; id: string; title: string | null }) {
  return (
    <a href={editorUrl(collection, id)} target="_blank" rel="noopener noreferrer" className="truncate text-kumo-link">
      {title ?? id}
    </a>
  );
}

function SummaryView({ pair, result }: { pair: ReplacePair; result: ReplaceOutcome }) {
  const info = useEntryInfo("error" in result ? [] : result.posts);
  if ("error" in result) return <Banner variant="error" title={`Couldn't replace ${pair.original.filename}`} description={result.error} />;
  const leftovers = [...result.remaining.entries.map((entry) => entry.title ?? entry.id), ...result.remaining.otherReferences];
  return (
    <div className="grid gap-2">
      <ul className="grid divide-y divide-kumo-line rounded-lg border border-kumo-line text-sm">
        {result.posts.map((post) => (
          <li key={postKey(post)} className="grid min-w-0 gap-1 px-3 py-2">
            <span className="flex min-w-0 items-start justify-between gap-2">
              <span className="min-w-0 break-words font-medium">{post.title ?? post.id}</span>
              <Badge className="shrink-0" variant={POST_OUTCOME_LABELS[post.outcome].variant}>
                {POST_OUTCOME_LABELS[post.outcome].label}
              </Badge>
            </span>
            <EntryLinks collection={post.collection} id={post.id} liveUrl={info.get(postKey(post))?.liveUrl} />
            {post.message && <span className="text-kumo-subtle">{post.message}</span>}
          </li>
        ))}
      </ul>
      <p className="text-sm text-kumo-subtle">
        {result.originalDeleted
          ? "The old image was deleted."
          : leftovers.length > 0
            ? `The old image is kept: still used by ${leftovers.join(", ")}.`
            : `The old image is kept as "${pair.original.filename}".`}
      </p>
    </div>
  );
}

/** Loads each original's posts with every post ticked, and replaces only the ticked ones. */
function useReplacePlan(pairs: ReplacePair[], active: boolean) {
  const [previews, setPreviews] = useState<Map<string, LoadedPreview>>(new Map());
  const [selected, setSelected] = useState<Map<string, Set<string>>>(new Map());
  const [publish, setPublish] = useState<Publish>("publish");
  const [keepOriginal, setKeepOriginal] = useState(true);
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<ReplaceResults | null>(null);
  const [round, setRound] = useState(0);
  // Keyed on the ids: callers build `pairs` on every render.
  const ids = pairs.map((pair) => pair.original.id).join(",");

  useEffect(() => {
    // Cleared while closed, so reopening never flashes the last run's results.
    setPreviews(new Map());
    setSelected(new Map());
    setResults(null);
    setProgress(null);
    setKeepOriginal(true);
    setDeleteConfirmed(false);
    if (!active || !ids) return;
    let cancelled = false;
    void runWithConcurrency(
      ids.split(","),
      PREVIEWS_AT_A_TIME,
      async (id) => {
        let known: PostPreview[] = [];
        const show = (loaded: LoadedPreview) => {
          if (cancelled) return;
          setPreviews((current) => new Map(current).set(id, loaded));
          if ("error" in loaded) return;
          // Posts listed earlier keep their tick or untick; new ones start ticked.
          const listed = new Set(known.map(postKey));
          setSelected((current) => {
            const ticked = current.get(id);
            const keys = loaded.posts.map(postKey).filter((key) => !listed.has(key) || ticked?.has(key));
            return new Map(current).set(id, new Set(keys));
          });
          known = loaded.posts;
        };
        const usedIn = pairs.find((pair) => pair.original.id === id)?.usedIn ?? [];
        // The list is only a head start, so if it can't be read the full scan decides.
        if (usedIn.length > 0) {
          const posts = await previewPosts(replaceApi, usedIn).catch(() => []);
          if (posts.length > 0) show({ posts, otherReferences: [], partial: "scanning" });
        }
        try {
          show(await previewReplace(replaceApi, id));
        } catch (err) {
          show(known.length > 0 ? { posts: known, otherReferences: [], partial: "failed" } : { error: errorMessage(err) });
        }
      },
      () => cancelled,
    );
    return () => {
      cancelled = true;
    };
  }, [active, ids, round]);

  const postsOf = (id: string) => {
    const preview = previews.get(id);
    return preview && !("error" in preview) ? preview.posts : [];
  };
  const pickedOf = (id: string) => postsOf(id).filter((post) => selected.get(id)?.has(postKey(post)));
  const picked = pairs.flatMap((pair) => pickedOf(pair.original.id));
  const deletes = (id: string) => deletesOriginal({ keepOriginal, posts: postsOf(id).length, picked: pickedOf(id).length });

  const run = async () => {
    const targets = pairs.filter((pair) => pickedOf(pair.original.id).length > 0);
    const collected: ReplaceResults = new Map();
    setProgress(0);
    for (const [index, pair] of targets.entries()) {
      const id = pair.original.id;
      try {
        collected.set(
          id,
          await replaceInPosts(
            replaceApi,
            { originalId: id, copyId: pair.copy.id },
            { publish: publish === "publish", keepOriginal: !deletes(id), posts: pickedOf(id) },
          ),
        );
      } catch (err) {
        collected.set(id, { error: errorMessage(err) });
      }
      setProgress(index + 1);
    }
    setResults(collected);
    return collected;
  };

  return {
    previews,
    selected,
    setPostsFor: (id: string, keys: Set<string>) => setSelected((current) => new Map(current).set(id, keys)),
    postsOf,
    pickedOf,
    // Waits for the full scan too, so posts that only link to the image aren't missed.
    loading: pairs.some(({ original }) => {
      const preview = previews.get(original.id);
      return !preview || ("partial" in preview && preview.partial === "scanning");
    }),
    pickedCount: picked.length,
    publishCount: picked.filter((post) => goesLive(post, publish === "publish")).length,
    // The choice only changes published posts in collections with drafts.
    hasPublishChoice: picked.some((post) => post.state === "published" && !post.savesLive),
    deleting: pairs.some((pair) => deletes(pair.original.id)),
    someKept: pairs.some((pair) => !deletes(pair.original.id)),
    publish,
    setPublish,
    keepOriginal,
    setKeepOriginal,
    deleteConfirmed,
    setDeleteConfirmed,
    running: progress !== null && results === null,
    progress,
    results,
    run,
    /** Loads the posts again, to replace in the ones left out last time. */
    restart: () => setRound((value) => value + 1),
  };
}
type ReplacePlan = ReturnType<typeof useReplacePlan>;

interface PostChecklistProps {
  posts: PostPreview[];
  selected: Set<string>;
  onChange: (selected: Set<string>) => void;
  publish: Publish;
  /** Hidden inside a batch group, whose header already selects all. */
  header?: boolean;
}

function postLabel(post: PostPreview): string {
  return `${post.title ?? post.id}${post.locale ? ` (${post.locale})` : ""}`;
}

/** Posts by collection, in the order each collection first appears. */
function collectionsOf(posts: PostPreview[]): Array<[string, PostPreview[]]> {
  const byCollection = new Map<string, PostPreview[]>();
  for (const post of posts) byCollection.set(post.collection, [...(byCollection.get(post.collection) ?? []), post]);
  return [...byCollection];
}

function PostChecklist({ posts, selected, onChange, publish, header = true }: PostChecklistProps) {
  const site = useSite();
  const count = posts.filter((post) => selected.has(postKey(post))).length;
  const toggle = (key: string, checked: boolean) => {
    const next = new Set(selected);
    if (checked) next.add(key);
    else next.delete(key);
    onChange(next);
  };
  return (
    <div className="overflow-hidden rounded-lg border border-kumo-line text-sm">
      {header && posts.length > 1 && (
        <div className="border-b border-kumo-line bg-kumo-tint px-3 py-2">
          <Checkbox
            label={`${count} of ${posts.length} selected`}
            checked={count === posts.length}
            indeterminate={count > 0 && count < posts.length}
            onCheckedChange={(checked) => onChange(checked ? new Set(posts.map(postKey)) : new Set())}
          />
        </div>
      )}
      {collectionsOf(posts).map(([collection, inCollection]) => (
        <div key={collection}>
          {site.collectionLabel(collection) && (
            <div className="border-b border-kumo-line px-3 py-1 text-xs font-medium text-kumo-subtle">
              {site.collectionLabel(collection)}
            </div>
          )}
          <ul className="grid divide-y divide-kumo-line">
            {groupTranslations(inCollection, site.defaultLocale)
              .flatMap(({ main, translations }) => [main, ...translations].map((post) => ({ post, isTranslation: post !== main })))
              .map(({ post, isTranslation }) => {
                const key = postKey(post);
                const ticked = selected.has(key);
                const note = ticked ? postNote(post, publish) : undefined;
                return (
                  <li key={key} className={`grid gap-0.5 py-2 pr-3 ${isTranslation ? "pl-8" : "pl-3"}`}>
                    <span className="flex min-w-0 items-center gap-2">
                      <Checkbox
                        aria-label={`Replace in ${postLabel(post)}`}
                        checked={ticked}
                        onCheckedChange={(checked) => toggle(key, checked === true)}
                      />
                      <PostLink {...post} />
                      <LocaleTag locale={post.locale} />
                      <Badge className="ml-auto shrink-0" variant={STATE_LABELS[post.state].variant}>
                        {STATE_LABELS[post.state].label}
                      </Badge>
                    </span>
                    {note && <span className="pl-7 text-xs text-kumo-warning">{note}</span>}
                  </li>
                );
              })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function ReplaceOptionsFields({ plan, single }: { plan: ReplacePlan; single?: ReplacePair }) {
  const { words } = useSite();
  const unticked = single ? plan.postsOf(single.original.id).length - plan.pickedOf(single.original.id).length : 0;
  return (
    <div className="grid gap-3 text-sm">
      {plan.hasPublishChoice && (
        <Radio.Group
          legend={`Published ${words.many}`}
          value={plan.publish}
          onValueChange={(value) => plan.setPublish(value === "draft" ? "draft" : "publish")}
        >
          <Radio.Item label="Publish the change" description="Live pages show the upscaled image within about a minute." value="publish" />
          <Radio.Item label="Save as draft" description="Live pages keep the old image until an editor publishes." value="draft" />
        </Radio.Group>
      )}
      {unticked > 0 ? (
        <p className="text-kumo-subtle">
          The old image is kept: {unticked} unticked {unticked === 1 ? words.one : words.many} still {unticked === 1 ? "uses" : "use"} it.
        </p>
      ) : (
        <div className="grid gap-1">
          <Switch
            label={single ? `Keep the old image as "${archivedOriginalFilename(single.original.filename)}"` : "Keep the old images"}
            checked={plan.keepOriginal}
            onCheckedChange={plan.setKeepOriginal}
          />
          {!plan.keepOriginal && !single && plan.someKept && (
            <span className="text-kumo-subtle">Images with unticked {words.many} are kept.</span>
          )}
          {plan.deleting && <span className="text-kumo-subtle">{REVISIONS_NOTE}</span>}
          {plan.deleting && (
            <Checkbox
              label="I understand the old images are permanently deleted once nothing uses them"
              checked={plan.deleteConfirmed}
              onCheckedChange={(checked) => plan.setDeleteConfirmed(checked === true)}
            />
          )}
        </div>
      )}
    </div>
  );
}

function confirmTitle(plan: ReplacePlan, words: ContentWords): string {
  return `Replace in ${countOf(plan.pickedCount, words)}${plan.publishCount > 0 ? ` and publish ${plan.publishCount} of them` : ""}?`;
}

function PreviewState({ preview }: { preview: LoadedPreview | undefined }) {
  const { words } = useSite();
  if (!preview) {
    return (
      <span className="flex items-center gap-2 text-sm text-kumo-subtle">
        <Loader size="sm" aria-hidden /> Finding the {words.many} that use it…
      </span>
    );
  }
  if ("error" in preview) return <Banner variant="error" title={`Couldn't find the ${words.many}`} description={preview.error} />;
  if (preview.partial) {
    return (
      <p className="text-sm text-kumo-subtle" role="status">
        {preview.partial === "scanning"
          ? `Checking for ${words.many} that only link to it…`
          : `Couldn't check for ${words.many} that only link to it. If any do, the old image is kept.`}
      </p>
    );
  }
  if (preview.posts.length === 0) {
    return (
      <p className="text-sm text-kumo-subtle">
        No {words.many} use this image.
        {preview.otherReferences.length > 0 && ` It's used by: ${preview.otherReferences.join(", ")}. Change those by hand.`}
      </p>
    );
  }
  return null;
}

interface InlineReplaceProps {
  pair: ReplacePair;
  /** Shown next to the Replace button, and on their own once the replace is done. */
  actions: ReactNode;
}

/** The single-image result's post picker: tick posts, choose publish or draft, confirm, replace. */
export function InlineReplace({ pair, actions }: InlineReplaceProps) {
  const plan = useReplacePlan([pair], true);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const id = pair.original.id;
  const preview = plan.previews.get(id);
  const posts = plan.postsOf(id);
  const result = plan.results?.get(id);
  const { words } = useSite();

  return (
    <section className="grid gap-3 border-t border-kumo-hairline pt-3" aria-label={`Replace in ${words.area}`}>
      <h3 className="text-sm font-semibold">
        Replace in {words.area} {posts.length > 0 && <span className="font-normal text-kumo-subtle">· used in {posts.length}</span>}
      </h3>
      {result ? (
        <SummaryView pair={pair} result={result} />
      ) : (
        <>
          <PreviewState preview={preview} />
          {posts.length > 0 && (
            <PostChecklist
              posts={posts}
              selected={plan.selected.get(id) ?? new Set()}
              onChange={(keys) => plan.setPostsFor(id, keys)}
              publish={plan.publish}
            />
          )}
          {preview && !("error" in preview) && preview.otherReferences.length > 0 && (
            <p className="text-sm text-kumo-subtle">Not replaced here: {preview.otherReferences.join(", ")}. Change those by hand.</p>
          )}
          {posts.length > 0 && <ReplaceOptionsFields plan={plan} single={pair} />}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {result && !("error" in result) && result.remaining.entries.length > 0 && (
          <Button variant="secondary" onClick={plan.restart}>
            Replace in the other {words.many}…
          </Button>
        )}
        {!result && posts.length > 0 && (
          <Button
            variant={plan.deleting ? "destructive" : "primary"}
            disabled={plan.pickedCount === 0 || (plan.deleting && !plan.deleteConfirmed)}
            onClick={() => setConfirmOpen(true)}
          >
            Replace in {countOf(plan.pickedCount, words)}…
          </Button>
        )}
        {actions}
      </div>

      <Dialog.Root open={confirmOpen} onOpenChange={(next) => !next && !plan.running && setConfirmOpen(false)}>
        <Dialog className="w-full max-w-md p-6" size="sm">
          <Dialog.Title className="text-lg font-semibold">{confirmTitle(plan, words)}</Dialog.Title>
          <Dialog.Description className="mt-2 text-sm text-kumo-subtle">
            {pair.original.filename} → {pair.copy.filename} ({formatDimensions(pair.copy.width, pair.copy.height)}). Alt text and captions
            are unchanged.{plan.deleting ? " The old image is deleted once nothing uses it." : ""}
          </Dialog.Description>
          <div className="mt-6 flex justify-end gap-2">
            <Button variant="secondary" disabled={plan.running} onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button
              variant={plan.deleting ? "destructive" : "primary"}
              loading={plan.running}
              onClick={() => void plan.run().then(() => setConfirmOpen(false))}
            >
              {plan.running ? "Replacing…" : "Replace"}
            </Button>
          </div>
        </Dialog>
      </Dialog.Root>
    </section>
  );
}

function PairGroup({ pair, plan }: { pair: ReplacePair; plan: ReplacePlan }) {
  const [open, setOpen] = useState(false);
  const id = pair.original.id;
  const posts = plan.postsOf(id);
  const selected = plan.selected.get(id) ?? new Set<string>();
  const count = plan.pickedOf(id).length;
  const listId = `replace-posts-${id}`;
  const { words } = useSite();
  return (
    <li className="grid gap-2 py-2">
      <div className="flex min-w-0 items-center gap-2 text-sm">
        <Checkbox
          aria-label={`Replace ${pair.original.filename} in all its ${words.many}`}
          checked={posts.length > 0 && count === posts.length}
          indeterminate={count > 0 && count < posts.length}
          disabled={posts.length === 0}
          onCheckedChange={(checked) => plan.setPostsFor(id, checked ? new Set(posts.map(postKey)) : new Set())}
        />
        <span className="flex shrink-0 items-center gap-1 text-xs text-kumo-subtle" aria-hidden>
          <Thumbnail image={pair.original} /> → <Thumbnail image={pair.copy} />
        </span>
        <span className="truncate font-medium">{pair.original.filename}</span>
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto shrink-0"
          aria-expanded={open}
          aria-controls={listId}
          aria-label={`Show the ${words.many} that use ${pair.original.filename}, ${count} of ${posts.length} selected`}
          disabled={posts.length === 0}
          onClick={() => setOpen((value) => !value)}
        >
          {count} of {countOf(posts.length, words)} {open ? <CaretDownIcon aria-hidden /> : <CaretRightIcon aria-hidden />}
        </Button>
      </div>
      <PreviewState preview={plan.previews.get(id)} />
      {open && posts.length > 0 && (
        <div id={listId} className="pl-7">
          <PostChecklist
            posts={posts}
            selected={selected}
            onChange={(keys) => plan.setPostsFor(id, keys)}
            publish={plan.publish}
            header={false}
          />
        </div>
      )}
    </li>
  );
}

interface ReplaceDialogProps {
  pairs: ReplacePair[];
  open: boolean;
  onClose: () => void;
  onReplaced: (results: ReplaceResults) => void;
}

/** Batch results: posts grouped under each image, all ticked, untick any post or a whole image. */
export function ReplaceDialog({ pairs, open, onClose, onReplaced }: ReplaceDialogProps) {
  const plan = useReplacePlan(pairs, open);
  const single = pairs.length === 1 ? pairs[0] : undefined;
  const results = plan.results;
  const { words } = useSite();

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && !plan.running && onClose()} disablePointerDismissal>
      <Dialog className="max-h-[90vh] w-full max-w-lg overflow-y-auto p-6" size="sm">
        <Dialog.Title className="text-lg font-semibold">
          {results
            ? "Replace finished"
            : single
              ? `Replace ${single.original.filename} in ${words.area}`
              : `Replace ${plural(pairs.length, "image")} in ${words.area}`}
        </Dialog.Title>

        {results ? (
          <div className="mt-3 grid gap-4">
            {pairs.map((pair) => {
              const result = results.get(pair.original.id);
              return result ? (
                <section key={pair.original.id} className="grid gap-2">
                  {!single && <h3 className="truncate text-sm font-semibold">{pair.original.filename}</h3>}
                  <SummaryView pair={pair} result={result} />
                </section>
              ) : null;
            })}
          </div>
        ) : (
          <div className="mt-2 grid gap-3 text-sm">
            <Dialog.Description className="text-kumo-subtle">
              {single
                ? `${single.original.filename} → ${single.copy.filename} (${formatDimensions(single.copy.width, single.copy.height)}). Alt text and captions are unchanged.`
                : `Untick any ${words.one}, or a whole image, to leave it as it is. Alt text and captions are unchanged.`}
            </Dialog.Description>
            {single ? (
              <>
                <PreviewState preview={plan.previews.get(single.original.id)} />
                {plan.postsOf(single.original.id).length > 0 && (
                  <PostChecklist
                    posts={plan.postsOf(single.original.id)}
                    selected={plan.selected.get(single.original.id) ?? new Set()}
                    onChange={(keys) => plan.setPostsFor(single.original.id, keys)}
                    publish={plan.publish}
                  />
                )}
              </>
            ) : (
              <ul className="grid max-h-80 divide-y divide-kumo-line overflow-y-auto">
                {pairs.map((pair) => (
                  <PairGroup key={pair.original.id} pair={pair} plan={plan} />
                ))}
              </ul>
            )}
            {!plan.loading && plan.pickedCount > 0 && <ReplaceOptionsFields plan={plan} single={single} />}
          </div>
        )}

        <div className="mt-6 flex justify-end gap-2">
          {results ? (
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          ) : (
            <>
              <Button variant="secondary" disabled={plan.running} onClick={onClose}>
                Cancel
              </Button>
              <Button
                variant={plan.deleting ? "destructive" : "primary"}
                loading={plan.running}
                disabled={plan.loading || plan.pickedCount === 0 || (plan.deleting && !plan.deleteConfirmed)}
                onClick={() => void plan.run().then(onReplaced)}
              >
                {plan.running
                  ? single
                    ? "Replacing…"
                    : `Replacing… ${plan.progress} of ${pairs.length}`
                  : plan.loading || plan.pickedCount === 0
                    ? "Replace"
                    : `Replace in ${countOf(plan.pickedCount, words)}`}
              </Button>
            </>
          )}
        </div>
      </Dialog>
    </Dialog.Root>
  );
}

interface ReplaceBarProps {
  /** How many images are ticked; more than `pairs` when a picked image's copy is no longer known. */
  selected: number;
  pairs: ReplacePair[];
  onClear: () => void;
  onReplaced: () => void;
}

/** Selection bar for the "Used, with an upscaled copy" view: swaps the copies into posts, never deletes. */
export function ReplaceBar({ selected, pairs, onClear, onReplaced }: ReplaceBarProps) {
  const [open, setOpen] = useState(false);
  const [replaced, setReplaced] = useState(false);
  const { words } = useSite();
  return (
    <section
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-kumo-line bg-kumo-base p-4"
      aria-label={`Replace in ${words.area}`}
    >
      <div className="flex items-center gap-3">
        <span className="font-semibold">{plural(selected, "selected image")}</span>
        <Button size="sm" variant="ghost" onClick={onClear}>
          Clear selection
        </Button>
      </div>
      <Button variant="primary" disabled={pairs.length === 0} onClick={() => setOpen(true)}>
        Replace in {words.area}…
      </Button>
      {pairs.length < selected && (
        <p className="basis-full text-sm text-kumo-warning">
          {plural(selected - pairs.length, "selected image")} can't be replaced from here. Clear the selection and pick them again.
        </p>
      )}
      <ReplaceDialog
        pairs={pairs}
        open={open}
        onClose={() => {
          setOpen(false);
          if (replaced) onReplaced();
        }}
        onReplaced={(results) => setReplaced([...results.values()].some((result) => !("error" in result)))}
      />
    </section>
  );
}
