import { describe, expect, it } from "vitest";
import type { BatchItemResult } from "./batch";
import {
  browserRunUrl,
  countResults,
  pickedImagesLabel,
  pluginPageUrl,
  readBrowserRun,
  saveBrowserRun,
  takeBrowserRun,
  type BrowserRunPlan,
} from "./batch-run";

function fakeStorage(): Storage {
  const data = new Map<string, string>();
  return {
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
    clear: () => data.clear(),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const plan = (createdAt: number): BrowserRunPlan => ({
  selection: { images: [{ id: "m1", filename: "a.png" }] },
  deleteOriginals: false,
  allowTransparent: false,
  label: "1 selected image",
  createdAt,
});

describe("browser run plans", () => {
  it("drops a saved upscaler choice the admin doesn't know, falling back to the current settings", () => {
    const storage = fakeStorage();
    const upscale = { upscaler: "removed-model", outputFormat: "png", enhanceDetails: false, aiGateway: "gw" };
    storage.setItem("image-upscale:batch-run:old", JSON.stringify({ ...plan(1000), targetMegapixels: 3, upscale }));
    expect(readBrowserRun("old", storage)).toMatchObject({ targetMegapixels: 3, upscale: undefined });
  });

  it("reads a plan saved before the transparency option as skipping transparent images", () => {
    const storage = fakeStorage();
    const { allowTransparent: _omitted, ...older } = plan(1000);
    storage.setItem("image-upscale:batch-run:old", JSON.stringify(older));
    expect(readBrowserRun("old", storage)).toMatchObject({ allowTransparent: false });
  });

  it("keeps the upscaler and target the run was confirmed with", () => {
    const storage = fakeStorage();
    const upscale = { upscaler: "recraft-crisp", outputFormat: "png", enhanceDetails: false, aiGateway: "gw" } as const;
    const id = saveBrowserRun({ ...plan(1000), targetMegapixels: 3, upscale }, storage);
    expect(readBrowserRun(id, storage)).toMatchObject({ targetMegapixels: 3, upscale });
  });

  it("round-trips a saved plan and returns null for unknown or corrupt ids", () => {
    const storage = fakeStorage();
    const id = saveBrowserRun(plan(1000), storage);
    expect(readBrowserRun(id, storage)).toEqual(plan(1000));
    expect(readBrowserRun("missing", storage)).toBeNull();
    storage.setItem("image-upscale:batch-run:bad", "{not json");
    expect(readBrowserRun("bad", storage)).toBeNull();
  });

  it("returns null for a stored plan with the wrong shape", () => {
    const storage = fakeStorage();
    storage.setItem("image-upscale:batch-run:old", JSON.stringify({ selection: { images: "m1" }, createdAt: 1000 }));
    expect(readBrowserRun("old", storage)).toBeNull();
  });

  describe("stored plan validation", () => {
    const stored = (value: unknown) => {
      const storage = fakeStorage();
      storage.setItem("image-upscale:batch-run:x", JSON.stringify(value));
      return readBrowserRun("x", storage);
    };
    const valid = {
      selection: { matching: { search: "og", filter: "unused", sort: "oldest" } },
      deleteOriginals: true,
      allowTransparent: true,
      label: "All 3 unused images",
      createdAt: 5,
    };

    it("round-trips a matching plan and an images plan", () => {
      expect(stored(valid)).toEqual(valid);
      const images = { ...valid, selection: { images: [{ id: "m1", filename: "a.png" }] } };
      expect(stored(images)).toEqual(images);
      expect(stored({ ...images, selection: { images: [] } })).not.toBeNull();
    });

    it("rejects a selection with neither images nor matching", () => {
      for (const selection of [{}, null, "m1", { images: "m1" }, { matching: null }, { matching: "unused" }]) {
        expect(stored({ ...valid, selection })).toBeNull();
      }
    });

    it("rejects an unknown filter, an unknown sort or a missing search", () => {
      const matching = valid.selection.matching;
      for (const bad of [
        { ...matching, filter: "belowTarget" },
        { ...matching, sort: "random" },
        { ...matching, sort: undefined },
        { filter: "all", sort: "newest" },
      ]) {
        expect(stored({ ...valid, selection: { matching: bad } })).toBeNull();
      }
    });

    it("rejects images whose id or filename isn't a string", () => {
      for (const image of [{ id: 1, filename: "a.png" }, { id: "m1", filename: null }, { id: "m1" }, null, "m1"]) {
        expect(stored({ ...valid, selection: { images: [{ id: "m0", filename: "z.png" }, image] } })).toBeNull();
      }
    });

    it("rejects a plan missing createdAt, label or deleteOriginals", () => {
      for (const key of ["createdAt", "label", "deleteOriginals"]) {
        const { [key]: _removed, ...rest } = valid as Record<string, unknown>;
        expect(stored(rest)).toBeNull();
      }
      expect(stored({ ...valid, createdAt: "5" })).toBeNull();
      expect(stored({ ...valid, deleteOriginals: "true" })).toBeNull();
    });

    it("rejects stored values that aren't objects", () => {
      for (const value of [null, 5, "plan", [valid]]) expect(stored(value)).toBeNull();
    });
  });

  it("drops plans older than a day, keeps recent ones and other keys", () => {
    const storage = fakeStorage();
    const now = 10 * DAY_MS;
    const staleId = saveBrowserRun(plan(now - DAY_MS - 1), storage);
    const recentId = saveBrowserRun(plan(now - DAY_MS + 1000), storage);
    storage.setItem("unrelated", "keep");
    storage.setItem("image-upscale:batch-run:corrupt", "oops");

    saveBrowserRun(plan(now), storage);

    expect(readBrowserRun(staleId, storage)).toBeNull();
    expect(readBrowserRun("corrupt", storage)).toBeNull();
    expect(storage.getItem("image-upscale:batch-run:corrupt")).toBeNull();
    expect(readBrowserRun(recentId, storage)).not.toBeNull();
    expect(storage.getItem("unrelated")).toBe("keep");
  });
});

describe("takeBrowserRun", () => {
  it("returns the plan once and removes it", () => {
    const storage = fakeStorage();
    const id = saveBrowserRun(plan(1000), storage);
    expect(takeBrowserRun(id, storage)).toEqual(plan(1000));
    expect(takeBrowserRun(id, storage)).toBeNull();
    expect(storage.length).toBe(0);
  });
});

describe("browserRunUrl", () => {
  it.each([
    ["/_emdash/admin/plugins/image-upscale/", "/_emdash/admin/plugins/image-upscale/batch-run?run=a%20b"],
    ["/_emdash/admin/plugins/image-upscale/batch-run", "/_emdash/admin/plugins/image-upscale/batch-run?run=a%20b"],
    ["/_emdash/admin/plugins/image-upscale/settings", "/_emdash/admin/plugins/image-upscale/batch-run?run=a%20b"],
  ])("maps %s", (pathname, expected) => {
    expect(browserRunUrl(pathname, "a b")).toBe(expected);
  });
});

describe("pluginPageUrl", () => {
  const root = "/_emdash/admin/plugins/image-upscale";
  it.each([
    [`${root}/library`, "", root],
    [`${root}/library`, "/cleanup", `${root}/cleanup`],
    [`${root}/cleanup`, "/library", `${root}/library`],
    [`${root}/`, "/cleanup", `${root}/cleanup`],
    [`${root}/library/`, "/cleanup", `${root}/cleanup`],
  ])("maps %s + %j", (pathname, page, expected) => {
    expect(pluginPageUrl(pathname, page)).toBe(expected);
  });

  it("without the plugin root, drops trailing slashes and appends the page", () => {
    expect(pluginPageUrl("/admin/somewhere//", "/cleanup")).toBe("/admin/somewhere/cleanup");
    expect(pluginPageUrl("/", "/cleanup")).toBe("/cleanup");
  });
});

describe("countResults", () => {
  it("counts each outcome", () => {
    const row = (outcome: BatchItemResult["outcome"]): BatchItemResult => ({
      mediaId: "m",
      filename: "f",
      outcome,
      message: null,
      resultMediaId: null,
    });
    expect(countResults([row("replaced"), row("failed"), row("failed"), row("skipped")])).toEqual({
      replaced: 1,
      copied: 0,
      skipped: 1,
      failed: 2,
    });
  });
});

describe("pickedImagesLabel", () => {
  it.each([
    [[], 1, "1 selected image"],
    [[], 3, "3 selected images"],
    [["a.png"], 1, "a.png"],
    [["a.png", "b.png"], 2, "a.png, b.png"],
    [["a.png", "b.png", "c.png"], 5, "a.png, b.png and 3 more"],
    [["a.png", "b.png"], 3, "a.png, b.png and 1 more"],
    [["a.png"], 4, "a.png and 3 more"],
    [["a.png", "b.png", "c.png"], 3, "a.png, b.png and 1 more"],
    [["a, b.png", "c.png"], 2, "a, b.png, c.png"],
  ])("labels %j of %i", (filenames, total, expected) => {
    expect(pickedImagesLabel(filenames, total)).toBe(expected);
  });
});
