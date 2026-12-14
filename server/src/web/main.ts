// Review UI server (SPEC §6, milestone A2).
//   pnpm start [--port 4430] [--runs-dir <dir>]   builds and serves the UI
//   pnpm dev   [--port 4430] [--runs-dir <dir>]   same, with Vite middleware and HMR for the UI
//   pnpm dev:mock                                 pnpm dev on a freshly generated mock runs tree
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import express from 'express';
import { loadDotEnv, ROOT, serviceSettings } from '../env.ts';
import { MOCK_DIR } from '../mock/mockRuns.ts';
import { createApp } from './app.ts';

const { values } = parseArgs({
  options: { dev: { type: 'boolean' }, mock: { type: 'boolean' }, port: { type: 'string' }, 'runs-dir': { type: 'string' } },
});

loadDotEnv();
const cwd = process.env.INIT_CWD ?? process.cwd();
// --mock: the tree written by `pnpm mock-runs` (pnpm dev:mock).
const runsDir = values.mock ? join(MOCK_DIR, 'runs') : values['runs-dir'] ? resolve(cwd, values['runs-dir']) : serviceSettings().runsDir;
const port = Number(values.port ?? process.env.PORT ?? 4430);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`invalid port "${values.port ?? process.env.PORT}"`);
  process.exit(1);
}

const app = createApp({ runsDir });

if (values.dev) {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: join(ROOT, 'vite.config.ts'),
    // HMR websocket port derived from ours, so several instances (e.g. another account's) can run at once.
    server: { middlewareMode: true, hmr: { port: port + 20000 } },
    appType: 'spa',
  });
  app.use(vite.middlewares);
} else {
  const dist = join(ROOT, 'ui', 'dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.error('UI not built. Run: pnpm build (or use pnpm dev)');
    process.exit(1);
  }
  app.use(express.static(dist));
  // dotfiles: the repo may live under a dot-folder (e.g. .claude/worktrees).
  app.get('/{*path}', (_req, res) => res.sendFile(join(dist, 'index.html'), { dotfiles: 'allow' }));
}

const shown = runsDir.startsWith(`${ROOT}/`) ? relative(ROOT, runsDir) : runsDir;
app
  .listen(port, '127.0.0.1', () => {
    console.log(`vlm-to-wildcard review: http://127.0.0.1:${port}  (runs: ${shown})`);
  })
  .on('error', (err) => {
    console.error(`cannot listen on 127.0.0.1:${port}: ${err.message}`);
    process.exit(1);
  });
