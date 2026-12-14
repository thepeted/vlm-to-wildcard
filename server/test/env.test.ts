import { describe, expect, it } from 'vitest';
import { applyDotEnv, resolveRunsDir, ROOT, serviceSettings } from '../src/env.ts';

describe('applyDotEnv', () => {
  it('lets .env override the shell for UNSLOTH_* keys only', () => {
    const env: NodeJS.ProcessEnv = { UNSLOTH_API_KEY: 'shell-key', PORT: '4440', RUNS_DIR: 'shell-runs' };
    applyDotEnv({ UNSLOTH_API_KEY: 'dotenv-key', UNSLOTH_BASE_URL: 'http://x', PORT: '4430', RUNS_DIR: 'dotenv-runs', COMFY_URL: 'http://c/' }, env);
    expect(env).toEqual({ UNSLOTH_API_KEY: 'dotenv-key', UNSLOTH_BASE_URL: 'http://x', PORT: '4440', RUNS_DIR: 'shell-runs', COMFY_URL: 'http://c/' });
  });
});

describe('runs dir', () => {
  it('resolves RUNS_DIR and --runs-dir against the repo root', () => {
    expect(resolveRunsDir('mock/runs')).toBe(`${ROOT}/mock/runs`);
    expect(resolveRunsDir('/abs/runs')).toBe('/abs/runs');
    expect(serviceSettings({ RUNS_DIR: 'elsewhere' }).runsDir).toBe(`${ROOT}/elsewhere`);
    expect(serviceSettings({}).runsDir).toBe(`${ROOT}/runs`);
  });
});
