import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/plugin.ts", "src/admin.tsx", "src/queue.ts"],
  format: "esm",
  dts: true,
  // Platform modules the site's Worker build provides; dependencies and peers are external already.
  external: ["cloudflare:workers"],
});
