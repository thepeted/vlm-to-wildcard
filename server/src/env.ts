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
}

let envLoaded = false;

/**
 * Load the project's .env into process.env. The .env wins over variables inherited from the shell
 * (process.loadEnvFile would not override them), so a stale UNSLOTH_API_KEY exported for the other
 * macOS account's Studio can't shadow this one.
 */
export function loadDotEnv(path = join(ROOT, '.env')): void {
  if (envLoaded) return;
  envLoaded = true;
  const fromShell = Boolean(process.env.UNSLOTH_API_KEY);
  const parsed = existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  Object.assign(process.env, parsed);
  apiKeySource = parsed.UNSLOTH_API_KEY ? `.env${fromShell ? ' (overriding the shell)' : ''}` : fromShell ? 'shell environment' : null;
}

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
    runsDir: env.RUNS_DIR ? resolve(ROOT, env.RUNS_DIR) : join(ROOT, 'runs'),
  };
}
