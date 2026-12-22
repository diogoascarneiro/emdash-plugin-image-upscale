import { describe, expect, it } from "vitest";
import { liveUrl } from "./live-url";

const entry = { collection: "posts", id: "p1", slug: "my-post", locale: "en", status: "published", publishedAt: "2026-03-04T05:06:07Z" };
const i18n = { defaultLocale: "en" };

describe("liveUrl", () => {
  it("fills in the collection's pattern, and falls back to /collection/slug", () => {
    expect(liveUrl(entry, "/{slug}/", i18n)).toBe("/my-post/");
    expect(liveUrl(entry, "/{year}/{month}/{day}/{slug}.html", null)).toBe("/2026/03/04/my-post.html");
    expect(liveUrl(entry, null, null)).toBe("/posts/my-post");
  });

  it("prefixes other locales, and the default one only when the site does", () => {
    expect(liveUrl({ ...entry, locale: "pt-br" }, "/{slug}/", i18n)).toBe("/pt-br/my-post/");
    expect(liveUrl(entry, "/{slug}/", { ...i18n, prefixDefaultLocale: true })).toBe("/en/my-post/");
  });

  it("has no URL for an entry that isn't live, and can't point at another site", () => {
    expect(liveUrl({ ...entry, status: "draft" }, "/{slug}/", i18n)).toBeNull();
    expect(liveUrl({ ...entry, slug: null }, "/{slug}/", i18n)).toBeNull();
    expect(liveUrl(entry, "//evil.example/{slug}", i18n)).toBe("/evil.example/my-post");
    expect(liveUrl(entry, "\\\\evil.example/{slug}", i18n)).toBe("/evil.example/my-post");
  });

  it("escapes odd slugs and ids, so they stay one path segment", () => {
    expect(liveUrl({ ...entry, slug: "a b/c?d#é" }, "/{slug}/", null)).toBe("/a%20b%2Fc%3Fd%23%C3%A9/");
    expect(liveUrl({ ...entry, id: "x/y" }, "/{id}", null)).toBe("/x%2Fy");
  });

  it("reads a Date or a time zone offset as UTC", () => {
    const pattern = "/{year}/{month}/{day}/{hour}{minute}{second}";
    expect(liveUrl({ ...entry, publishedAt: new Date("2026-12-31T23:59:58Z") }, pattern, null)).toBe("/2026/12/31/235958");
    expect(liveUrl({ ...entry, publishedAt: "2026-01-01T00:30:00+02:00" }, pattern, null)).toBe("/2025/12/31/223000");
  });

  it("still works without a usable published date when the pattern needs none", () => {
    for (const publishedAt of [null, "not a date"]) {
      expect(liveUrl({ ...entry, publishedAt }, "/{slug}/", null)).toBe("/my-post/");
    }
  });

  it("has no URL when the pattern has a token it can't fill", () => {
    expect(liveUrl({ ...entry, publishedAt: "not a date" }, "/{year}/{slug}", null)).toBeNull();
    expect(liveUrl(entry, "/{nope}/{slug}", null)).toBeNull();
  });

  it("has no URL for an empty slug or a null status", () => {
    expect(liveUrl({ ...entry, slug: "" }, "/{slug}/", i18n)).toBeNull();
    expect(liveUrl({ ...entry, status: null }, "/{slug}/", i18n)).toBeNull();
  });
});
