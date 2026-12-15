# vlm-to-wildcard

For a folder of images, a local vision LLM (Unsloth Studio) describes one aspect of each image, such as the pose. The description is inserted into a prompt template, and ComfyUI renders an image from that prompt. You review the renders and keep the descriptions you like as wildcard lines. See `docs/SPEC.md`.

Milestone A1 is the batch CLI: every image is rendered portrait, and results go to the filesystem. Milestone A2 adds a web UI to review one run at a time. Milestone A3 adds review sessions: approve fragments in the UI and commit them to wildcard files.

## Setup

```sh
pnpm install
cp .env.example .env   # set UNSLOTH_API_KEY for this macOS account's Studio
```

Unsloth Studio (on this Mac) and ComfyUI (default `http://192.168.1.84:8189/`) must already be running. The tool does not start either of them. If the configured model is not loaded, the tool loads it in Studio. It only uses models that Studio lists and never downloads one.

Environment variables, set in `.env` or the shell. For `UNSLOTH_*` keys the `.env` value wins over the shell, so a key exported for the other macOS account's Studio can't shadow this one. For all other keys the shell wins, so `PORT=4440 pnpm dev` works. At start-up the CLI prints where `UNSLOTH_API_KEY` came from.

| Variable | Default | |
|---|---|---|
| `UNSLOTH_API_KEY` | (required) | Studio API key for this account |
| `UNSLOTH_BASE_URL` | probe `127.0.0.1:8888`, then `:8889` | Skips probing. The tool accepts only a Studio that answers 200 with this key |
| `COMFY_URL` | `http://192.168.1.84:8189/` | ComfyUI API |
| `RUNS_DIR` | `runs/` | Where the CLI writes runs and the web UI reads them. Relative to the repo root |
| `OUTPUTS_DIR` | `outputs/` | Review sessions (`sessions/<name>.json`) and committed wildcard files. Relative to the repo root |
| `PORT` | `4430` | Web UI port. The server binds 127.0.0.1 only. Set a different `PORT` in each macOS account's `.env` so both accounts can run the UI at once |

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

`manifest.json` contains `status` (`running` | `complete` | `interrupted`), `createdAt`, `updatedAt`, `finishedAt`, `sourceDir`, `label`, `configFile`, `config` (the snapshot), `workflow`, `studio` (the model and quant loaded at the start of the last pass), and `pid` and `hostname` (the process that ran the last pass, so the UI can tell whether a `running` run is still alive). Manifests written before `status` existed are read as `complete`, or `interrupted` if any item is pending, with `finishedAt` taken from `updatedAt`. It also has one entry in `items` per source image:

`filename`, `bucket` (always `portrait` in milestone A), `width` and `height` (source size after EXIF orientation), `status` (`pending` | `ok` | `error`), `raw` (the VLM output), `fragment` (`raw` collapsed to a single line), `prompt` (the full prompt sent to ComfyUI), `image` (the PNG filename, set once saved), `error`, `errorStage`, `finishReason`, `model` (as reported by Studio), `promptId` (the ComfyUI prompt id), `describeMs`, `renderMs`.

## Review UI

```sh
pnpm dev      # server + Vite with HMR: http://127.0.0.1:4430
pnpm start    # builds the UI, then serves it
pnpm dev:mock # pnpm dev on a fresh mock runs tree (no Studio or ComfyUI needed)
```

`pnpm dev` and `pnpm start` take `--port <n>`, `--runs-dir <dir>` and `--outputs-dir <dir>`, e.g. `pnpm dev --port 4440`. The directories, like `RUNS_DIR` and `OUTPUTS_DIR`, are absolute paths or relative to the repo root. `pnpm dev:mock` keeps its sessions and outputs in `mock/outputs/`, which is replaced along with the mock tree.

- Flow: image folder (`runs/<name>/`) > run (label, start time, status, ok/error/pending counts, model) > run overview (config and a thumbnail grid) > one item.
- The item page shows the source image beside the generated image, the fragment, and expandable details (final prompt, raw VLM output, error, timings, model). Use <kbd>←</kbd>/<kbd>→</kbd> to move between items, <kbd>Esc</kbd> for the overview, or click the filmstrip.
- Source images are read from the folder recorded in the manifest. If it has moved or been deleted, the UI shows a placeholder. Images are served as EXIF-rotated JPEG previews (1024 px long edge, 320 px thumbnails); click one to open the original.
- A run with status `running` is re-read every 3 s while the tab is visible. It is shown as `running (stale)` when the process that ran it has gone: checked by `pid` when it ran on this machine (from either macOS account), otherwise when the manifest hasn't changed for 30 minutes. Resume a stale run from the CLI. A stale run is still re-read every 15 s.
- Mock data: `pnpm mock-runs [dir]` writes `mock/` by default (gitignored). The folder is replaced on each run, but only if it is empty or carries the `.mock-tree` marker that the generator writes, so a mistyped path can't delete real data. It contains a complete run with a describe error, a render error and a truncated output, a running run, an interrupted run, and a run whose source folder is missing.

API (JSON unless noted; run ids are `<folder>/<run>`, items are keyed by run id + source filename):

| | |
|---|---|
| `GET /api/folders` | Input folders that have runs |
| `GET /api/folders/:folder/runs` | Runs, newest first. Unreadable manifests are listed with an `error` |
| `GET /api/runs/:folder/:run` | Run summary, config snapshot and items (with `key`, `sourceVersion`, `imageVersion`) |
| `GET /api/runs/:folder/:run/{source,image}/:filename?size=thumb\|view\|full&v=` | Image of an item (JPEG preview, or the original for `full`). Only files the manifest references are served. With `v` (the version from the run detail) a successful response is cached as immutable. An image that can't be decoded is a 422 |

The server answers only requests addressed to `127.0.0.1:<port>` or `localhost:<port>`, which blocks DNS rebinding. Requests that change state must be `application/json`.

## Development

```sh
pnpm test        # vitest, no network
pnpm typecheck   # server and ui/
```

Code layout: `server/src/pipeline.ts` contains `startRun` and `resumeRun`, which report progress through a callback. `server/src/cli.ts` is a thin wrapper over them, so the web server in later milestones can reuse the pipeline. The pipeline gets the services through `server/src/services.ts`, which wraps the Studio and ComfyUI clients. Tests replace these services with fakes.

The web server is `server/src/web/` (`app.ts` routes, `runs.ts` reads the runs tree through `manifest.ts`, `previews.ts` makes cached previews with sharp, `main.ts` starts it). The UI is React + Vite in `ui/` and imports the API types from the server. The mock tree generator is `server/src/mock/`.

## Approvals and wildcard files

- Choose or create a review session in the header (top right). The choice is remembered in this browser. A session can collect approvals from any runs and folders.
- On an item page, **Approve** (or <kbd>a</kbd>) adds the fragment to the active session, and the same control reverts it. Approved items are marked in the run grid and the filmstrip. Only finished items can be approved: status ok, with a fragment and the render still in the run folder.
- Click "N approved" in the header to open the session page. It lists the approvals with a revert action on each, and previews the lines each file will get. Click **Commit** to write `outputs/<name>-portrait.txt` (and `-landscape.txt` from milestone B).
- Commit rewrites the files from the session. Exact duplicates are removed, and lines are ordered by folder, filename, then run. A bucket with no approvals gets no file, and its old file is deleted. Approvals from runs you've deleted are flagged on the session page and dropped at the next commit. The session page shows when the files on disk no longer match the session.
