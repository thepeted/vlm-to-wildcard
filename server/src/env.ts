import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/** Repository root (server/src/env.ts -> ../..). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Service settings that are per machine/account, not per run. Env vars override the defaults. */
export interface ServiceSettings {
  comfy: { url: string; workflow: string; pollMs: number; timeoutMs: number };
  studio: { probePorts: number[]; baseUrl: string | null; apiKey: string; contextLength: number; timeoutMs: number; loadTimeoutMs: number };
  /** Where runs are written and read: `RUNS_DIR` (relative to the repo root) or `runs/`. */
  runsDir: string;
  /** Session files and wildcard outputs: `OUTPUTS_DIR` (relative to the repo root) or `outputs/`. */
  outputsDir: string;
}

let envLoaded = false;

/**
 * Load the project's .env into process.env. For `UNSLOTH_*` keys the .env wins over variables
 * inherited from the shell, so a stale UNSLOTH_API_KEY exported for the other macOS account's
 * Studio can't shadow this one. For everything else (PORT, RUNS_DIR, COMFY_URL, ...) the shell
 * wins, so `PORT=4440 pnpm dev` works as expected.
 */
export function loadDotEnv(path = join(ROOT, '.env')): void {
  if (envLoaded) return;
  envLoaded = true;
  const fromShell = Boolean(process.env.UNSLOTH_API_KEY);
  const parsed = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  applyDotEnv(parsed, process.env);
  apiKeySource = parsed.UNSLOTH_API_KEY ? `.env${fromShell ? ' (overriding the shell)' : ''}` : fromShell ? 'shell environment' : null;
}

/** Merge parsed .env values into `env`: UNSLOTH_* always, other keys only if not already set. */
export function applyDotEnv(parsed: Record<string, string | undefined>, env: NodeJS.ProcessEnv): void {
  for (const [k, v] of Object.entries(parsed)) {
    if (v === undefined) continue;
    if (k.startsWith('UNSLOTH_') || env[k] === undefined) env[k] = v;
  }
}

/** RUNS_DIR, OUTPUTS_DIR, --runs-dir and --outputs-dir: absolute, or relative to the repo root. */
export const resolveRunsDir = (p: string) => resolve(ROOT, p);

let apiKeySource: string | null = null;

/** Where UNSLOTH_API_KEY came from (never its value), for start-up logging. */
export const unslothKeySource = () => apiKeySource;

export function serviceSettings(env: NodeJS.ProcessEnv = process.env): ServiceSettings {
  let url = env.COMFY_URL || 'http://192.168.1.84:8189/';
  if (!url.endsWith('/')) url += '/';
  return {
    comfy: { url, workflow: join(ROOT, 'worflow', 'krea2-simple.json'), pollMs: 500, timeoutMs: 10 * 60_000 },
    studio: {
      probePorts: [8888, 8889],
      baseUrl: env.UNSLOTH_BASE_URL ? env.UNSLOTH_BASE_URL.replace(/\/$/, '') : null,
      apiKey: env.UNSLOTH_API_KEY ?? '',
      contextLength: 4096,
      timeoutMs: 5 * 60_000,
      loadTimeoutMs: 10 * 60_000,
    },
    runsDir: env.RUNS_DIR ? resolveRunsDir(env.RUNS_DIR) : join(ROOT, 'runs'),
    outputsDir: env.OUTPUTS_DIR ? resolveRunsDir(env.OUTPUTS_DIR) : join(ROOT, 'outputs'),
  };
}
