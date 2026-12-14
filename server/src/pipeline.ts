import { existsSync } from 'node:fs';
import { mkdir, rmdir } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { AbortedError, throwIfAborted } from './abort.ts';
import { ComfyError } from './comfy/client.ts';
import type { ResolvedConfig } from './config.ts';
import { validateSnapshot } from './config.ts';
import { ROOT } from './env.ts';
import { fillTemplate, normaliseFragment } from './fragment.ts';
import { listImages, orientedSize } from './images.ts';
import {
  imageNames,
  type Manifest,
  type ManifestItem,
  MANIFEST,
  pendingItem,
  planResume,
  readManifest,
  runDirFor,
  writeFileAtomic,
  writeManifest,
} from './manifest.ts';
import type { Services } from './services.ts';

export type ProgressEvent =
  | { type: 'info'; message: string }
  | { type: 'run-start'; runDir: string; total: number; skipped: number; resumed: boolean }
  | { type: 'item-start'; index: number; total: number; filename: string }
  | { type: 'stage'; index: number; total: number; filename: string; stage: 'describe' | 'render' }
  | { type: 'item-done'; index: number; total: number; item: ManifestItem; ms: number }
  | { type: 'run-done'; summary: RunSummary };

export interface RunSummary {
  runDir: string;
  manifestPath: string;
  processed: number;
  ok: number;
  errors: { filename: string; error: string }[];
  /** True when the signal stopped the pass early. */
  aborted: boolean;
  /** Items of this pass not processed (because of the abort). */
  remaining: number;
  ms: number;
}

interface Common {
  services: Services;
  onProgress?: (e: ProgressEvent) => void;
  /** Cancels promptly: in-flight VLM/ComfyUI requests are aborted, the item is left pending. */
  signal?: AbortSignal;
}

export interface StartOptions extends Common {
  sourceDir: string;
  config: ResolvedConfig;
  configFile?: string | null;
  /** Overrides config.label. */
  label?: string | null;
  runsRoot: string;
  now?: Date;
}

export interface ResumeOptions extends Common {
  runDir: string;
}

const inRoot = (p: string) => (p.startsWith(ROOT + '/') ? relative(ROOT, p) : p);

async function scanSource(dir: string, emit: (e: ProgressEvent) => void): Promise<string[]> {
  const { images, skipped } = await listImages(dir);
  if (skipped.length) emit({ type: 'info', message: `skipping ${skipped.length} non-image entr${skipped.length === 1 ? 'y' : 'ies'}: ${skipped.join(', ')}` });
  return images;
}

/**
 * Start a new run over every image in `sourceDir`. Throws before creating the run folder if the
 * config, folder or services are unusable, or AbortedError if aborted by then.
 */
export async function startRun(opts: StartOptions): Promise<RunSummary> {
  const emit = opts.onProgress ?? (() => {});
  const sourceDir = resolve(opts.sourceDir);
  if (!existsSync(sourceDir)) throw new Error(`input folder not found: ${sourceDir}`);
  const files = await scanSource(sourceDir, emit);
  if (files.length === 0) throw new Error(`no images in ${sourceDir}`);
  imageNames(files); // fail now on output name clashes
  const label = opts.label ?? opts.config.label ?? null;

  const pre = await preflight(opts, opts.config);
  throwIfAborted(opts.signal);
  const runDir = runDirFor(opts.runsRoot, sourceDir, opts.now ?? new Date(), label);
  if (existsSync(runDir)) throw new Error(`run folder already exists: ${runDir}`);
  await mkdir(runDir, { recursive: true });

  const now = new Date().toISOString();
  const manifest: Manifest = {
    version: 1,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
    sourceDir,
    label,
    configFile: opts.configFile ? resolve(opts.configFile) : null,
    config: { ...opts.config, label: label ?? undefined },
    workflow: inRoot(opts.services.workflowFile),
    studio: pre.studio,
    pid: process.pid,
    hostname: hostname(),
    items: files.map(pendingItem),
  };
  try {
    await writeManifest(runDir, manifest);
  } catch (err) {
    await rmdir(runDir).catch(() => {});
    throw err;
  }
  return execute(runDir, manifest, files, 0, false, opts);
}

/** Retry the missing or errored items of an existing run, with the run's stored config. */
export async function resumeRun(opts: ResumeOptions): Promise<RunSummary> {
  const emit = opts.onProgress ?? (() => {});
  const runDir = resolve(opts.runDir);
  const manifest = await readManifest(runDir);
  manifest.config = validateSnapshot(manifest.config, join(runDir, MANIFEST));
  if (!existsSync(manifest.sourceDir)) throw new Error(`input folder of this run not found: ${manifest.sourceDir}`);
  const files = await scanSource(manifest.sourceDir, emit);
  const { items, todo } = planResume(manifest, files, (name) => existsSync(join(runDir, name)));
  imageNames(items.map((i) => i.filename));
  manifest.items = items;
  if (todo.length === 0) {
    emit({ type: 'info', message: 'nothing to resume: every item is done' });
    const summary: RunSummary = { runDir, manifestPath: join(runDir, MANIFEST), processed: 0, ok: 0, errors: [], aborted: false, remaining: 0, ms: 0 };
    emit({ type: 'run-done', summary });
    return summary;
  }
  const pre = await preflight(opts, manifest.config);
  throwIfAborted(opts.signal);
  manifest.studio = pre.studio;
  manifest.status = 'running';
  manifest.finishedAt = null;
  manifest.pid = process.pid;
  manifest.hostname = hostname();
  await writeManifest(runDir, manifest);
  return execute(runDir, manifest, todo, items.length - todo.length, true, opts);
}

async function preflight(opts: Common, config: ResolvedConfig) {
  throwIfAborted(opts.signal);
  const pre = await opts.services.preflight(config, opts.signal);
  for (const message of pre.info) opts.onProgress?.({ type: 'info', message });
  return pre;
}

async function execute(runDir: string, manifest: Manifest, todo: string[], skipped: number, resumed: boolean, opts: Common): Promise<RunSummary> {
  const started = Date.now();
  const emit = opts.onProgress ?? (() => {});
  const names = imageNames(manifest.items.map((i) => i.filename));
  const summary: RunSummary = { runDir, manifestPath: join(runDir, MANIFEST), processed: 0, ok: 0, errors: [], aborted: false, remaining: 0, ms: 0 };
  emit({ type: 'run-start', runDir, total: todo.length, skipped, resumed });

  for (const [n, filename] of todo.entries()) {
    if (opts.signal?.aborted) break;
    const index = n + 1;
    const total = todo.length;
    const item = manifest.items.find((i) => i.filename === filename)!;
    const t0 = Date.now();
    emit({ type: 'item-start', index, total, filename });
    try {
      await processItem(item, join(manifest.sourceDir, filename), runDir, names.get(filename)!, manifest.config, opts.services, opts.signal, (stage) =>
        emit({ type: 'stage', index, total, filename, stage }),
      );
    } catch (err) {
      if (!(err instanceof AbortedError)) throw err;
      await writeManifest(runDir, manifest); // item was reset to pending
      break;
    }
    await writeManifest(runDir, manifest);
    summary.processed += 1;
    if (item.status === 'ok') summary.ok += 1;
    else summary.errors.push({ filename, error: item.error ?? 'unknown error' });
    emit({ type: 'item-done', index, total, item, ms: Date.now() - t0 });
  }

  summary.remaining = todo.length - summary.processed;
  summary.aborted = summary.remaining > 0;
  manifest.status = summary.aborted ? 'interrupted' : 'complete';
  manifest.finishedAt = new Date().toISOString();
  await writeManifest(runDir, manifest);
  summary.ms = Date.now() - started;
  emit({ type: 'run-done', summary });
  return summary;
}

/**
 * Describe (unless an earlier attempt already produced a fragment) and render one item, updating it
 * in place. Failures are recorded on the item. On abort the item is left pending (keeping any
 * fragment) and AbortedError is thrown.
 */
export async function processItem(
  item: ManifestItem,
  sourcePath: string,
  runDir: string,
  imageName: string,
  config: ResolvedConfig,
  services: Services,
  signal?: AbortSignal,
  onStage: (stage: 'describe' | 'render') => void = () => {},
): Promise<void> {
  item.status = 'pending';
  item.error = null;
  item.errorStage = null;
  try {
    if (!(await describeStep(item, sourcePath, config, services, signal, onStage))) return;
    await renderStep(item, runDir, imageName, config, services, signal, onStage);
  } catch (err) {
    if (err instanceof AbortedError || signal?.aborted) {
      item.status = 'pending';
      item.error = null;
      item.errorStage = null;
      throw err instanceof AbortedError ? err : new AbortedError();
    }
    throw err;
  }
}

async function describeStep(
  item: ManifestItem,
  sourcePath: string,
  config: ResolvedConfig,
  services: Services,
  signal: AbortSignal | undefined,
  onStage: (stage: 'describe' | 'render') => void,
): Promise<boolean> {
  if (item.width === null || item.height === null) {
    try {
      Object.assign(item, await orientedSize(sourcePath));
    } catch (err) {
      return fail(item, 'describe', new Error(`cannot read source image: ${(err as Error).message}`));
    }
  }
  if (item.fragment !== null) return true;
  onStage('describe');
  item.raw = null;
  item.finishReason = null;
  item.model = null;
  const t = Date.now();
  try {
    const { raw, finishReason, model } = await services.describe(sourcePath, config, signal);
    item.raw = raw;
    item.finishReason = finishReason;
    item.model = model;
    item.describeMs = Date.now() - t;
    if (model !== null && model !== config.model) {
      throw new Error(`Studio answered with model ${model}, expected ${config.model} (another session may have switched the loaded model)`);
    }
    const fragment = normaliseFragment(raw);
    if (!fragment) throw new Error('VLM returned an empty description');
    item.fragment = fragment;
    return true;
  } catch (err) {
    if (err instanceof AbortedError) throw err;
    item.describeMs = Date.now() - t;
    return fail(item, 'describe', err);
  }
}

async function renderStep(
  item: ManifestItem,
  runDir: string,
  imageName: string,
  config: ResolvedConfig,
  services: Services,
  signal: AbortSignal | undefined,
  onStage: (stage: 'describe' | 'render') => void,
): Promise<void> {
  item.prompt = fillTemplate(config.promptTemplateText, item.fragment!);
  onStage('render');
  item.image = null;
  item.promptId = null;
  const t = Date.now();
  try {
    const { png, promptId } = await services.render(item.prompt, config.renderSeed, item.bucket, signal);
    item.promptId = promptId;
    await writeFileAtomic(join(runDir, imageName), png);
    item.image = imageName;
    item.renderMs = Date.now() - t;
    item.status = 'ok';
  } catch (err) {
    if (err instanceof AbortedError) throw err;
    item.renderMs = Date.now() - t;
    if (err instanceof ComfyError && err.promptId) item.promptId = err.promptId;
    fail(item, 'render', err);
  }
}

function fail(item: ManifestItem, stage: 'describe' | 'render', err: unknown): false {
  item.status = 'error';
  item.errorStage = stage;
  item.error = err instanceof Error ? err.message : String(err);
  return false;
}
