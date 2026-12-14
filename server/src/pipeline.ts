import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { ResolvedConfig } from './config.ts';
import { validateSnapshot } from './config.ts';
import { ROOT } from './env.ts';
import { fillTemplate, normaliseFragment } from './fragment.ts';
import { listImages } from './images.ts';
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
  ms: number;
}

interface Common {
  services: Services;
  onProgress?: (e: ProgressEvent) => void;
  /** Stop after the current item (the manifest stays consistent). */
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

/** Start a new run over every image in `sourceDir`. */
export async function startRun(opts: StartOptions): Promise<RunSummary> {
  const sourceDir = resolve(opts.sourceDir);
  if (!existsSync(sourceDir)) throw new Error(`input folder not found: ${sourceDir}`);
  const files = await listImages(sourceDir);
  if (files.length === 0) throw new Error(`no images in ${sourceDir}`);
  const label = opts.label ?? opts.config.label ?? null;

  await preflight(opts);
  const runDir = runDirFor(opts.runsRoot, sourceDir, opts.now ?? new Date(), label);
  if (existsSync(runDir)) throw new Error(`run folder already exists: ${runDir}`);
  await mkdir(runDir, { recursive: true });

  const now = new Date().toISOString();
  const manifest: Manifest = {
    version: 1,
    createdAt: now,
    updatedAt: now,
    sourceDir,
    label,
    configFile: opts.configFile ? resolve(opts.configFile) : null,
    config: { ...opts.config, label: label ?? undefined },
    workflow: 'worflow/krea2-simple.json',
    items: files.map(pendingItem),
  };
  await writeManifest(runDir, manifest);
  return execute(runDir, manifest, files, 0, false, opts);
}

/** Retry the missing or errored items of an existing run, with the run's stored config. */
export async function resumeRun(opts: ResumeOptions): Promise<RunSummary> {
  const runDir = resolve(opts.runDir);
  const manifest = await readManifest(runDir);
  manifest.config = validateSnapshot(manifest.config, join(runDir, MANIFEST));
  if (!existsSync(manifest.sourceDir)) throw new Error(`input folder of this run not found: ${manifest.sourceDir}`);
  const files = await listImages(manifest.sourceDir);
  const { items, todo } = planResume(manifest, files, (name) => existsSync(join(runDir, name)));
  manifest.items = items;
  if (todo.length === 0) {
    opts.onProgress?.({ type: 'info', message: 'nothing to resume: every item is done' });
    const summary: RunSummary = { runDir, manifestPath: join(runDir, MANIFEST), processed: 0, ok: 0, errors: [], ms: 0 };
    opts.onProgress?.({ type: 'run-done', summary });
    return summary;
  }
  await preflight({ ...opts, config: manifest.config });
  await writeManifest(runDir, manifest);
  return execute(runDir, manifest, todo, items.length - todo.length, true, opts);
}

async function preflight(opts: Common & { config: ResolvedConfig }): Promise<void> {
  for (const message of await opts.services.preflight(opts.config)) opts.onProgress?.({ type: 'info', message });
}

async function execute(runDir: string, manifest: Manifest, todo: string[], skipped: number, resumed: boolean, opts: Common): Promise<RunSummary> {
  const started = Date.now();
  const emit = opts.onProgress ?? (() => {});
  const names = imageNames(manifest.items.map((i) => i.filename));
  const summary: RunSummary = { runDir, manifestPath: join(runDir, MANIFEST), processed: 0, ok: 0, errors: [], ms: 0 };
  emit({ type: 'run-start', runDir, total: todo.length, skipped, resumed });

  for (const [n, filename] of todo.entries()) {
    if (opts.signal?.aborted) break;
    const index = n + 1;
    const total = todo.length;
    const item = manifest.items.find((i) => i.filename === filename)!;
    const t0 = Date.now();
    emit({ type: 'item-start', index, total, filename });
    await processItem(item, join(manifest.sourceDir, filename), runDir, names.get(filename)!, manifest.config, opts.services, (stage) =>
      emit({ type: 'stage', index, total, filename, stage }),
    );
    await writeManifest(runDir, manifest);
    summary.processed += 1;
    if (item.status === 'ok') summary.ok += 1;
    else summary.errors.push({ filename, error: item.error ?? 'unknown error' });
    emit({ type: 'item-done', index, total, item, ms: Date.now() - t0 });
  }
  summary.ms = Date.now() - started;
  emit({ type: 'run-done', summary });
  return summary;
}

/**
 * Describe (unless an earlier attempt already produced a fragment) and render one item, updating it
 * in place. Never throws: failures are recorded on the item.
 */
export async function processItem(
  item: ManifestItem,
  sourcePath: string,
  runDir: string,
  imageName: string,
  config: ResolvedConfig,
  services: Services,
  onStage: (stage: 'describe' | 'render') => void = () => {},
): Promise<void> {
  item.status = 'pending';
  item.error = null;
  item.errorStage = null;
  if (item.fragment === null) {
    onStage('describe');
    const t = Date.now();
    try {
      const { raw, finishReason } = await services.describe(sourcePath, config);
      item.raw = raw;
      item.finishReason = finishReason;
      item.describeMs = Date.now() - t;
      const fragment = normaliseFragment(raw);
      if (!fragment) throw new Error('VLM returned an empty description');
      item.fragment = fragment;
    } catch (err) {
      item.describeMs = Date.now() - t;
      return fail(item, 'describe', err);
    }
  }
  item.prompt = fillTemplate(config.promptTemplateText, item.fragment);

  onStage('render');
  const t = Date.now();
  try {
    const png = await services.render(item.prompt, config.renderSeed, item.bucket);
    await writeFileAtomic(join(runDir, imageName), png);
    item.image = imageName;
    item.renderMs = Date.now() - t;
    item.status = 'ok';
  } catch (err) {
    item.renderMs = Date.now() - t;
    item.image = null;
    fail(item, 'render', err);
  }
}

function fail(item: ManifestItem, stage: 'describe' | 'render', err: unknown): void {
  item.status = 'error';
  item.errorStage = stage;
  item.error = err instanceof Error ? err.message : String(err);
}

export const displayPath = (p: string) => (p.startsWith(ROOT) ? relative(ROOT, p) || '.' : p);
