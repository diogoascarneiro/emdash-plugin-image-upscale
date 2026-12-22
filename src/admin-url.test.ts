import { describe, expect, it } from "vitest";
import { leaveImageEntry, libraryDescription, readUrlState, showImageEntry, urlSearch } from "./admin";
import { DEFAULT_SETTINGS } from "./plan";

describe("library URL state", () => {
  it("leaves defaults out, so the plain page has a clean URL", () => {
    expect(urlSearch("library", readUrlState("library", "").query, null)).toBe("");
  });

  it("round-trips the query and the open image", () => {
    const search = "?filter=all&q=og+image&type=case_studies&sort=smallest&page=3&image=01M4E5ZF7SY21Q7V7G1NN8AK00";
    const { query, imageId } = readUrlState("library", search);
    expect(query).toEqual({ page: 3, search: "og image", collection: "case_studies", filter: "all", sort: "smallest" });
    expect(imageId).toBe("01M4E5ZF7SY21Q7V7G1NN8AK00");
    expect(urlSearch("library", query, imageId)).toBe(search);
  });

  it("drops values a page doesn't offer", () => {
    const { query } = readUrlState("cleanup", "?filter=all&sort=random&page=-2");
    expect(query).toMatchObject({ filter: "used-with-copy", sort: "newest", page: 1 });
    expect(readUrlState("library", "?filter=unused").query.filter).toBe("candidates");
  });
});

describe("content type in the URL", () => {
  it("is left out of the unused views, where it can't apply", () => {
    const query = readUrlState("cleanup", "?type=pages").query;
    expect(urlSearch("cleanup", query, null)).toBe("?type=pages");
    expect(urlSearch("cleanup", { ...query, filter: "unused" }, null)).toBe("?filter=unused");
    expect(urlSearch("cleanup", { ...query, filter: "unused-with-copy" }, null)).toBe("?filter=unused-with-copy");
  });
});

/** An in-memory browser history: a list of entries and a position in it. */
function fakeHistory(start: string) {
  const entries = [{ url: start, state: { routerKey: "r1" } as Record<string, unknown> | null }];
  let index = 0;
  const win = {
    location: {
      get search() {
        const url = entries[index]!.url;
        return url.includes("?") ? url.slice(url.indexOf("?")) : "";
      },
    },
    history: {
      get state() {
        return entries[index]!.state;
      },
      pushState(state: Record<string, unknown>, _unused: string, url: string) {
        entries.splice(index + 1);
        entries.push({ url, state });
        index++;
      },
      replaceState(state: Record<string, unknown>, _unused: string, url: string) {
        entries[index] = { url, state };
      },
      back() {
        index = Math.max(0, index - 1);
      },
    },
  };
  return {
    win: win as unknown as Parameters<typeof showImageEntry>[0],
    urls: () => entries.map((entry) => entry.url),
    current: () => entries[index]!.url,
  };
}

describe("image history entries", () => {
  it("adds one entry when a click opens the image twice (button, then row), so one Back returns to the list", () => {
    const history = fakeHistory("/library");
    showImageEntry(history.win, "/library?image=A", "A");
    showImageEntry(history.win, "/library?image=A", "A");
    expect(history.urls()).toEqual(["/library", "/library?image=A"]);
    expect(leaveImageEntry(history.win)).toBe(true);
    expect(history.current()).toBe("/library");
  });

  it("pushes a new entry for a different image when not replacing, so Back goes one image at a time", () => {
    const history = fakeHistory("/library");
    showImageEntry(history.win, "/library?image=A", "A");
    showImageEntry(history.win, "/library?image=B", "B");
    expect(history.urls()).toEqual(["/library", "/library?image=A", "/library?image=B"]);
    expect(leaveImageEntry(history.win)).toBe(true);
    expect(history.current()).toBe("/library?image=A");
  });

  it("keeps the router's state on pushed entries", () => {
    const history = fakeHistory("/library");
    showImageEntry(history.win, "/library?image=A", "A");
    expect(history.win.history.state).toMatchObject({ routerKey: "r1" });
  });

  it("swaps in the next image without a new entry, so Back still returns to the list", () => {
    const history = fakeHistory("/library");
    showImageEntry(history.win, "/library?image=A", "A");
    showImageEntry(history.win, "/library?image=B", "B", true);
    expect(history.urls()).toEqual(["/library", "/library?image=B"]);
    leaveImageEntry(history.win);
    expect(history.current()).toBe("/library");
  });

  it("doesn't go Back from an image opened by a direct link, which would leave the page", () => {
    const history = fakeHistory("/library?image=A");
    showImageEntry(history.win, "/library?image=B", "B", true);
    expect(leaveImageEntry(history.win)).toBe(false);
    expect(history.urls()).toEqual(["/library?image=B"]);
  });
});

describe("libraryDescription", () => {
  it("names the formats the chosen upscaler reads, for both filters", () => {
    const topaz = { ...DEFAULT_SETTINGS, upscaler: "topaz-standard-2", targetMegapixels: 3 } as const;
    expect(libraryDescription("candidates", topaz)).toMatch(/below your 3 MP target .* formats other than PNG and JPEG\.$/);
    expect(libraryDescription("all", topaz)).toMatch(/isn't a PNG or JPEG\.$/);
    expect(libraryDescription("all", DEFAULT_SETTINGS)).toMatch(/isn't a PNG, JPEG or WebP\.$/);
  });
});
