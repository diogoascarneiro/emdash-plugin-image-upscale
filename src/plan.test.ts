import { describe, expect, it } from "vitest";
import {
  archivedOriginalFilename,
  CLEANUP_FILTERS,
  selectionAction,
  LIBRARY_FILTERS,
  USAGE_INDEX_FILTERS,
  DEFAULT_SETTINGS,
  isArchivedOriginal,
  isExpectedOutput,
  outputFilename,
  planUpscale,
  publicErrorMessage,
  resolveSettings,
  effectiveOutputFormat,
  UpscaleError,
} from "./plan";

const png = (width: number, height: number) => ({ mimeType: "image/png", width, height, size: 1024 });

describe("planUpscale", () => {
  it("skips an image already found to be transparent", () => {
    expect(planUpscale({ ...png(800, 450), transparent: true }, 2, "pruna")).toEqual({ upscale: false, reason: "has-transparency" });
  });

  it.each([
    [800, 450, 2, 1886, 1061],
    [1200, 630, 2, 1952, 1025],
    [600, 1200, 2, 1000, 2000],
    [1280, 720, 2, 1886, 1061],
    [1024, 1024, 2, 1414, 1414],
    [500, 250, 2, 2000, 1000],
    [800, 450, 4, 2667, 1500],
  ])("upscales %ix%i at %i MP to %ix%i", (width, height, target, outputWidth, outputHeight) => {
    expect(planUpscale(png(width, height), target, "pruna")).toMatchObject({ upscale: true, outputWidth, outputHeight });
  });

  it("lowers Pruna's whole-megapixel target so the longest side stays within 4000px", () => {
    expect(planUpscale(png(2000, 200), 2, "pruna")).toMatchObject({
      upscale: true,
      targetMegapixels: 1,
      outputWidth: 3162,
      outputHeight: 316,
    });
  });

  it("takes Cloudflare Images right up to its 2560px WebP limit instead of rounding the target down", () => {
    expect(planUpscale(png(1600, 483), 2, "cloudflare-images")).toMatchObject({ upscale: true, outputWidth: 2560, outputHeight: 773 });
    expect(planUpscale(png(800, 450), 4, "cloudflare-images")).toMatchObject({ upscale: true, outputWidth: 2560, outputHeight: 1440 });
    expect(planUpscale(png(800, 450), 2, "cloudflare-images")).toMatchObject({ upscale: true, targetMegapixels: 2, outputWidth: 1886 });
  });

  it("still skips images the side limit leaves too little gain for", () => {
    expect(planUpscale(png(2200, 500), 2, "cloudflare-images")).toEqual({ upscale: false, reason: "gain-too-small" });
  });

  it.each([
    [png(1600, 900), "gain-too-small"],
    [png(2400, 1350), "already-at-target"],
    [png(400, 100), "too-small"],
    [png(64, 64), "too-small"],
    [{ mimeType: "image/gif", width: 400, height: 300 }, "unsupported-type"],
    [{ mimeType: "image/svg+xml", width: 400, height: 300 }, "unsupported-type"],
    [{ mimeType: "image/png", width: null, height: null }, "missing-dimensions"],
    [{ mimeType: "image/png", width: 400, height: 300, size: 17 * 1024 * 1024 }, "too-large-file"],
  ])("skips %o as %s", (image, reason) => {
    expect(planUpscale(image, 2, "pruna")).toEqual({ upscale: false, reason });
  });

  it("plans Recraft at 4×, capped at 4096 px per side, matching what it returned in tests", () => {
    const wire = planUpscale(png(1640, 714), 2, "recraft-crisp");
    expect(wire).toMatchObject({ upscale: true, outputWidth: 4096, outputHeight: 1783 });
    expect(planUpscale(png(852, 714), 2, "recraft-crisp")).toMatchObject({ upscale: true, outputWidth: 3408, outputHeight: 2856 });
    expect(wire.upscale && isExpectedOutput({ width: 1640, height: 714 }, wire, { width: 4096, height: 1783 })).toBe(true);
    // The target still decides which images are upscaled.
    expect(planUpscale(png(2400, 1350), 2, "recraft-crisp")).toEqual({ upscale: false, reason: "already-at-target" });
    expect(planUpscale(png(3800, 400), 2, "recraft-crisp")).toEqual({ upscale: false, reason: "gain-too-small" });
  });

  it("gives Topaz exact sizes up to 4000 px per side, and no WebP originals", () => {
    expect(planUpscale(png(2000, 200), 2, "topaz-standard-2")).toMatchObject({ upscale: true, outputWidth: 4000, outputHeight: 400 });
    expect(planUpscale(png(800, 450), 2, "topaz-high-fidelity-3")).toMatchObject({ upscale: true, outputWidth: 1886, outputHeight: 1061 });
    const webp = { mimeType: "image/webp", width: 800, height: 450 };
    expect(planUpscale(webp, 2, "topaz-standard-2")).toEqual({ upscale: false, reason: "unsupported-type" });
    expect(planUpscale(webp, 2, "recraft-crisp")).toMatchObject({ upscale: true });
  });

  it("never requests more than the 4 MP maximum", () => {
    expect(planUpscale(png(800, 450), 16, "pruna")).toMatchObject({ targetMegapixels: 4 });
  });
});

describe("resolveSettings", () => {
  it("falls back to defaults for settings that were never saved", () => {
    expect(resolveSettings({})).toEqual(DEFAULT_SETTINGS);
  });

  it("parses the megapixel select value and clamps it", () => {
    expect(resolveSettings({ targetMegapixels: "3" }).targetMegapixels).toBe(3);
    expect(resolveSettings({ targetMegapixels: "9" }).targetMegapixels).toBe(4);
  });

  it("ignores unknown select values", () => {
    expect(resolveSettings({ outputFormat: "jpg", upscaler: "other" })).toMatchObject({
      outputFormat: "webp",
      upscaler: "cloudflare-images",
    });
  });

  it("keeps Pruna when chosen", () => {
    expect(resolveSettings({ upscaler: "pruna" }).upscaler).toBe("pruna");
  });

  it("keeps a valid AI Gateway id and falls back to default otherwise", () => {
    expect(resolveSettings({ aiGateway: "blog_gateway-1" }).aiGateway).toBe("blog_gateway-1");
    for (const aiGateway of ["", "has space", "a".repeat(65), 5, null]) expect(resolveSettings({ aiGateway }).aiGateway).toBe("default");
  });
});

describe("filenames", () => {
  it("adds -upscaled and swaps the extension for the output format", () => {
    expect(outputFilename("photo 1.png", "webp")).toBe("photo 1-upscaled.webp");
    expect(outputFilename("no-extension", "png")).toBe("no-extension-upscaled.png");
    expect(outputFilename("photo.png", "jpeg")).toBe("photo-upscaled.jpg");
  });

  it("marks the archived original", () => {
    expect(archivedOriginalFilename("hero.jpg")).toBe("hero (original).jpg");
  });
});

describe("isExpectedOutput", () => {
  const input = { width: 800, height: 450 };
  const plan = { outputWidth: 1886, outputHeight: 1061 };

  it("accepts output close to the planned size", () => {
    expect(isExpectedOutput(input, plan, { width: 1888, height: 1062 })).toBe(true);
  });

  it.each([
    [{ width: 800, height: 450 }, "not upscaled"],
    [{ width: 1886, height: 1886 }, "aspect ratio changed"],
    [{ width: null, height: null }, "no dimensions"],
  ])("rejects %o (%s)", (output, _reason) => {
    expect(isExpectedOutput(input, plan, output)).toBe(false);
  });
});

describe("isArchivedOriginal", () => {
  it("recognises archived originals", () => {
    expect(isArchivedOriginal("hero (original).png")).toBe(true);
    expect(isArchivedOriginal("hero.png")).toBe(false);
  });
});

describe("effectiveOutputFormat", () => {
  it("forces WebP for Cloudflare Images, which can't return PNG", () => {
    expect(effectiveOutputFormat({ upscaler: "cloudflare-images", outputFormat: "png" })).toBe("webp");
    expect(effectiveOutputFormat({ upscaler: "pruna", outputFormat: "png" })).toBe("png");
  });

  it("falls back to the upscaler's default when it can't save the chosen format", () => {
    expect(effectiveOutputFormat({ upscaler: "topaz-standard-2", outputFormat: "webp" })).toBe("png");
    expect(effectiveOutputFormat({ upscaler: "topaz-standard-2", outputFormat: "jpeg" })).toBe("jpeg");
    expect(effectiveOutputFormat({ upscaler: "pruna", outputFormat: "jpeg" })).toBe("webp");
    expect(effectiveOutputFormat({ upscaler: "recraft-crisp", outputFormat: "png" })).toBe("png");
  });

  it("keeps every known upscaler and JPEG when reading settings, and defaults anything else", () => {
    expect(resolveSettings({ upscaler: "topaz-high-fidelity-3", outputFormat: "jpeg" })).toMatchObject({
      upscaler: "topaz-high-fidelity-3",
      outputFormat: "jpeg",
    });
    expect(resolveSettings({ upscaler: "topaz", outputFormat: "gif" })).toMatchObject({
      upscaler: "cloudflare-images",
      outputFormat: "webp",
    });
  });
});

describe("resolveSettings imagesAtATime", () => {
  it.each([
    [null, 4],
    [undefined, 4],
    ["9", 4],
    [0, 1],
    ["3", 3],
  ])("turns %j into %i", (raw, expected) => {
    expect(resolveSettings({ imagesAtATime: raw }).imagesAtATime).toBe(expected);
  });
});

describe("publicErrorMessage", () => {
  const generic = "Something went wrong. The details are in the Worker logs.";

  it("passes an UpscaleError's message through, including subclasses", () => {
    class Skipped extends UpscaleError {}
    expect(publicErrorMessage(new UpscaleError("Cloudflare Images returned HTTP 403"))).toBe("Cloudflare Images returned HTTP 403");
    expect(publicErrorMessage(new Skipped("Already there."))).toBe("Already there.");
  });

  it("hides plain errors, errors that carry sensitive text, and non-Error values", () => {
    for (const error of [
      new Error("relation media does not exist"),
      new TypeError("password authentication failed for user emdash"),
      Object.assign(new Error("fetch failed"), { cause: new UpscaleError("looks safe, but isn't the thrown error") }),
      "postgres://user:secret@host/db",
      { message: "an object that looks like an error" },
      null,
      undefined,
    ]) {
      expect(publicErrorMessage(error)).toBe(generic);
    }
  });
});

describe("library filter sets", () => {
  it("never makes used-with-copy a cleanup view, since cleanup deletes what it lists", () => {
    expect(LIBRARY_FILTERS).toContain("used-with-copy");
    expect(CLEANUP_FILTERS.has("used-with-copy")).toBe(false);
    expect([...CLEANUP_FILTERS].sort()).toEqual(["unused", "unused-with-copy"]);
  });

  it("needs the usage index for every view that depends on use", () => {
    expect([...USAGE_INDEX_FILTERS].sort()).toEqual(["unused", "unused-with-copy", "used-with-copy"]);
    for (const filter of CLEANUP_FILTERS) expect(USAGE_INDEX_FILTERS.has(filter)).toBe(true);
  });
});

describe("selectionAction", () => {
  it("only offers Delete in the unused views", () => {
    const deleting = LIBRARY_FILTERS.filter((filter) => selectionAction(filter) === "delete");
    expect(deleting.sort()).toEqual(["unused", "unused-with-copy"]);
  });

  it("replaces in the used-with-copy view and upscales elsewhere", () => {
    expect(selectionAction("used-with-copy")).toBe("replace");
    expect(selectionAction("candidates")).toBe("upscale");
    expect(selectionAction("all")).toBe("upscale");
  });
});
