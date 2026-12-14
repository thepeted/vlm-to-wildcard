import { existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { ResolvedConfig } from './config.ts';
import type { Bucket } from './comfy/workflow.ts';

export const MANIFEST = 'manifest.json';

export type ItemStatus = 'pending' | 'ok' | 'error';

export interface ManifestItem {
  /** Source image filename: the key that lines up an image across runs. */
  filename: string;
  bucket: Bucket;
  /** Source image size after EXIF orientation. */
  width: number | null;
  height: number | null;
  status: ItemStatus;
  /** VLM output as returned. */
  raw: string | null;
  /** `raw` normalised to a single line (SPEC §4). */
  fragment: string | null;
  /** The full prompt sent to ComfyUI. */
  prompt: string | null;
  /** PNG filename in the run folder; set once the render is saved. */
  image: string | null;
  error: string | null;
  /** Which step failed, when status is "error". */
  errorStage: 'describe' | 'render' | null;
  finishReason: string | null;
  /** The model Studio reported for the description. */
  model: string | null;
  /** ComfyUI prompt id of the last render attempt. */
  promptId: string | null;
  describeMs: number | null;
  renderMs: number | null;
}

export type RunStatus = 'running' | 'complete' | 'interrupted';

export interface Manifest {
  version: 1;
  /** "running" while a pass is in progress (or if the process died), "interrupted" if stopped early. */
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  /** When the last pass (start or resume) ended; null while running. */
  finishedAt: string | null;
  /** Absolute path of the input folder. */
  sourceDir: string;
  label: string | null;
  /** Config file the run was started from (informational; `config` is what the run uses). */
  configFile: string | null;
  config: ResolvedConfig;
  /** Workflow file, relative to the repo root when inside it. */
  workflow: string;
  /** The VLM as Studio reported it at the start of the last pass. */
  studio: { model: string; quant: string | null } | null;
  /** Process that ran the last pass (start or resume), so a reader can tell a live run from a dead one. */
  pid: number | null;
  hostname: string | null;
  items: ManifestItem[];
}

export const pendingItem = (filename: string): ManifestItem => ({
  filename,
  bucket: 'portrait', // milestone A: no bucketing, everything renders portrait
  width: null,
  height: null,
  status: 'pending',
  raw: null,
  fragment: null,
  prompt: null,
  image: null,
  error: null,
  errorStage: null,
  finishReason: null,
  model: null,
  promptId: null,
  describeMs: null,
  renderMs: null,
});

/** `YYYYMMDD-HHMMSS` in local time. */
export function timestamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Labels become folder-name safe: anything but letters, digits, `.`, `_`, `-` turns into `-`. */
export function sanitizeLabel(label: string): string {
  return label.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|-+$/g, '');
}

/** `runs/<input-folder-name>/<YYYYMMDD-HHMMSS>[-label]` */
export function runDirFor(runsRoot: string, sourceDir: string, date: Date, label?: string | null): string {
  const safe = label ? sanitizeLabel(label) : '';
  return join(runsRoot, basename(sourceDir), timestamp(date) + (safe ? `-${safe}` : ''));
}

/**
 * Output PNG name for each source file: `<stem>.png`, or `<filename>.png` where two sources share a
 * stem (e.g. a.jpg and a.png), so names never collide.
 */
export function imageNames(filenames: string[]): Map<string, string> {
  const stem = (f: string) => basename(f, extname(f));
  const counts = new Map<string, number>();
  for (const f of filenames) counts.set(stem(f).toLowerCase(), (counts.get(stem(f).toLowerCase()) ?? 0) + 1);
  const names = new Map(filenames.map((f) => [f, counts.get(stem(f).toLowerCase())! > 1 ? `${f}.png` : `${stem(f)}.png`]));
  // Case-insensitive, as on the default macOS file system. E.g. "a.jpg", "a.png" and "a.jpg.png" can't all fit.
  const seen = new Map<string, string>();
  for (const [f, name] of names) {
    const other = seen.get(name.toLowerCase());
    if (other !== undefined) throw new Error(`source files "${other}" and "${f}" would both render to ${name}; rename one`);
    seen.set(name.toLowerCase(), f);
  }
  return names;
}

/** An item is done when it rendered and its PNG is still in the run folder. */
export const isDone = (item: ManifestItem, pngExists: (name: string) => boolean) =>
  item.status === 'ok' && item.image !== null && pngExists(item.image);

/**
 * Items for a resumed run: existing entries kept, source files not yet in the manifest added as
 * pending, sorted by filename. `todo` lists the filenames to process: missing, pending or errored,
 * or "ok" whose PNG has been deleted.
 */
export function planResume(
  manifest: Manifest,
  currentFiles: string[],
  pngExists: (name: string) => boolean,
): { items: ManifestItem[]; todo: string[] } {
  const byName = new Map(manifest.items.map((i) => [i.filename, i]));
  for (const f of currentFiles) if (!byName.has(f)) byName.set(f, pendingItem(f));
  const items = [...byName.values()].sort((a, b) => (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0));
  const present = new Set(currentFiles);
  const todo = items.filter((i) => present.has(i.filename) && !isDone(i, pngExists)).map((i) => i.filename);
  return { items, todo };
}

export async function readManifest(runDir: string): Promise<Manifest> {
  const path = join(runDir, MANIFEST);
  if (!existsSync(path)) throw new Error(`no ${MANIFEST} in ${runDir}`);
  const m = JSON.parse(await readFile(path, 'utf8')) as Manifest;
  if (m.version !== 1 || !Array.isArray(m.items)) throw new Error(`${path}: unsupported manifest`);
  // Fields added after the first A1 runs default to empty values.
  const items = m.items.map((i) => ({ ...pendingItem(i.filename), ...i }));
  // Manifests written before `status` existed: the pass that wrote them has long ended, so infer
  // how it ended from the items.
  const legacy = m.status === undefined;
  return {
    ...m,
    status: legacy ? (items.some((i) => i.status === 'pending') ? 'interrupted' : 'complete') : m.status,
    finishedAt: m.finishedAt ?? (legacy ? (m.updatedAt ?? null) : null),
    studio: m.studio ?? null,
    pid: m.pid ?? null,
    hostname: m.hostname ?? null,
    items,
  };
}

/** Write to a temp file then rename, so a reader never sees a half-written file. */
export async function writeFileAtomic(path: string, data: string | Buffer): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

export async function writeManifest(runDir: string, m: Manifest): Promise<void> {
  m.updatedAt = new Date().toISOString();
  await writeFileAtomic(join(runDir, MANIFEST), `${JSON.stringify(m, null, 2)}\n`);
}
