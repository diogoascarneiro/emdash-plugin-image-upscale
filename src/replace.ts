import type { MediaUsage } from "./upscale";

/** The fields of EmDash's media item (GET /_emdash/api/media/{id}) that references copy. */
export interface ReplacementMedia {
  id: string;
  storageKey: string;
  filename: string;
  mimeType: string;
  width?: number | null;
  height?: number | null;
  blurhash?: string | null;
  dominantColor?: string | null;
}

/** The fields of EmDash's content item (GET /_emdash/api/content/{collection}/{id}) this module reads. */
export interface ContentItem {
  id: string;
  status: string;
  data: Record<string, unknown>;
  liveRevisionId?: string | null;
  draftRevisionId?: string | null;
  scheduledAt?: string | null;
  locale?: string | null;
  translationGroup?: string | null;
  seo?: { image?: string | null } | null;
}

export interface VersionedContent {
  item: ContentItem;
  _rev?: string;
}

export type PublishingState = "draft" | "published" | "published-with-changes" | "scheduled";

/** Same states as the EmDash editor shows. */
export function publishingState(item: ContentItem): PublishingState {
  if (item.scheduledAt) return "scheduled";
  const live = Boolean(item.liveRevisionId) || item.status === "published";
  if (!live) return "draft";
  return item.draftRevisionId && item.draftRevisionId !== item.liveRevisionId ? "published-with-changes" : "published";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mentions(value: unknown, text: string): boolean {
  return typeof value === "string" && value.includes(text);
}

/** Image fields keep `id` + `meta.storageKey`; Portable Text images keep `asset._ref` + `asset.url`. */
function isReferenceTo(node: Record<string, unknown>, from: ReplacementMedia): boolean {
  const asset = isRecord(node.asset) ? node.asset : null;
  const meta = isRecord(node.meta) ? node.meta : null;
  return (
    node.id === from.id ||
    node._ref === from.id ||
    asset?._ref === from.id ||
    mentions(asset?.url, from.storageKey) ||
    meta?.storageKey === from.storageKey ||
    mentions(node.url, from.storageKey) ||
    mentions(node.src, from.storageKey)
  );
}

/**
 * Points every reference to `from` at `to`: ids and storage keys anywhere in the value (URLs and
 * HTML included), plus the size, type and placeholder fields stored next to an image reference.
 * Alt text and captions stay.
 */
export function replaceMediaReferences(value: unknown, from: ReplacementMedia, to: ReplacementMedia): unknown {
  if (typeof value === "string") return value.split(from.storageKey).join(to.storageKey).split(from.id).join(to.id);
  if (Array.isArray(value)) return value.map((item) => replaceMediaReferences(item, from, to));
  if (!isRecord(value)) return value;
  const replaced = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceMediaReferences(item, from, to)]));
  if (!isReferenceTo(value, from)) return replaced;
  if (typeof replaced.width === "number" && to.width) replaced.width = to.width;
  if (typeof replaced.height === "number" && to.height) replaced.height = to.height;
  if (typeof replaced.mimeType === "string") replaced.mimeType = to.mimeType;
  if (typeof replaced.filename === "string") replaced.filename = to.filename;
  if (isRecord(replaced.meta)) {
    const meta = { ...replaced.meta };
    if ("blurhash" in meta) meta.blurhash = to.blurhash ?? null;
    if ("dominantColor" in meta) meta.dominantColor = to.dominantColor ?? null;
    replaced.meta = meta;
  }
  return replaced;
}

/** Only the fields that change, since EmDash merges partial data into the current draft. */
export function rewriteContent(
  item: ContentItem,
  from: ReplacementMedia,
  to: ReplacementMedia,
): { data: Record<string, unknown>; seoImage: string | null } {
  const data: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(item.data)) {
    const next = replaceMediaReferences(value, from, to);
    if (JSON.stringify(next) !== JSON.stringify(value)) data[field] = next;
  }
  const image = item.seo?.image;
  const seoImage = typeof image === "string" && image.includes(from.storageKey) ? image.split(from.storageKey).join(to.storageKey) : null;
  return { data, seoImage };
}

export type PostOutcome = "published" | "draft-saved" | "updated" | "needs-publishing" | "unchanged" | "failed";

export interface PostResult {
  collection: string;
  id: string;
  title: string | null;
  outcome: PostOutcome;
  message: string | null;
}

export interface ReplaceApi {
  getMedia(id: string): Promise<ReplacementMedia>;
  findUsage(mediaId: string): Promise<MediaUsage>;
  getContent(collection: string, id: string): Promise<VersionedContent>;
  saveContent(
    collection: string,
    id: string,
    body: { data: Record<string, unknown>; seo?: { image: string }; _rev?: string },
  ): Promise<VersionedContent>;
  publishContent(collection: string, id: string, rev: string | undefined): Promise<unknown>;
  deleteMedia(mediaId: string): Promise<{ deleted: boolean; usage: MediaUsage }>;
}

export interface ReplaceOptions {
  /** Publish published posts that had no other unpublished changes. */
  publish: boolean;
  keepOriginal: boolean;
  /** The posts the editor picked; posts found by the fresh scan but not picked are left alone. */
  posts?: ReadonlyArray<{ collection: string; id: string }>;
}

export function postKey(post: { collection: string; id: string }): string {
  return `${post.collection}:${post.id}`;
}

export interface ReplaceSummary {
  posts: PostResult[];
  originalDeleted: boolean;
  /** What still uses the original afterwards. */
  remaining: MediaUsage;
}

/**
 * The SEO image isn't revisioned, so it's only changed when the post isn't live yet or is being
 * published; otherwise a draft-only replace would change the live page.
 */
async function replaceInPost(
  api: ReplaceApi,
  entry: MediaUsage["entries"][number],
  from: ReplacementMedia,
  to: ReplacementMedia,
  options: ReplaceOptions,
): Promise<PostResult> {
  const result = (outcome: PostOutcome, message: string | null = null): PostResult => ({ ...entry, outcome, message });
  const { item, _rev } = await api.getContent(entry.collection, entry.id);
  const state = publishingState(item);
  const publishNow = options.publish && state === "published";
  const { data, seoImage } = rewriteContent(item, from, to);
  const seo = seoImage && (state === "draft" || publishNow) ? { image: seoImage } : undefined;
  const seoHeldBack =
    seoImage && !seo ? "Its SEO image still uses the old image; change it in the post's SEO settings once it's published." : null;
  if (Object.keys(data).length === 0 && !seo) {
    return result(
      "unchanged",
      seoHeldBack
        ? "Only its SEO image uses the old image, and changing that would change the live page now. Change it in the post's SEO settings."
        : "The current version doesn't use the image; the live version may, until its draft is published.",
    );
  }
  const saved = await api.saveContent(entry.collection, entry.id, { data, ...(seo ? { seo } : {}), _rev });
  if (publishNow) {
    try {
      await api.publishContent(entry.collection, entry.id, saved._rev);
    } catch (error) {
      return result("needs-publishing", `Saved to its draft, but publishing failed: ${errorText(error)}`);
    }
    return result("published");
  }
  if (state === "draft") return result("updated");
  // Collections without revisions write straight to the live entry, so the SEO image can follow.
  if (publishingState(saved.item) === "published") {
    if (seoImage) await api.saveContent(entry.collection, entry.id, { data: {}, seo: { image: seoImage }, _rev: saved._rev });
    return result("published");
  }
  if (state === "published") return result("draft-saved", seoHeldBack);
  return result(
    "needs-publishing",
    state === "scheduled"
      ? "Saved to its scheduled update, which publishes it."
      : "Saved to its draft, which has other unpublished changes. Publish the post to show the new image.",
  );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function replaceInPosts(
  api: ReplaceApi,
  pair: { originalId: string; copyId: string },
  options: ReplaceOptions,
): Promise<ReplaceSummary> {
  const [from, to, usage] = await Promise.all([api.getMedia(pair.originalId), api.getMedia(pair.copyId), api.findUsage(pair.originalId)]);
  // An empty id or key would match between every character of every string.
  if (!from.id || !from.storageKey || !to.id || !to.storageKey) throw new Error("The media item has no id or storage key.");
  const picked = options.posts && new Set(options.posts.map(postKey));
  const posts: PostResult[] = [];
  // One post at a time keeps EmDash's edit locks and revision writes simple.
  for (const entry of usage.entries) {
    if (picked && !picked.has(postKey(entry))) continue;
    try {
      posts.push(await replaceInPost(api, entry, from, to, options));
    } catch (error) {
      posts.push({ ...entry, outcome: "failed", message: errorText(error) });
    }
  }
  if (!options.keepOriginal) {
    const { deleted, usage: remaining } = await api.deleteMedia(pair.originalId);
    return { posts, originalDeleted: deleted, remaining };
  }
  return { posts, originalDeleted: false, remaining: await api.findUsage(pair.originalId) };
}

export interface PostPreview {
  collection: string;
  id: string;
  title: string | null;
  state: PublishingState;
  locale: string | null;
  translationGroup: string | null;
  /** Published with no revision: its collection has no drafts, so any save changes the live page. */
  savesLive: boolean;
}

/** Whether replacing in this post changes its live page right away. */
export function goesLive(post: PostPreview, publish: boolean): boolean {
  return post.state === "published" && (publish || post.savesLive);
}

/** The original can only go once every post that uses it is replaced. */
export function deletesOriginal({ keepOriginal, posts, picked }: { keepOriginal: boolean; posts: number; picked: number }): boolean {
  return !keepOriginal && picked > 0 && picked === posts;
}

/** The posts a replace would touch, with their publishing state, for the confirmation dialog. */
export async function previewReplace(
  api: Pick<ReplaceApi, "findUsage" | "getContent">,
  originalId: string,
): Promise<{ posts: PostPreview[]; otherReferences: string[] }> {
  const usage = await api.findUsage(originalId);
  return {
    posts: await previewPosts(api, usage.entries),
    otherReferences: usage.otherReferences.filter((label) => label !== "SEO image"),
  };
}

/** The publishing state, locale and title of posts that use an image, without scanning for them. */
export async function previewPosts(api: Pick<ReplaceApi, "getContent">, entries: MediaUsage["entries"]): Promise<PostPreview[]> {
  return Promise.all(
    entries.map(async (entry) => {
      const { item } = await api.getContent(entry.collection, entry.id);
      const title = entry.title ?? (typeof item.data.title === "string" ? item.data.title : null);
      const state = publishingState(item);
      return {
        collection: entry.collection,
        id: entry.id,
        title,
        state,
        locale: item.locale ?? null,
        translationGroup: item.translationGroup ?? null,
        savesLive: state === "published" && !item.liveRevisionId,
      };
    }),
  );
}
