# emdash-plugin-image-upscale

A native [EmDash](https://docs.emdashcms.com/) plugin that makes small media-library images sharper with AI upscaling
(Cloudflare Images, or a Pruna, Recraft or Topaz model on Workers AI), swaps the upscaled copies into posts, and cleans
up originals nothing uses.

## What it does

- **Media library page.** Lists every image with its size now and after upscaling, searchable by filename or by the slug
  of content that uses it. Open one, pick a target (1–4 MP) and upscale it. An image with an upscaled copy shows a
  before/after slider, or both side by side.
  - Images used in content get a new copy named `<name>-upscaled.<ext>`; the original isn't touched.
  - Unused images are replaced in place after a confirm step, so they keep their id, alt text and caption. The old file
    is kept as "(original)" unless you turn that off.
- **Replace in posts.** After an upscale, a checklist shows every post that uses the original. Ticked posts switch to
  the copy (featured images, images in the body, galleries and the SEO image) and are published or saved as drafts.
  Posts with unpublished edits are only saved as drafts.
- **Cleanup page.** Three steps with counts: originals to replace in posts, replaced originals to delete, and images
  nothing uses. Every delete re-checks usage first and is skipped if the image is in use. You have 10 seconds to undo a
  delete before it starts, and can stop it while it runs; deleted files can't be restored.
- **Batch upscaling.** Pick images (or everything matching a search) and run them in a browser tab or on a Cloudflare
  Queue. The Batch jobs page shows progress, failures and retries.
- **Translations and content types.** Translations are listed under the entry in the site's default locale. Sites with
  several collections get a content type filter and labels.
- **Automatic upscaling (optional).** New uploads below the target are upscaled on the queue, and the originals can be
  deleted after 24 hours if nothing uses them.
- **MCP tools (optional).** `find_images`, `upscale_image`, `start_batch` and `batch_jobs` let agents find and upscale
  images. None of them delete anything. An admin enables MCP for the plugin in EmDash, and tokens need the `mcp:tools`
  scope.
- **Safety.** See-through areas will likely turn into a solid color, usually white or black, so images with transparency
  are only upscaled after a confirmation: a dialog for one image, an opt-in for a batch, or `allowTransparent` for the
  `upscale_image` MCP tool. Automatic upscaling always skips them, and animated images are never upscaled. Output with
  the wrong size or shape is thrown away, and the media swap only commits if nothing changed during the upscale.

## Requirements

- EmDash **1.8.x** on Cloudflare Workers, with **Postgres** (for example through Hyperdrive) or **D1**. The plugin reads
  EmDash's tables directly for fast library filters and usage checks, so it is tied to EmDash's schema and may need an
  update after an EmDash upgrade.
- EmDash's media usage index (EmDash 1.8+). The Cleanup views stay empty with a warning until the index is complete
  (`npx emdash media repair-usage`).
- React in the Astro config (`@astrojs/react`). The admin UI's components (Kumo and Phosphor icons) come with the
  package, at the versions EmDash's admin uses.
- One of the upscalers below.

## Upscalers

Pick one on the plugin's Settings page. Cloudflare Images is the default, and the Workers AI models are opt-in: a site
needs no `AI` binding, gateway or credits unless someone picks one. On a site without the `AI` binding, they're greyed
out.

|                                              | Cloudflare Images                                                                         | Workers AI models (below)                                                                                 |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Runs through                                 | `fetch()` with `cf.image.upscale: "generate"`                                             | The Workers AI binding, through an AI Gateway                                                             |
| Needs                                        | Image Transformations on for the site's zone, and media files reachable from the internet | An `AI` binding and AI Gateway credits                                                                    |
| Output                                       | WebP, up to 2560 px per side                                                              | Depends on the model (below)                                                                              |
| Local dev and sites behind Cloudflare Access | Don't work (see below)                                                                    | Work: the plugin sends the image bytes (local dev needs `wrangler login`; it uses your account's credits) |
| Cost                                         | One Images transformation per upscale (5,000 a month free, then billed per 1,000)         | Billed per image through AI Gateway credits                                                               |

### Comparing the upscalers

| Upscaler                                                                                                        | Reads           | Saves as             | Output size                                    | About, per image |
| --------------------------------------------------------------------------------------------------------------- | --------------- | -------------------- | ---------------------------------------------- | ---------------- |
| Cloudflare Images                                                                                               | PNG, JPEG, WebP | WebP                 | The target, up to 2560 px per side             | See above        |
| [Pruna](https://developers.cloudflare.com/ai/models/pruna/p-image-upscale/)                                     | PNG, JPEG, WebP | WebP or PNG          | The target in whole megapixels, up to 4000 px  | $0.005           |
| [Recraft Crisp](https://developers.cloudflare.com/ai/models/recraft-ai/recraft-crisp-upscale/)                  | PNG, JPEG, WebP | Lossless WebP or PNG | Always 4× the original, up to 4096 px per side | $0.004           |
| [Topaz Gigapixel Standard 2](https://developers.cloudflare.com/ai/models/topaz/gigapixel-standard-2/)           | PNG, JPEG       | PNG or JPEG          | The target, up to 4000 px                      | $0.12            |
| [Topaz Gigapixel High Fidelity 3](https://developers.cloudflare.com/ai/models/topaz/gigapixel-high-fidelity-3/) | PNG, JPEG       | PNG or JPEG          | The target, up to 4000 px                      | $0.12            |

- **Cloudflare Images** is the default and the simplest: no `AI` binding or credits, and the first 5,000 upscales a
  month are free. It can't upscale images it can't download (see below).
- **Pruna** has one extra setting, **Enhance fine details**: sharper textures, but the model may invent detail in small
  text or diagrams. Turn it off for screenshots and diagrams.
- **Recraft Crisp** is the cheapest model. It always makes the image 4× larger, so the target only decides which images
  get upscaled: an 800×600 image becomes 3200×2400 whether the target is 2 or 4 MP.
- **Topaz Gigapixel Standard 2 and High Fidelity 3** are the most expensive. High Fidelity 3 is tuned for photos and is
  the slowest, up to about a minute per image. Neither reads WebP, so WebP originals are skipped. If the saved output
  format is WebP, they save PNG instead.
- **Images with transparent areas.** Those areas will likely turn into a solid color, usually white or black. Topaz
  Gigapixel High Fidelity 3 did best in testing, and even its results may not be perfect.

Prices were measured at a 2 MP target. The batch confirm shows an estimate before a batch starts. A batch keeps the
upscaler, output format and target it was confirmed with, even if Settings change while it runs.

**Cloudflare Images** downloads each image from its public URL, so `/_emdash/api/media/file/*` must not sit behind
Cloudflare Access or similar, and the image must be served from the same zone. The plugin shows a warning when it can't
fetch an image without credentials.

**The Workers AI models** are third-party models, billed through AI Gateway
[unified billing](https://developers.cloudflare.com/ai-gateway/features/unified-billing/). Set the gateway in Settings
(`default` unless you change it; AI Gateway creates a gateway named `default` on the first request). The gateway needs
authentication on and Workers AI billing set to **Unified billing**, and the account needs AI Gateway credits. The
plugin explains error `2049` (gateway not authenticated), `2021` (no credits) and `7007` (the account can't use unified
billing) when they happen.

## Install

```sh
pnpm add emdash-plugin-image-upscale
```

### 1. Register the plugin

```js
// astro.config.mjs
import { imageUpscale } from "emdash-plugin-image-upscale";

export default defineConfig({
  integrations: [
    react(),
    emdash({
      // ...
      plugins: [imageUpscale()],
    }),
  ],
});
```

The descriptor has no runtime imports, so it is safe to load in plain Node (for example from CLI tools that read the
Astro config).

In `astro dev`, Vite only finds the plugin's admin when the admin first loads, then re-bundles and reloads with two
copies of React for a moment ("Invalid hook call"). Pre-bundle it to avoid that:

```js
vite: {
  optimizeDeps: { include: ["emdash-plugin-image-upscale/admin"] },
},
```

### 2. Add the queue and bindings

Batch jobs on the server and automatic upscaling use a queue bound as `IMAGE_UPSCALE_QUEUE`. Create the queue first
(`wrangler queues create <name>`), then add it to your wrangler config:

```jsonc
{
  // The Worker file from step 3; the queue() handler only runs from your own entry.
  "main": "./src/worker.ts",
  "compatibility_flags": ["nodejs_compat"],
  // Only for the Workers AI upscalers (Pruna, Recraft, Topaz).
  "ai": { "binding": "AI" },
  // One consumer at a time with up to 4 messages, so the plugin's "Images at a time" setting (1–4) is the real
  // concurrency. The plugin expects max_retries: 3.
  "queues": {
    "producers": [{ "binding": "IMAGE_UPSCALE_QUEUE", "queue": "my-site-image-upscale" }],
    "consumers": [
      {
        "queue": "my-site-image-upscale",
        "max_batch_size": 4,
        "max_batch_timeout": 5,
        "max_concurrency": 1,
        "max_retries": 3,
        "retry_delay": 60,
      },
    ],
  },
  // EmDash's one-minute cron runs the "delete originals after 24 hours" tasks.
  "triggers": { "crons": ["* * * * *"] },
}
```

Without the queue, upscaling one image and batches in the browser still work, and the server option is hidden. Don't
turn on automatic upscaling without it: each upload then logs a `QUEUE_UNAVAILABLE` error instead of upscaling.

On D1's Free plan, set `"max_batch_size": 1`. D1 Free allows 50 queries per request, and each queued image takes about
20 of them for its usage checks and the media swap, so four at once would run out.

Uploading or promoting a Worker version doesn't attach a queue consumer. If you deploy that way (for example for
previews), add it once with `wrangler queues consumer add`.

### 3. Forward queue messages from your Worker

```ts
// src/worker.ts
import { EmDashWorker } from "@emdash-cms/cloudflare/worker";
import { handleImageUpscaleQueue, type UpscaleQueueMessage } from "emdash-plugin-image-upscale/queue";

export default class SiteWorker extends EmDashWorker {
  async queue(batch: MessageBatch<unknown>) {
    await handleImageUpscaleQueue(batch as { messages: readonly UpscaleQueueMessage[] });
  }
}
```

The handler runs each message through the plugin's routes inside EmDash's runtime, so it uses the same database and
storage as the admin.

## Using it

Open the **Image upscale** group in the EmDash admin sidebar: Media library, Cleanup, Batch jobs and Settings
(`/_emdash/admin/plugins/image-upscale/library`). Each opened image has its own URL, so Back and shared links work.

### Settings

| Setting                         | Default           | What it does                                                                                           |
| ------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------ |
| Upscaler                        | Cloudflare Images | Which upscaler runs. The Workers AI models are greyed out without the `AI` binding                     |
| Target                          | 2 MP              | Images below it can be upscaled (1–4 MP). Each image page can pick its own target                      |
| Output format                   | WebP              | WebP, PNG or JPEG, limited to what the upscaler can save (Workers AI models only)                      |
| Enhance fine details            | On                | Pruna only                                                                                             |
| AI Gateway                      | `default`         | The gateway Workers AI requests go through                                                             |
| Images at a time                | 4                 | How many images upscale at once (1–4): batches in the browser or on the queue, and automatic upscaling |
| Upscale new uploads             | Off               | Queues every new upload below the target. Needs the queue. Skips images with transparency              |
| Delete originals after 24 hours | Off               | With automatic upscaling, deletes the original a day later if nothing uses it                          |

Older post revisions aren't checked before a delete. If an editor restores a revision that used a deleted image, the
image shows as missing. The admin says so next to every delete option.

## Exports

| Import                               | What it is                                                      |
| ------------------------------------ | --------------------------------------------------------------- |
| `emdash-plugin-image-upscale`        | `imageUpscale()`, the descriptor for `astro.config`             |
| `emdash-plugin-image-upscale/plugin` | `createPlugin()`, loaded by EmDash at runtime                   |
| `emdash-plugin-image-upscale/admin`  | The React admin pages, loaded by EmDash's admin                 |
| `emdash-plugin-image-upscale/queue`  | `handleImageUpscaleQueue()`, for the Worker's `queue()` handler |

## Development

```sh
pnpm install
pnpm test        # Vitest
pnpm typecheck   # tsc
pnpm build       # tsdown → dist/
```

To try a local build in a site, pack it and install the tarball, so peer dependencies resolve from the site like a
published package would:

```sh
pnpm pack                                   # emdash-plugin-image-upscale-0.2.2.tgz
cd ../my-site && pnpm add ../emdash-plugin-image-upscale/emdash-plugin-image-upscale-0.2.2.tgz
```

pnpm keeps its copy of a tarball with the same name and version. After re-packing, reinstall it in the site with
`pnpm remove emdash-plugin-image-upscale && pnpm store prune && pnpm add <path to the .tgz>`.

## License

[MIT](LICENSE)
