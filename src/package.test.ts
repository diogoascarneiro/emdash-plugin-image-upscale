import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { imageUpscale } from "./index";
import { createPlugin } from "./plugin";

vi.mock("cloudflare:workers", () => ({ env: {} }));

const root = new URL("../", import.meta.url);
const pkg = JSON.parse(readFileSync(new URL("package.json", root), "utf8")) as {
  name: string;
  version: string;
  exports: Record<string, { types: string; import: string; default: string }>;
};

/** "emdash-plugin-image-upscale/plugin" -> "./plugin"; the bare package name -> ".". */
function exportKey(specifier: string): string {
  expect(specifier === pkg.name || specifier.startsWith(`${pkg.name}/`)).toBe(true);
  return `.${specifier.slice(pkg.name.length)}`;
}

describe("descriptor packaging contract", () => {
  const descriptor = imageUpscale();

  it("points entrypoint and adminEntry at subpaths declared in package.json exports", () => {
    expect(pkg.exports[exportKey(descriptor.entrypoint)]).toBeDefined();
    expect(pkg.exports[exportKey(descriptor.adminEntry!)]).toBeDefined();
  });

  it("matches the runtime plugin definition and package.json", () => {
    const plugin = createPlugin();
    expect(descriptor.id).toBe(plugin.id);
    expect(descriptor.version).toBe(plugin.version);
    expect(descriptor.version).toBe(pkg.version);
    expect(descriptor.adminPages).toEqual(plugin.admin.pages);
    expect(exportKey(plugin.admin.entry!)).toBe(exportKey(descriptor.adminEntry!));
  });

  it("only lists admin pages that the admin module exports", async () => {
    const { pages } = await import("./admin");
    for (const page of descriptor.adminPages ?? []) expect(Object.keys(pages)).toContain(page.path);
  });

  it("maps every export to dist .mjs and .d.mts files", () => {
    for (const [key, target] of Object.entries(pkg.exports)) {
      if (key === "./package.json") continue;
      expect(target.import).toMatch(/^\.\/dist\/.+\.mjs$/);
      expect(target.default).toBe(target.import);
      expect(target.types).toMatch(/^\.\/dist\/.+\.d\.mts$/);
    }
  });

  it("has only type imports in src/index.ts, so astro.config can load it in plain Node", () => {
    const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
    const importLines = source.match(/^\s*(import|export)\b[^;]*\bfrom\b[^;]*;|^\s*import\s*["'][^"']+["'];?/gm) ?? [];
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) expect(line.trim()).toMatch(/^import type\b/);
    expect(source).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
  });
});

// Needs `pnpm build` first; skipped when dist/ is missing.
const builtIndex = fileURLToPath(new URL("dist/index.mjs", root));
describe.skipIf(!existsSync(builtIndex))("built dist/index.mjs", () => {
  it("imports in plain Node and returns the descriptor", async () => {
    const { imageUpscale: built, default: def } = (await import(/* @vite-ignore */ builtIndex)) as {
      imageUpscale: typeof imageUpscale;
      default: typeof imageUpscale;
    };
    expect(def).toBe(built);
    expect(built()).toEqual(imageUpscale());
  });

  it("has no static imports other than relative chunks", () => {
    const source = readFileSync(builtIndex, "utf8");
    expect(source).not.toMatch(/^\s*import\s[^;]*from\s*["'](?!\.)/m);
  });
});
