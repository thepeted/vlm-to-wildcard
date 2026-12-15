// Read-only view of the runs/ tree for the review UI (SPEC §6, §10). Everything here is derived
// from manifest.json files written by the pipeline; nothing is cached or written.
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { basename, join } from 'node:path';
import type { ResolvedConfig } from '../config.ts';
import { type Manifest, MANIFEST, type ManifestItem, readManifest, type RunStatus } from '../manifest.ts';

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Fallback when the run's process can't be checked (another machine, or an older manifest without
 * pid): a "running" manifest not updated for this long is taken as dead. Well above the slowest
 * item (VLM and render timeouts are 5 and 10 minutes).
 */
export const STALE_MS = 30 * 60_000;

/** True if a process with this pid exists on this machine, including another user's (EPERM). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface Liveness {
  now: () => number;
  hostname: string;
  pidAlive: (pid: number) => boolean;
}

export const defaultLiveness: Liveness = { now: Date.now, hostname: hostname(), pidAlive };

/**
 * A "running" manifest is stale when the process that wrote it is gone: checked by pid when it ran
 * on this machine, else by the time since the last update.
 */
export function isStale(m: Pick<Manifest, 'status' | 'updatedAt' | 'pid' | 'hostname'>, live: Liveness): boolean {
  if (m.status !== 'running') return false;
  if (m.pid !== null && m.hostname === live.hostname) return !live.pidAlive(m.pid);
  return live.now() - Date.parse(m.updatedAt) > STALE_MS;
}

/** `<input-folder-name>/<run-folder-name>`: stable id of a run, used in URLs and item keys. */
export const runIdOf = (folder: string, run: string) => `${folder}/${run}`;

/**
 * Stable key of an item: run id + source filename. Unambiguous because a run id is always two
 * path segments and a filename never contains "/". Approvals (A3) are keyed by this.
 */
export const itemKey = (runId: string, filename: string) => `${runId}/${filename}`;

/** A single path segment that can't climb out of its parent. */
export const isSafeName = (s: string) => s.length > 0 && s !== '.' && s !== '..' && !/[/\\\0]/.test(s) && basename(s) === s;

export interface Counts {
  total: number;
  ok: number;
  error: number;
  pending: number;
}

export interface FolderInfo {
  /** Input folder name: the runs/<name>/ directory. */
  name: string;
  runs: number;
  /** createdAt of the newest readable run. */
  latest: string | null;
  /** Source folder of the newest readable run. */
  sourceDir: string | null;
}

export interface RunInfo {
  id: string;
  folder: string;
  run: string;
  label: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  /** Status is "running" but the process that ran it is gone (see isStale). */
  stale: boolean;
  counts: Counts;
  /** The model Studio reported at the start of the last pass, else the configured one. */
  model: string;
  sourceDir: string;
  sourceAvailable: boolean;
}

/** A run folder whose manifest can't be read: listed so the user sees it, not silently dropped. */
export interface BrokenRun {
  id: string;
  folder: string;
  run: string;
  error: string;
}

/** Version token of a file (changes when the file is rewritten); null when the file is missing. */
export type FileVersion = string | null;

export interface ItemView extends ManifestItem {
  key: string;
  /** Source image version, null when the source file (or folder) is gone. */
  sourceVersion: FileVersion;
  /** Generated PNG version, null when there is no image or the PNG was deleted. */
  imageVersion: FileVersion;
}

export interface RunDetail extends RunInfo {
  config: ResolvedConfig;
  configFile: string | null;
  workflow: string;
  studio: Manifest['studio'];
  items: ItemView[];
}

const countItems = (items: ManifestItem[]): Counts => ({
  total: items.length,
  ok: items.filter((i) => i.status === 'ok').length,
  error: items.filter((i) => i.status === 'error').length,
  pending: items.filter((i) => i.status === 'pending').length,
});

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function subdirs(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const n of names) if (!n.startsWith('.') && (await isDir(join(dir, n)))) out.push(n);
  return out.sort();
}

async function fileVersion(path: string): Promise<FileVersion> {
  try {
    const s = await stat(path);
    return s.isFile() ? `${Math.round(s.mtimeMs).toString(36)}-${s.size.toString(36)}` : null;
  } catch {
    return null;
  }
}

function runInfo(folder: string, run: string, m: Manifest, sourceAvailable: boolean, live: Liveness): RunInfo {
  return {
    id: runIdOf(folder, run),
    folder,
    run,
    label: m.label,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    finishedAt: m.finishedAt,
    status: m.status,
    stale: isStale(m, live),
    counts: countItems(m.items),
    model: m.studio?.model ?? m.config.model,
    sourceDir: m.sourceDir,
    sourceAvailable,
  };
}

export class RunsStore {
  constructor(
    readonly runsDir: string,
    private readonly live: Liveness = defaultLiveness,
  ) {}

  /** Absolute run folder for URL params, after rejecting anything that isn't a plain name. */
  runDir(folder: string, run: string): string {
    if (!isSafeName(folder) || !isSafeName(run)) throw new HttpError(400, 'invalid run id');
    const dir = join(this.runsDir, folder, run);
    if (!existsSync(join(dir, MANIFEST))) throw new HttpError(404, `run ${runIdOf(folder, run)} not found`);
    return dir;
  }

  async manifest(folder: string, run: string): Promise<Manifest> {
    const dir = this.runDir(folder, run);
    try {
      return await readManifest(dir);
    } catch (err) {
      throw new HttpError(500, `cannot read manifest of ${runIdOf(folder, run)}: ${(err as Error).message}`);
    }
  }

  async listRuns(folder: string): Promise<(RunInfo | BrokenRun)[]> {
    if (!isSafeName(folder)) throw new HttpError(400, 'invalid folder name');
    const dir = join(this.runsDir, folder);
    if (!(await isDir(dir))) throw new HttpError(404, `folder ${folder} not found`);
    const out: (RunInfo | BrokenRun)[] = [];
    const sourceOk = new Map<string, boolean>();
    for (const run of await subdirs(dir)) {
      if (!existsSync(join(dir, run, MANIFEST))) continue;
      try {
        const m = await readManifest(join(dir, run));
        if (!sourceOk.has(m.sourceDir)) sourceOk.set(m.sourceDir, await isDir(m.sourceDir));
        out.push(runInfo(folder, run, m, sourceOk.get(m.sourceDir)!, this.live));
      } catch (err) {
        out.push({ id: runIdOf(folder, run), folder, run, error: (err as Error).message });
      }
    }
    // Newest first. Run folder names start with a timestamp, so they sort by creation.
    return out.sort((a, b) => (a.run < b.run ? 1 : a.run > b.run ? -1 : 0));
  }

  async listFolders(): Promise<FolderInfo[]> {
    const out: FolderInfo[] = [];
    for (const name of await subdirs(this.runsDir)) {
      if (!isSafeName(name)) continue;
      const all = await this.listRuns(name);
      if (!all.length) continue;
      const newest = all.find((r): r is RunInfo => !('error' in r));
      out.push({ name, runs: all.length, latest: newest?.createdAt ?? null, sourceDir: newest?.sourceDir ?? null });
    }
    return out;
  }

  async getRun(folder: string, run: string): Promise<RunDetail> {
    const m = await this.manifest(folder, run);
    const dir = join(this.runsDir, folder, run);
    const sourceAvailable = await isDir(m.sourceDir);
    const info = runInfo(folder, run, m, sourceAvailable, this.live);
    const items = await Promise.all(
      m.items.map(async (i): Promise<ItemView> => ({
        ...i,
        key: itemKey(info.id, i.filename),
        sourceVersion: sourceAvailable && isSafeName(i.filename) ? await fileVersion(join(m.sourceDir, i.filename)) : null,
        imageVersion: i.image && isSafeName(i.image) ? await fileVersion(join(dir, i.image)) : null,
      })),
    );
    return { ...info, config: m.config, configFile: m.configFile, workflow: m.workflow, studio: m.studio, items };
  }

  /**
   * What an approval of this item records. Only a finished item can be approved: status ok, with a
   * fragment and its render still in the run folder (a deleted render is "missing and nothing more").
   */
  async approvable(folder: string, run: string, filename: string): Promise<{ folder: string; run: string; filename: string; bucket: ManifestItem['bucket']; fragment: string }> {
    const m = await this.manifest(folder, run);
    const item = m.items.find((i) => i.filename === filename);
    if (!item) throw new HttpError(404, 'no such item');
    if (item.status !== 'ok' || !item.fragment) throw new HttpError(409, item.status === 'ok' ? 'item has no fragment; it cannot be approved' : `item status is ${item.status}; only finished items can be approved`);
    if (!item.image || !isSafeName(item.image) || !existsSync(join(this.runsDir, folder, run, item.image))) {
      throw new HttpError(409, 'generated image is missing from the run folder; it cannot be approved');
    }
    return { folder, run, filename, bucket: item.bucket, fragment: item.fragment };
  }

  /**
   * Path of a file the manifest references for item `filename`: its source image or its generated
   * PNG. Anything not named by the manifest is a 404, so URLs can't reach other files.
   */
  async filePath(folder: string, run: string, filename: string, kind: 'source' | 'image'): Promise<string> {
    const m = await this.manifest(folder, run);
    const item = m.items.find((i) => i.filename === filename);
    if (!item || !isSafeName(item.filename)) throw new HttpError(404, 'no such item');
    if (kind === 'source') {
      const p = join(m.sourceDir, item.filename);
      if (!existsSync(p)) throw new HttpError(404, `source image missing: ${p}`);
      return p;
    }
    if (!item.image || !isSafeName(item.image)) throw new HttpError(404, 'item has no generated image');
    const p = join(this.runsDir, folder, run, item.image);
    if (!existsSync(p)) throw new HttpError(404, 'generated image missing');
    return p;
  }
}
