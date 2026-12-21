import { describe, expect, it, vi } from "vitest";
import { findUsage, mergeIndexedUsage, type UsageIndexResponse } from "./usage-index";

const indexed = (overrides: Partial<UsageIndexResponse> = {}): UsageIndexResponse => ({
  items: [{ collection: "posts", contentId: "P1", title: "Hello" }],
  siteSettings: [],
  coverage: { status: "complete" },
  ...overrides,
});

describe("mergeIndexedUsage", () => {
  it("combines indexed content with the plugin's scan of other tables", () => {
    expect(mergeIndexedUsage(indexed(), { entries: [], otherReferences: ["SEO image"] })).toEqual({
      entries: [{ collection: "posts", id: "P1", title: "Hello" }],
      otherReferences: ["SEO image"],
      hasMoreEntries: false,
    });
  });

  it("adds site settings from the index once", () => {
    const usage = { entries: [], otherReferences: [] };
    expect(mergeIndexedUsage(indexed({ siteSettings: [{ setting: "logo" }] }), usage)?.otherReferences).toEqual(["Site settings"]);
    const scanned = { entries: [], otherReferences: ["Site settings"] };
    expect(mergeIndexedUsage(indexed({ siteSettings: [{ setting: "logo" }] }), scanned)?.otherReferences).toEqual(["Site settings"]);
  });

  it("flags more entries beyond the first page", () => {
    expect(mergeIndexedUsage(indexed({ nextCursor: "abc" }), { entries: [], otherReferences: [] })?.hasMoreEntries).toBe(true);
  });

  it("refuses an index that isn't fully built, so callers fall back to the full scan", () => {
    for (const status of ["never", "running", "partial", "failed", "stale", "unknown"] as const) {
      expect(mergeIndexedUsage(indexed({ coverage: { status } }), { entries: [], otherReferences: [] })).toBeNull();
    }
  });

  it("handles an empty index and keeps null titles for the page to fall back to the id", () => {
    const empty = mergeIndexedUsage(indexed({ items: [] }), { entries: [], otherReferences: [] });
    expect(empty).toEqual({ entries: [], otherReferences: [], hasMoreEntries: false });
    const untitled = mergeIndexedUsage(indexed({ items: [{ collection: "pages", contentId: "X", title: null }] }), {
      entries: [],
      otherReferences: [],
    });
    expect(untitled?.entries).toEqual([{ collection: "pages", id: "X", title: null }]);
  });

  it("adds entries that only link to the file, once, and doesn't mutate its input", () => {
    const others = {
      entries: [
        { collection: "posts", id: "P1", title: "Indexed too" },
        { collection: "posts", id: "LINKS", title: "Links to the file" },
      ],
      otherReferences: ["Bylines"],
    };
    const merged = mergeIndexedUsage(indexed({ siteSettings: [{ setting: "logo" }] }), others);
    expect(merged?.entries.map((entry) => entry.id)).toEqual(["P1", "LINKS"]);
    expect(merged?.otherReferences).toEqual(["Bylines", "Site settings"]);
    expect(others.otherReferences).toEqual(["Bylines"]);
  });
});

describe("findUsage", () => {
  const scanned = { entries: [{ collection: "posts", id: "P2", title: "Scanned" }], otherReferences: [] };

  it("uses the index and only scans the other tables when coverage is complete", async () => {
    const scan = vi.fn(async (includeContent: boolean) => (includeContent ? scanned : { entries: [], otherReferences: [] }));
    const usage = await findUsage({ readIndex: async () => indexed(), scan });
    expect(usage.entries.map((entry) => entry.id)).toEqual(["P1"]);
    expect(scan.mock.calls).toEqual([[false]]);
  });

  it("falls back to the full scan when the index isn't complete", async () => {
    const scan = vi.fn(async (includeContent: boolean) => (includeContent ? scanned : { entries: [], otherReferences: [] }));
    const usage = await findUsage({ readIndex: async () => indexed({ coverage: { status: "stale" } }), scan });
    expect(usage).toEqual(scanned);
    expect(scan.mock.calls).toEqual([[false], [true]]);
  });

  it("falls back to the full scan when the index request fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const scan = vi.fn(async (includeContent: boolean) => (includeContent ? scanned : { entries: [], otherReferences: [] }));
    const usage = await findUsage({ readIndex: () => Promise.reject(new Error("403")), scan });
    expect(usage).toEqual(scanned);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
