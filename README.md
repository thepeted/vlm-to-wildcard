# vlm-to-wildcard

For a folder of images, a local vision LLM (Unsloth Studio) describes one aspect of each image, such as the pose. The description is inserted into a prompt template, and ComfyUI renders an image from that prompt. You review the renders and keep the descriptions you like as wildcard lines. See `docs/SPEC.md`.

Milestone A1 is the batch CLI: every image is rendered portrait, and results go to the filesystem. Milestone A2 adds a read-only web UI to review one run at a time.

## Setup

```sh
pnpm install
cp .env.example .env   # set UNSLOTH_API_KEY for this macOS account's Studio
```

Unsloth Studio (on this Mac) and ComfyUI (default `http://192.168.1.84:8189/`) must already be running. The tool does not start either of them. If the configured model is not loaded, the tool loads it in Studio. It only uses models that Studio lists and never downloads one.

Environment variables (values in `.env` override the shell; at start-up the CLI prints where `UNSLOTH_API_KEY` came from):

| Variable | Default | |
|---|---|---|
| `UNSLOTH_API_KEY` | (required) | Studio API key for this account |
| `UNSLOTH_BASE_URL` | probe `127.0.0.1:8888`, then `:8889` | Skips probing. The tool accepts only a Studio that answers 200 with this key |
| `COMFY_URL` | `http://192.168.1.84:8189/` | ComfyUI API |
| `RUNS_DIR` | `runs/` | Where the CLI writes runs and the web UI reads them. Relative to the repo root |
| `PORT` | `4430` | Web UI port. The server binds 127.0.0.1 only |

## Usage

```sh
pnpm run-batch <input-folder> [--config configs/default.json] [--label <label>]
pnpm run-batch --resume runs/<folder>/<run>
```

```
Run runs/stock-pose/20261214-140856: 5 to process
[1/5] brian-lawson-_rj66O2mMY8-unsplash.jpg describe… render… ok (23.2s)
...
```

- Relative paths given to the CLI resolve against the directory you ran the command from. If `<input-folder>` does not exist there, the CLI tries `datasets/<input-folder>` in the repo, so `pnpm run-batch stock-pose` uses `datasets/stock-pose/`. If neither exists, the error lists both locations tried.
- Images (jpg, jpeg, png, webp, tif, tiff, avif, gif) are processed in filename order. Other files are listed as skipped. EXIF orientation is applied, and each image is downscaled to a 1024 px long edge before it goes to the VLM.
- Output goes to `runs/<input-folder-name>/<YYYYMMDD-HHMMSS>[-label]/`. That folder holds one `<image-stem>.png` per image and a `manifest.json`. The tool rewrites the manifest after every item.
- If an item fails, its error is recorded and the run continues. If the model that answered is not the configured model (another Studio session may have switched it), the item fails. Progress shows `(truncated)` when the VLM stopped at `max_tokens`.
- Exit code: 0 if all items are ok, 2 if some items errored, 1 on a fatal error (for example a service is unavailable or the config is invalid), 130 if interrupted.
- Ctrl-C cancels promptly. The in-flight VLM request is aborted. The ComfyUI prompt is removed from the queue and interrupted. The current item stays `pending`, keeping its fragment if it already has one. If you cancel before the run starts, no run folder is created. Use `--resume` to finish the run later.
- `--resume` uses the config stored in the run's manifest. It retries items that are pending or errored, items whose PNG was deleted, and images added to the folder since the run. If an item already has a fragment and only its render failed, the tool renders it again without describing the image again.

## Run config (`configs/*.json`)

| Field | |
|---|---|
| `promptTemplate` | Inline text, or a path to a `.txt` file. Must contain `{{fragment}}` exactly once. A relative path resolves against the **config file's folder**. A value counts as a path when it is a single line ending in `.txt` without the placeholder |
| `model` | Studio model id |
| `systemPrompt` | Optional |
| `instruction` | Required. The user message sent with the image |
| `temperature`, `top_p`, `top_k`, `max_tokens`, `seed` | VLM sampling. `top_p`, `top_k` and `seed` are optional |
| `renderSeed` | KSampler seed. Defaults to 42 |
| `label` | Optional run label. `--label` overrides it |

The run fails at start-up if the config is invalid. When the tool reads the template, it trims whitespace from the start and end. The manifest stores a snapshot of the config, including the resolved template text (`promptTemplateText`).

## Manifest

`manifest.json` contains `status` (`running` | `complete` | `interrupted`), `createdAt`, `updatedAt`, `finishedAt`, `sourceDir`, `label`, `configFile`, `config` (the snapshot), `workflow` and `studio` (the model and quant loaded at the start of the last pass). It also has one entry in `items` per source image:

`filename`, `bucket` (always `portrait` in milestone A), `width` and `height` (source size after EXIF orientation), `status` (`pending` | `ok` | `error`), `raw` (the VLM output), `fragment` (`raw` collapsed to a single line), `prompt` (the full prompt sent to ComfyUI), `image` (the PNG filename, set once saved), `error`, `errorStage`, `finishReason`, `model` (as reported by Studio), `promptId` (the ComfyUI prompt id), `describeMs`, `renderMs`.

## Review UI

```sh
pnpm dev      # server + Vite with HMR: http://127.0.0.1:4430
pnpm start    # builds the UI, then serves it
pnpm dev:mock # pnpm dev on a fresh mock runs tree (no Studio or ComfyUI needed)
```

`pnpm dev` and `pnpm start` take `--port <n>` and `--runs-dir <dir>`, e.g. `pnpm dev --port 4440`.

- Flow: image folder (`runs/<name>/`) > run (label, start time, status, ok/error/pending counts, model) > run overview (config and a thumbnail grid) > one item.
- The item page shows the source image beside the generated image, the fragment, and expandable details (final prompt, raw VLM output, error, timings, model). Use <kbd>←</kbd>/<kbd>→</kbd> to move between items, <kbd>Esc</kbd> for the overview, or click the filmstrip.
- Source images are read from the folder recorded in the manifest. If it has moved or been deleted, the UI shows a placeholder. Images are served as EXIF-rotated JPEG previews (1024 px long edge, 320 px thumbnails); click one to open the original.
- A run with status `running` is re-read every 3 s. If its manifest hasn't changed for 5 minutes it is shown as `running (stale)`: the process probably stopped, so resume it from the CLI. Manifests from before the `status` field existed also show as stale.
- Mock data: `pnpm mock-runs [dir]` writes `mock/` (gitignored; replaced each time): a complete run with a describe error, a render error and a truncated output, a running run, an interrupted run, and a run whose source folder is missing.

API (JSON unless noted; run ids are `<folder>/<run>`, items are keyed by run id + source filename):

| | |
|---|---|
| `GET /api/folders` | Input folders that have runs |
| `GET /api/folders/:folder/runs` | Runs, newest first. Unreadable manifests are listed with an `error` |
| `GET /api/runs/:folder/:run` | Run summary, config snapshot and items (with `key`, `sourceVersion`, `imageVersion`) |
| `GET /api/runs/:folder/:run/{source,image}/:filename?size=thumb\|view\|full&v=` | Image of an item (JPEG preview, or the original for `full`). Only files the manifest references are served. With `v` (the version from the run detail) the response is cached as immutable |

## Development

```sh
pnpm test        # vitest, no network
pnpm typecheck   # server and ui/
```

Code layout: `server/src/pipeline.ts` contains `startRun` and `resumeRun`, which report progress through a callback. `server/src/cli.ts` is a thin wrapper over them, so the web server in later milestones can reuse the pipeline. The pipeline gets the services through `server/src/services.ts`, which wraps the Studio and ComfyUI clients. Tests replace these services with fakes.

The web server is `server/src/web/` (`app.ts` routes, `runs.ts` reads the runs tree through `manifest.ts`, `previews.ts` makes cached previews with sharp, `main.ts` starts it). The UI is React + Vite in `ui/` and imports the API types from the server. The mock tree generator is `server/src/mock/`.
