// Review sessions (SPEC §6, §7): approvals persisted at <outputs>/sessions/<name>.json, committed to
// <outputs>/<name>-portrait.txt and <outputs>/<name>-landscape.txt.
//
// An approval stores a snapshot of the fragment and bucket, so committing never re-reads manifests
// for text. Its run must still exist, though: approvals whose run folder (manifest) is gone are
// dropped at commit (SPEC §8).
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bucket } from './comfy/workflow.ts';
import { MANIFEST, sanitizeLabel } from './manifest.ts';

export const BUCKETS: readonly Bucket[] = ['portrait', 'landscape'];
export const SESSIONS_SUBDIR = 'sessions';
const MAX_NAME = 80;

export interface Approval {
  /** `<folder>/<run>/<filename>`: one approval per run item. */
  key: string;
  /** Input folder name: the runs/<folder>/ directory. */
  folder: string;
  run: string;
  filename: string;
  bucket: Bucket;
  /** The fragment as it was when approved. */
  fragment: string;
  approvedAt: string;
}

export interface Session {
  version: 1;
  name: string;
  createdAt: string;
  updatedAt: string;
  /** Last successful commit; null if never committed. */
  committedAt: string | null;
  approvals: Approval[];
}

export class SessionError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A session name as typed becomes file-name safe the same way run labels do. Empty after that is an
 * error; so is anything that would make an odd file name.
 */
export function sessionName(input: string): string {
  const name = sanitizeLabel(input);
  if (!name) throw new SessionError(400, 'session name must contain a letter or digit');
  if (name.length > MAX_NAME) throw new SessionError(400, `session name is longer than ${MAX_NAME} characters`);
  return name;
}

/** A name already in canonical form (from a URL): anything else is not a session. */
const isSessionName = (s: string) => s.length > 0 && s.length <= MAX_NAME && sanitizeLabel(s) === s;

export const approvalKey = (folder: string, run: string, filename: string) => `${folder}/${run}/${filename}`;

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Output order: input folder, then source filename, then run (run names start with their timestamp,
 * so older runs first). Deterministic, so re-committing an unchanged session rewrites identical files.
 */
export const compareApprovals = (a: Approval, b: Approval) => byText(a.folder, b.folder) || byText(a.filename, b.filename) || byText(a.run, b.run);

export interface BucketOutput {
  bucket: Bucket;
  /** Output file name, relative to the outputs folder. */
  file: string;
  lines: string[];
  /** Approvals left out because an earlier one has the exact same fragment. */
  duplicates: number;
}

/** The lines each bucket's file gets: sorted, exact duplicates removed (first kept). */
export function buildOutputs(name: string, approvals: Approval[]): BucketOutput[] {
  return BUCKETS.map((bucket) => {
    const seen = new Set<string>();
    let duplicates = 0;
    for (const a of approvals.filter((x) => x.bucket === bucket).sort(compareApprovals)) {
      if (seen.has(a.fragment)) duplicates++;
      else seen.add(a.fragment);
    }
    return { bucket, file: outputFile(name, bucket), lines: [...seen], duplicates };
  });
}

export const outputFile = (name: string, bucket: Bucket) => `${name}-${bucket}.txt`;

/** UTF-8, LF, one fragment per line, trailing newline. */
export const fileText = (lines: string[]) => lines.map((l) => `${l}\n`).join('');

export interface SessionSummary {
  name: string;
  approvals: number;
  createdAt: string;
  updatedAt: string;
  committedAt: string | null;
}

export interface ApprovalView extends Approval {
  /** False when the run folder or its manifest is gone: dropped at the next commit. */
  runExists: boolean;
}

export interface OutputView extends BucketOutput {
  /** Path of the file relative to the repo, or absolute. Informational. */
  path: string;
  /** The file on disk has exactly these lines (or, for an empty bucket, there is no file). */
  upToDate: boolean;
}

export interface SessionView extends Omit<Session, 'approvals'> {
  approvals: ApprovalView[];
  /** What a commit would write now (approvals from deleted runs left out). */
  outputs: OutputView[];
  /** Approvals whose run is gone. */
  dropped: number;
  /** Every output file on disk matches what a commit would write now. */
  upToDate: boolean;
}

export interface CommitResult {
  session: SessionView;
  /** Approvals removed because their run is gone. */
  dropped: number;
  written: string[];
  removed: string[];
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, path);
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

export interface RunLookup {
  /** True while runs/<folder>/<run>/manifest.json exists. */
  runExists(folder: string, run: string): boolean;
}

export const fsRunLookup = (runsDir: string): RunLookup => ({
  runExists: (folder, run) => existsSync(join(runsDir, folder, run, MANIFEST)),
});

/**
 * Sessions on disk. Every change is read-modify-write of the session file under a per-session lock,
 * so two browser tabs approving at once can't lose each other's changes.
 */
export class SessionStore {
  private locks = new Map<string, Promise<unknown>>();

  constructor(
    readonly outputsDir: string,
    private readonly runs: RunLookup,
    private readonly now: () => Date = () => new Date(),
    /** How output paths are shown to the user. */
    private readonly showPath: (p: string) => string = (p) => p,
  ) {}

  get sessionsDir() {
    return join(this.outputsDir, SESSIONS_SUBDIR);
  }

  private sessionPath(name: string) {
    return join(this.sessionsDir, `${name}.json`);
  }

  private locked<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(name) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.locks.set(name, settled);
    void settled.then(() => {
      if (this.locks.get(name) === settled) this.locks.delete(name);
    });
    return next;
  }

  private async fileNames(): Promise<Set<string>> {
    try {
      return new Set(await readdir(this.sessionsDir));
    } catch {
      return new Set();
    }
  }

  private async load(name: string): Promise<Session> {
    if (!isSessionName(name)) throw new SessionError(404, `no session "${name}"`);
    // Exact-case match against the directory listing: on a case-insensitive file system "FOO" would
    // otherwise open foo.json under a second name, with its own lock and output file names.
    if (!(await this.fileNames()).has(`${name}.json`)) throw new SessionError(404, `no session "${name}"`);
    const text = await readText(this.sessionPath(name));
    if (text === null) throw new SessionError(404, `no session "${name}"`);
    let s: Session;
    try {
      s = JSON.parse(text) as Session;
    } catch (err) {
      throw new SessionError(500, `cannot read session ${name}: ${(err as Error).message}`);
    }
    if (s.version !== 1 || !Array.isArray(s.approvals)) throw new SessionError(500, `session ${name}: unsupported file`);
    return { ...s, name, committedAt: s.committedAt ?? null };
  }

  private async save(s: Session): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true });
    await writeAtomic(this.sessionPath(s.name), `${JSON.stringify(s, null, 2)}\n`);
  }

  async list(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.sessionsDir);
    } catch {
      return [];
    }
    const out: SessionSummary[] = [];
    for (const f of names.sort()) {
      if (!f.endsWith('.json')) continue;
      const name = f.slice(0, -'.json'.length);
      if (!isSessionName(name)) continue;
      try {
        const s = await this.load(name);
        out.push({ name, approvals: s.approvals.length, createdAt: s.createdAt, updatedAt: s.updatedAt, committedAt: s.committedAt });
      } catch {
        // An unreadable session file is skipped in the list; opening it reports the error.
      }
    }
    return out;
  }

  async create(input: string): Promise<SessionView> {
    const name = sessionName(input);
    return this.locked(name, async () => {
      if (existsSync(this.sessionPath(name))) throw new SessionError(409, `session "${name}" already exists`);
      const at = this.now().toISOString();
      const s: Session = { version: 1, name, createdAt: at, updatedAt: at, committedAt: null, approvals: [] };
      await this.save(s);
      return this.view(s);
    });
  }

  async get(name: string): Promise<SessionView> {
    return this.view(await this.load(name));
  }

  /** Idempotent: approving an item already approved leaves the session as it is. */
  async approve(name: string, a: Omit<Approval, 'key' | 'approvedAt'>): Promise<SessionView> {
    return this.locked(name, async () => {
      const s = await this.load(name);
      const key = approvalKey(a.folder, a.run, a.filename);
      if (!s.approvals.some((x) => x.key === key)) {
        const at = this.now().toISOString();
        s.approvals.push({ key, folder: a.folder, run: a.run, filename: a.filename, bucket: a.bucket, fragment: a.fragment, approvedAt: at });
        s.updatedAt = at;
        await this.save(s);
      }
      return this.view(s);
    });
  }

  /** Idempotent: reverting an approval that isn't there is not an error. */
  async revert(name: string, key: string): Promise<SessionView> {
    return this.locked(name, async () => {
      const s = await this.load(name);
      const kept = s.approvals.filter((x) => x.key !== key);
      if (kept.length !== s.approvals.length) {
        s.approvals = kept;
        s.updatedAt = this.now().toISOString();
        await this.save(s);
      }
      return this.view(s);
    });
  }

  /**
   * Write the output file pair from the session (SPEC §7). Approvals from deleted runs are removed
   * from the session first. A bucket with no approvals gets no file: an earlier commit's file for it
   * is deleted, so the files always match the session.
   */
  async commit(name: string): Promise<CommitResult> {
    return this.locked(name, async () => {
      const s = await this.load(name);
      const kept = s.approvals.filter((a) => this.runs.runExists(a.folder, a.run));
      const dropped = s.approvals.length - kept.length;
      const at = this.now().toISOString();
      s.approvals = kept;
      if (dropped) s.updatedAt = at;
      s.committedAt = at;
      await this.save(s);

      await mkdir(this.outputsDir, { recursive: true });
      const written: string[] = [];
      const removed: string[] = [];
      for (const o of buildOutputs(name, kept)) {
        const p = join(this.outputsDir, o.file);
        if (o.lines.length) {
          await writeAtomic(p, fileText(o.lines));
          written.push(this.showPath(p));
        } else if (existsSync(p)) {
          await rm(p, { force: true });
          removed.push(this.showPath(p));
        }
      }
      return { session: await this.view(s), dropped, written, removed };
    });
  }

  private async view(s: Session): Promise<SessionView> {
    const exists = new Map<string, boolean>();
    const runExists = (a: Approval) => {
      const id = `${a.folder}/${a.run}`;
      if (!exists.has(id)) exists.set(id, this.runs.runExists(a.folder, a.run));
      return exists.get(id)!;
    };
    const approvals = s.approvals.map((a) => ({ ...a, runExists: runExists(a) })).sort((a, b) => compareApprovals(a, b));
    const live = approvals.filter((a) => a.runExists);
    const outputs: OutputView[] = [];
    for (const o of buildOutputs(s.name, live)) {
      const p = join(this.outputsDir, o.file);
      const onDisk = await readText(p);
      const upToDate = o.lines.length ? onDisk === fileText(o.lines) : onDisk === null;
      outputs.push({ ...o, path: this.showPath(p), upToDate });
    }
    return {
      version: 1,
      name: s.name,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      committedAt: s.committedAt,
      approvals,
      outputs,
      dropped: approvals.length - live.length,
      upToDate: s.committedAt !== null && outputs.every((o) => o.upToDate),
    };
  }
}
