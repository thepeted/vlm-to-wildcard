// Review UI server (SPEC §6, milestone A2).
//   pnpm start [--port 4430] [--runs-dir <dir>]   builds and serves the UI
//   pnpm dev   [--port 4430] [--runs-dir <dir>]   same, with Vite middleware and HMR for the UI
//   pnpm dev:mock                                 pnpm dev on a freshly generated mock runs tree
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import express from 'express';
import { loadDotEnv, resolveRunsDir, ROOT, serviceSettings } from '../env.ts';
import { MOCK_DIR } from '../mock/mockRuns.ts';
import { createApp } from './app.ts';

const { values } = parseArgs({
  options: { dev: { type: 'boolean' }, mock: { type: 'boolean' }, port: { type: 'string' }, 'runs-dir': { type: 'string' } },
});

loadDotEnv();
// --mock: the tree written by `pnpm mock-runs` (pnpm dev:mock). --runs-dir, like RUNS_DIR, is relative to the repo root.
const runsDir = values.mock ? join(MOCK_DIR, 'runs') : values['runs-dir'] ? resolveRunsDir(values['runs-dir']) : serviceSettings().runsDir;
const port = Number(values.port ?? process.env.PORT ?? 4430);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error(`invalid port "${values.port ?? process.env.PORT}"`);
  process.exit(1);
}

const app = createApp({ runsDir });
const server = createHttpServer(app);

if (values.dev) {
  const { createServer } = await import('vite');
  const vite = await createServer({
    configFile: join(ROOT, 'vite.config.ts'),
    // HMR websocket on our own HTTP server and port, so several instances can run side by side.
    server: { middlewareMode: true, hmr: { server } },
    appType: 'spa',
  });
  app.use(vite.middlewares);
} else {
  const dist = join(ROOT, 'ui', 'dist');
  if (!existsSync(join(dist, 'index.html'))) {
    console.error('UI not built. Run: pnpm build (or use pnpm dev)');
    process.exit(1);
  }
  // The UI routes with the URL hash, so only `/` and the built assets are needed.
  app.use(express.static(dist));
}

const shown = runsDir.startsWith(`${ROOT}/`) ? relative(ROOT, runsDir) : runsDir;
server
  .listen(port, '127.0.0.1', () => {
    console.log(`vlm-to-wildcard review: http://127.0.0.1:${port}  (runs: ${shown})`);
  })
  .on('error', (err) => {
    console.error(`cannot listen on 127.0.0.1:${port}: ${err.message}`);
    process.exit(1);
  });
