import { describe, expect, it } from "vitest";
import { siteFromInfo } from "./admin-shared";

const collection = (slug: string, label: string, labelSingular: string | null = null) => ({ slug, label, labelSingular });

describe("siteFromInfo", () => {
  it("names a single collection's content, with no per-collection labels", () => {
    const site = siteFromInfo({ defaultLocale: "en-us", collections: [collection("posts", "Posts", "Post")] });
    expect(site.words).toEqual({ one: "post", many: "posts", area: "posts" });
    expect(site.collectionLabel("posts")).toBeNull();
  });

  it("drops a trailing s from the label when a single collection has no singular label", () => {
    const site = siteFromInfo({ defaultLocale: null, collections: [collection("articles", "Articles")] });
    expect(site.words).toEqual({ one: "article", many: "articles", area: "articles" });
  });

  it("uses generic words and labels for several collections", () => {
    const site = siteFromInfo({ defaultLocale: null, collections: [collection("posts", "Posts", "Post"), collection("pages", "Pages")] });
    expect(site.words).toEqual({ one: "entry", many: "entries", area: "content" });
    expect(site.collectionLabel("posts")).toBe("Posts");
    expect(site.collectionLabel("pages")).toBe("Pages");
    expect(site.collectionLabel("unknown")).toBe("unknown");
  });

  it("uses generic words when there are no collections", () => {
    const site = siteFromInfo({ defaultLocale: null, collections: [] });
    expect(site.words).toEqual({ one: "entry", many: "entries", area: "content" });
    expect(site.collectionLabel("posts")).toBeNull();
  });
});
