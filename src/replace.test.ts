import { describe, expect, it, vi } from "vitest";
import {
  deletesOriginal,
  goesLive,
  postKey,
  previewPosts,
  previewReplace,
  publishingState,
  replaceInPosts,
  replaceMediaReferences,
  rewriteContent,
  type ContentItem,
  type PostPreview,
  type ReplaceApi,
  type ReplaceOptions,
  type ReplacementMedia,
} from "./replace";
import type { MediaUsage } from "./upscale";

const from: ReplacementMedia = {
  id: "01ORIGINAL",
  storageKey: "01ORIGINAL.jpg",
  filename: "hero.jpg",
  mimeType: "image/jpeg",
  width: 800,
  height: 400,
  blurhash: "old-hash",
  dominantColor: "#111111",
};
const to: ReplacementMedia = {
  id: "01UPSCALED",
  storageKey: "01UPSCALED.png",
  filename: "hero-upscaled.png",
  mimeType: "image/png",
  width: 1600,
  height: 800,
  blurhash: "new-hash",
  dominantColor: "#222222",
};

const featuredImage = {
  id: from.id,
  provider: "local",
  width: 800,
  height: 400,
  alt: "A hero",
  filename: from.filename,
  mimeType: from.mimeType,
  meta: { storageKey: from.storageKey, caption: "Nice", blurhash: "old-hash", dominantColor: "#111111" },
};
const portableImage = {
  _type: "image",
  asset: { url: `/_emdash/api/media/file/${from.storageKey}`, _ref: from.id, provider: "local" },
  width: 800,
  height: 400,
  alt: "Inline",
};

function item(overrides: Partial<ContentItem> = {}): ContentItem {
  return { id: "p1", status: "draft", data: { title: "Post", featured_image: featuredImage }, ...overrides };
}

describe("postKey", () => {
  it("includes the collection so ids can repeat across collections", () => {
    expect(postKey({ collection: "posts", id: "1" })).not.toBe(postKey({ collection: "pages", id: "1" }));
  });
});

describe("publishingState", () => {
  it("tells the editor's four states apart", () => {
    expect(publishingState(item())).toBe("draft");
    expect(publishingState(item({ status: "published", liveRevisionId: "r1", draftRevisionId: "r1" }))).toBe("published");
    expect(publishingState(item({ status: "published" }))).toBe("published");
    expect(publishingState(item({ status: "published", liveRevisionId: "r1", draftRevisionId: "r2" }))).toBe("published-with-changes");
    expect(publishingState(item({ status: "published", liveRevisionId: "r1", scheduledAt: "2030-01-01T00:00:00Z" }))).toBe("scheduled");
  });

  it("treats a draft scheduled for later as scheduled, even when never published", () => {
    expect(publishingState(item({ scheduledAt: "2030-01-01T00:00:00Z" }))).toBe("scheduled");
  });
});

describe("replaceMediaReferences", () => {
  it("swaps an image field's id, key, size, type, filename and placeholders but keeps alt and caption", () => {
    expect(replaceMediaReferences(featuredImage, from, to)).toEqual({
      id: to.id,
      provider: "local",
      width: 1600,
      height: 800,
      alt: "A hero",
      filename: to.filename,
      mimeType: to.mimeType,
      meta: { storageKey: to.storageKey, caption: "Nice", blurhash: "new-hash", dominantColor: "#222222" },
    });
  });

  it("swaps a Portable Text image's ref, url and size", () => {
    expect(replaceMediaReferences(portableImage, from, to)).toEqual({
      _type: "image",
      asset: { url: `/_emdash/api/media/file/${to.storageKey}`, _ref: to.id, provider: "local" },
      width: 1600,
      height: 800,
      alt: "Inline",
    });
  });

  it("rewrites storage keys inside HTML strings and nested arrays", () => {
    const html = `<img src="/_emdash/api/media/file/${from.storageKey}">`;
    expect(replaceMediaReferences({ body: [html] }, from, to)).toEqual({
      body: [`<img src="/_emdash/api/media/file/${to.storageKey}">`],
    });
  });

  it("leaves other images and their sizes alone", () => {
    const other = { id: "01OTHER", width: 300, height: 300, meta: { storageKey: "01OTHER.jpg", blurhash: "x" } };
    expect(replaceMediaReferences(other, from, to)).toEqual(other);
  });

  it("keeps the size when the copy has none", () => {
    const result = replaceMediaReferences(featuredImage, from, {
      ...to,
      width: null,
      height: undefined,
      blurhash: null,
    }) as typeof featuredImage;
    expect(result.width).toBe(800);
    expect(result.height).toBe(400);
    expect(result.meta.blurhash).toBeNull();
  });

  it("passes primitives and null through", () => {
    expect(replaceMediaReferences(null, from, to)).toBeNull();
    expect(replaceMediaReferences(5, from, to)).toBe(5);
  });
});

describe("rewriteContent", () => {
  it("returns only the fields that changed", () => {
    const content = item({ data: { title: "Post", views: 3, featured_image: featuredImage, body: [portableImage, { _type: "block" }] } });
    const { data, seoImage } = rewriteContent(content, from, to);
    expect(Object.keys(data).sort()).toEqual(["body", "featured_image"]);
    expect(seoImage).toBeNull();
  });

  it("returns nothing for a post that doesn't use the image", () => {
    expect(rewriteContent(item({ data: { title: "Post" } }), from, to)).toEqual({ data: {}, seoImage: null });
  });

  it("rewrites the SEO image only when it contains the storage key", () => {
    const withKey = item({ data: {}, seo: { image: `https://x.test/media/${from.storageKey}` } });
    expect(rewriteContent(withKey, from, to).seoImage).toBe(`https://x.test/media/${to.storageKey}`);
    expect(rewriteContent(item({ data: {}, seo: { image: "https://x.test/other.png" } }), from, to).seoImage).toBeNull();
    expect(rewriteContent(item({ data: {}, seo: { image: null } }), from, to).seoImage).toBeNull();
  });
});

type Fake = ReturnType<typeof fakeApi>;

/** Posts are keyed by id; every post uses the featured image unless its data says otherwise. */
function fakeApi(posts: Record<string, { item: ContentItem; _rev?: string; saveError?: Error; savedItem?: Partial<ContentItem> }>) {
  const usage: MediaUsage = {
    entries: Object.keys(posts).map((id) => ({ collection: "posts", id, title: null })),
    otherReferences: [],
  };
  const api = {
    getMedia: vi.fn(async (id: string) => (id === from.id ? from : to)),
    findUsage: vi.fn(async () => usage),
    getContent: vi.fn(async (_collection: string, id: string) => ({ item: posts[id]!.item, _rev: posts[id]!._rev })),
    saveContent: vi.fn(async (_collection: string, id: string, _body: unknown) => {
      const post = posts[id]!;
      if (post.saveError) throw post.saveError;
      return { item: { ...post.item, ...post.savedItem }, _rev: `${id}-saved` };
    }),
    publishContent: vi.fn(async () => ({})),
    deleteMedia: vi.fn(async () => ({ deleted: true, usage: { entries: [], otherReferences: [] } as MediaUsage })),
  };
  return Object.assign(api, { asApi: () => api as unknown as ReplaceApi });
}

const pair = { originalId: from.id, copyId: to.id };
const publishedItem = (overrides: Partial<ContentItem> = {}) =>
  item({ status: "published", liveRevisionId: "r1", draftRevisionId: "r1", ...overrides });
const run = (api: Fake, options: Partial<ReplaceOptions> = {}) =>
  replaceInPosts(api.asApi(), pair, { publish: false, keepOriginal: true, ...options });

describe("replaceInPosts", () => {
  it("only changes the posts the editor picked", async () => {
    const api = fakeApi({ p1: { item: item() }, p2: { item: item() } });
    const { posts } = await run(api, { posts: [{ collection: "posts", id: "p2" }] });
    expect(posts.map((post) => post.id)).toEqual(["p2"]);
    expect(api.saveContent).toHaveBeenCalledOnce();
    expect(api.saveContent).toHaveBeenCalledWith("posts", "p2", expect.anything());
  });

  it("leaves a picked post alone when the fresh scan no longer finds it", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const { posts } = await run(api, { posts: [{ collection: "posts", id: "gone" }] });
    expect(posts).toEqual([]);
    expect(api.getContent).not.toHaveBeenCalled();
    expect(api.saveContent).not.toHaveBeenCalled();
  });

  it("tells posts with the same id in different collections apart", async () => {
    const api = fakeApi({ p1: { item: item() } });
    api.findUsage.mockResolvedValue({
      entries: [
        { collection: "posts", id: "p1", title: null },
        { collection: "pages", id: "p1", title: null },
      ],
      otherReferences: [],
    });
    const { posts } = await run(api, { posts: [{ collection: "pages", id: "p1" }] });
    expect(posts.map(({ collection }) => collection)).toEqual(["pages"]);
    expect(api.saveContent).toHaveBeenCalledOnce();
    expect(api.saveContent).toHaveBeenCalledWith("pages", "p1", expect.anything());
  });

  it("changes no post for an empty pick, and leaves the usage check to deleteMedia", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const stillUsed: MediaUsage = { entries: [{ collection: "posts", id: "p1", title: null }], otherReferences: [] };
    api.deleteMedia.mockResolvedValueOnce({ deleted: false, usage: stillUsed });
    const summary = await run(api, { posts: [], keepOriginal: false });
    expect(summary.posts).toEqual([]);
    expect(api.saveContent).not.toHaveBeenCalled();
    // The delete is still attempted; the real deleteMedia refuses while anything uses the original.
    expect(api.deleteMedia).toHaveBeenCalledWith(from.id);
    expect(summary).toMatchObject({ originalDeleted: false, remaining: stillUsed });
  });

  it("changes every found post when no pick is given", async () => {
    const api = fakeApi({ p1: { item: item() }, p2: { item: item() } });
    const { posts } = await run(api, { posts: undefined });
    expect(posts.map(({ id }) => id)).toEqual(["p1", "p2"]);
  });

  it("saves then publishes a published post with the saved revision", async () => {
    const api = fakeApi({ p1: { item: publishedItem(), _rev: "rev-1" } });
    const { posts } = await run(api, { publish: true });
    expect(posts[0]).toMatchObject({ id: "p1", outcome: "published" });
    expect(api.saveContent).toHaveBeenCalledWith("posts", "p1", expect.objectContaining({ _rev: "rev-1" }));
    expect(api.publishContent).toHaveBeenCalledWith("posts", "p1", "p1-saved");
    expect(api.saveContent.mock.invocationCallOrder[0]!).toBeLessThan(api.publishContent.mock.invocationCallOrder[0]!);
  });

  it("keeps the saved draft and reports needs-publishing when publishing fails", async () => {
    const api = fakeApi({ p1: { item: publishedItem() } });
    api.publishContent.mockRejectedValueOnce(new Error("conflict"));
    const { posts } = await run(api, { publish: true });
    expect(posts[0]!.outcome).toBe("needs-publishing");
    expect(posts[0]!.message).toBe("Saved to its draft, but publishing failed: conflict");
  });

  it("saves a published post as a draft when not publishing", async () => {
    const api = fakeApi({ p1: { item: publishedItem(), savedItem: { draftRevisionId: "r2" } } });
    const { posts } = await run(api, { publish: false });
    expect(posts[0]!.outcome).toBe("draft-saved");
    expect(api.publishContent).not.toHaveBeenCalled();
  });

  it("reports a collection without revisions as published once saved", async () => {
    const api = fakeApi({ p1: { item: publishedItem() } });
    const { posts } = await run(api, { publish: false });
    expect(posts[0]!.outcome).toBe("published");
    expect(api.publishContent).not.toHaveBeenCalled();
  });

  it("saves but never publishes a post with other unpublished changes", async () => {
    const changed = item({ status: "published", liveRevisionId: "r1", draftRevisionId: "r2" });
    const api = fakeApi({ p1: { item: changed } });
    const { posts } = await run(api, { publish: true });
    expect(posts[0]!.outcome).toBe("needs-publishing");
    expect(api.saveContent).toHaveBeenCalledOnce();
    expect(api.publishContent).not.toHaveBeenCalled();
  });

  it("marks a scheduled post as needing publishing", async () => {
    const scheduled = publishedItem({ scheduledAt: "2030-01-01T00:00:00Z" });
    const api = fakeApi({ p1: { item: scheduled } });
    const { posts } = await run(api, { publish: true });
    expect(posts[0]!.outcome).toBe("needs-publishing");
    expect(api.publishContent).not.toHaveBeenCalled();
  });

  it("updates a draft without publishing, even when publish is on", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const { posts } = await run(api, { publish: true });
    expect(posts[0]!.outcome).toBe("updated");
    expect(api.publishContent).not.toHaveBeenCalled();
  });

  describe("SEO image", () => {
    const withSeo = (overrides: Partial<ContentItem>) => ({
      item: { ...publishedItem(), ...overrides, seo: { image: `/m/${from.storageKey}` } },
    });
    const savedBody = (api: Fake) => api.saveContent.mock.calls[0]![2] as { seo?: { image: string } };

    it("is sent for drafts", async () => {
      const api = fakeApi({ p1: withSeo({ status: "draft", liveRevisionId: null, draftRevisionId: null }) });
      await run(api);
      expect(savedBody(api).seo).toEqual({ image: `/m/${to.storageKey}` });
    });

    it("is sent when publishing", async () => {
      const api = fakeApi({ p1: withSeo({}) });
      await run(api, { publish: true });
      expect(savedBody(api).seo).toEqual({ image: `/m/${to.storageKey}` });
    });

    it("is held back when a published post is only saved as a draft", async () => {
      const api = fakeApi({ p1: withSeo({}) });
      await run(api, { publish: false });
      expect(savedBody(api)).not.toHaveProperty("seo");
    });

    it("alone doesn't trigger a save for a live post that isn't being published", async () => {
      const api = fakeApi({ p1: { item: { ...publishedItem({ data: { title: "Post" } }), seo: { image: `/m/${from.storageKey}` } } } });
      const { posts } = await run(api, { publish: false });
      expect(posts[0]!.outcome).toBe("unchanged");
      expect(posts[0]!.message).toMatch(/^Only its SEO image uses the old image/);
      expect(api.saveContent).not.toHaveBeenCalled();
    });

    it("alone doesn't trigger a save for a post with other unpublished changes", async () => {
      const changed = { ...publishedItem({ data: { title: "Post" }, draftRevisionId: "r2" }), seo: { image: `/m/${from.storageKey}` } };
      const api = fakeApi({ p1: { item: changed } });
      const { posts } = await run(api, { publish: true });
      expect(posts[0]).toMatchObject({ outcome: "unchanged", message: expect.stringMatching(/^Only its SEO image uses the old image/) });
      expect(api.saveContent).not.toHaveBeenCalled();
    });

    it("says it was held back when a published post's data is saved as a draft", async () => {
      const api = fakeApi({ p1: withSeo({}) });
      api.saveContent.mockResolvedValueOnce({ item: publishedItem({ draftRevisionId: "r2" }), _rev: "saved" });
      const { posts } = await run(api, { publish: false });
      expect(posts[0]!.outcome).toBe("draft-saved");
      expect(posts[0]!.message).toMatch(/SEO image/);
      expect(savedBody(api)).not.toHaveProperty("seo");
    });

    it("has no message for a draft-saved post without an SEO match", async () => {
      const api = fakeApi({ p1: { item: publishedItem() } });
      api.saveContent.mockResolvedValueOnce({ item: publishedItem({ draftRevisionId: "r2" }), _rev: "saved" });
      expect((await run(api)).posts[0]).toMatchObject({ outcome: "draft-saved", message: null });
    });

    it("follows up on a collection without revisions with a second save of just the SEO image", async () => {
      const api = fakeApi({ p1: withSeo({}) });
      const { posts } = await run(api, { publish: false });
      expect(posts[0]!.outcome).toBe("published");
      expect(api.saveContent).toHaveBeenCalledTimes(2);
      expect(api.saveContent).toHaveBeenLastCalledWith("posts", "p1", {
        data: {},
        seo: { image: `/m/${to.storageKey}` },
        _rev: "p1-saved",
      });
    });

    it("doesn't save twice for a collection without revisions when the SEO image doesn't match", async () => {
      const api = fakeApi({ p1: { item: publishedItem() } });
      await run(api, { publish: false });
      expect(api.saveContent).toHaveBeenCalledOnce();
    });
  });

  it("skips a post whose data no longer references the image", async () => {
    const api = fakeApi({ p1: { item: item({ data: { title: "Post" } }) } });
    const { posts } = await run(api, { publish: true });
    expect(posts[0]!.outcome).toBe("unchanged");
    expect(api.saveContent).not.toHaveBeenCalled();
  });

  it("marks only the failing post as failed and carries on", async () => {
    const api = fakeApi({
      p1: { item: item(), saveError: new Error("locked") },
      p2: { item: item({ id: "p2" }) },
    });
    const { posts } = await run(api);
    expect(posts.map(({ id, outcome }) => [id, outcome])).toEqual([
      ["p1", "failed"],
      ["p2", "updated"],
    ]);
    expect(posts[0]!.message).toBe("locked");
  });

  it("stringifies non-Error failures", async () => {
    const api = fakeApi({ p1: { item: item() } });
    api.saveContent.mockRejectedValueOnce("boom");
    const { posts } = await run(api);
    expect(posts[0]).toMatchObject({ outcome: "failed", message: "boom" });
  });

  it("refuses an empty id or storage key without saving anything", async () => {
    for (const [side, bad] of [
      ["original", { ...from, storageKey: "" }],
      ["original", { ...from, id: "" }],
      ["copy", { ...to, storageKey: "" }],
      ["copy", { ...to, id: "" }],
    ] as const) {
      const api = fakeApi({ p1: { item: item() } });
      api.getMedia.mockImplementation(async (id: string) =>
        id === from.id ? (side === "original" ? bad : from) : side === "copy" ? bad : to,
      );
      await expect(run(api)).rejects.toThrow("no id or storage key");
      expect(api.saveContent).not.toHaveBeenCalled();
      expect(api.deleteMedia).not.toHaveBeenCalled();
    }
  });

  it("deletes the original unless asked to keep it", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const summary = await run(api, { keepOriginal: false });
    expect(api.deleteMedia).toHaveBeenCalledWith(from.id);
    expect(summary).toMatchObject({ originalDeleted: true, remaining: { entries: [], otherReferences: [] } });
  });

  it("reports an original that deleteMedia refused to delete", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const stillUsed: MediaUsage = { entries: [], otherReferences: ["Widget"] };
    api.deleteMedia.mockResolvedValueOnce({ deleted: false, usage: stillUsed });
    expect(await run(api, { keepOriginal: false })).toMatchObject({ originalDeleted: false, remaining: stillUsed });
  });

  it("keeps the original and re-checks what still uses it", async () => {
    const api = fakeApi({ p1: { item: item() } });
    const summary = await run(api, { keepOriginal: true });
    expect(api.deleteMedia).not.toHaveBeenCalled();
    expect(api.findUsage).toHaveBeenCalledTimes(2);
    expect(summary.originalDeleted).toBe(false);
  });
});

describe("previewReplace", () => {
  it("lists posts with their state and hides the SEO image from other references", async () => {
    const api = fakeApi({
      a: { item: item({ id: "a", data: { title: "From data" } }) },
      b: { item: publishedItem({ id: "b", locale: "ja-JP", translationGroup: "G1" }) },
    });
    api.findUsage.mockResolvedValue({
      entries: [
        { collection: "posts", id: "a", title: null },
        { collection: "posts", id: "b", title: "Entry title" },
      ],
      otherReferences: ["SEO image", "Widget"],
    });
    expect(await previewReplace(api.asApi(), from.id)).toEqual({
      posts: [
        { collection: "posts", id: "a", title: "From data", state: "draft", locale: null, translationGroup: null, savesLive: false },
        {
          collection: "posts",
          id: "b",
          title: "Entry title",
          state: "published",
          locale: "ja-JP",
          translationGroup: "G1",
          savesLive: false,
        },
      ],
      otherReferences: ["Widget"],
    });
  });

  it("flags published posts in collections without revisions", async () => {
    const api = fakeApi({ a: { item: item({ id: "a", status: "published", liveRevisionId: null, draftRevisionId: null }) } });
    const { posts } = await previewReplace(api.asApi(), from.id);
    expect(posts[0]).toMatchObject({ state: "published", savesLive: true });
  });

  it("uses a null title when neither the entry nor its data has one", async () => {
    const api = fakeApi({ a: { item: item({ id: "a", data: {} }) } });
    const { posts } = await previewReplace(api.asApi(), from.id);
    expect(posts[0]!.title).toBeNull();
  });
});

describe("previewPosts", () => {
  const entries = [
    { collection: "posts", id: "a", title: null },
    { collection: "posts", id: "b", title: "Entry title" },
  ];

  it("reads the given entries without scanning for usage, and matches previewReplace", async () => {
    const api = fakeApi({
      a: { item: item({ id: "a", data: { title: "From data" } }) },
      b: { item: publishedItem({ id: "b", locale: "ja-JP", translationGroup: "G1" }) },
    });
    const posts = await previewPosts(api.asApi(), entries);
    expect(api.findUsage).not.toHaveBeenCalled();
    expect(api.getContent).toHaveBeenCalledTimes(2);
    expect(posts).toMatchObject([
      { id: "a", title: "From data", state: "draft", locale: null },
      { id: "b", title: "Entry title", state: "published", locale: "ja-JP" },
    ]);
    api.findUsage.mockResolvedValue({ entries, otherReferences: [] });
    expect((await previewReplace(api.asApi(), from.id)).posts).toEqual(posts);
  });

  it("returns nothing for no entries", async () => {
    const api = fakeApi({});
    expect(await previewPosts(api.asApi(), [])).toEqual([]);
    expect(api.getContent).not.toHaveBeenCalled();
  });

  it("fails as a whole when one entry can't be read, leaving the caller to fall back", async () => {
    const api = fakeApi({ a: { item: item({ id: "a" }) } });
    api.getContent.mockRejectedValueOnce(new Error("Not found"));
    await expect(previewPosts(api.asApi(), entries)).rejects.toThrow("Not found");
  });
});

describe("goesLive", () => {
  const preview = (overrides: Partial<PostPreview>): PostPreview => ({
    collection: "posts",
    id: "p",
    title: null,
    state: "published",
    locale: null,
    translationGroup: null,
    savesLive: false,
    ...overrides,
  });

  it("publishes published posts only when publishing", () => {
    expect(goesLive(preview({}), true)).toBe(true);
    expect(goesLive(preview({}), false)).toBe(false);
  });

  it("counts posts without drafts as live even when saving as draft", () => {
    expect(goesLive(preview({ savesLive: true }), false)).toBe(true);
  });

  it("never counts drafts, scheduled posts or posts with other edits", () => {
    for (const state of ["draft", "scheduled", "published-with-changes"] as const) expect(goesLive(preview({ state }), true)).toBe(false);
  });
});

describe("deletesOriginal", () => {
  it("deletes only when every post is picked and keeping is off", () => {
    expect(deletesOriginal({ keepOriginal: false, posts: 3, picked: 3 })).toBe(true);
    expect(deletesOriginal({ keepOriginal: true, posts: 3, picked: 3 })).toBe(false);
    expect(deletesOriginal({ keepOriginal: false, posts: 3, picked: 2 })).toBe(false);
  });

  it("never deletes when nothing is replaced", () => {
    expect(deletesOriginal({ keepOriginal: false, posts: 0, picked: 0 })).toBe(false);
  });
});
