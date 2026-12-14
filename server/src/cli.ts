import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfigFile } from './config.ts';
import { loadDotEnv, ROOT, serviceSettings } from './env.ts';
import { displayPath, type ProgressEvent, resumeRun, type RunSummary, startRun } from './pipeline.ts';
import { createServices } from './services.ts';

const USAGE = `Usage:
  pnpm run-batch <input-folder> [--config configs/default.json] [--label <label>]
  pnpm run-batch --resume <run-folder>`;

function printer(): (e: ProgressEvent) => void {
  const out = process.stdout;
  return (e) => {
    switch (e.type) {
      case 'info':
        out.write(`${e.message}\n`);
        break;
      case 'run-start':
        out.write(`${e.resumed ? 'Resuming' : 'Run'} ${displayPath(e.runDir)}: ${e.total} to process${e.skipped ? `, ${e.skipped} already done` : ''}\n`);
        break;
      case 'item-start':
        out.write(`[${e.index}/${e.total}] ${e.filename}`);
        break;
      case 'stage':
        out.write(` ${e.stage}…`);
        break;
      case 'item-done': {
        const secs = `(${(e.ms / 1000).toFixed(1)}s)`;
        out.write(e.item.status === 'ok' ? ` ok ${secs}\n` : ` ERROR ${secs}\n    ${e.item.errorStage}: ${e.item.error}\n`);
        break;
      }
      case 'run-done':
        printSummary(e.summary);
        break;
    }
  };
}

function printSummary(s: RunSummary): void {
  const out = process.stdout;
  out.write(`\nDone in ${(s.ms / 1000).toFixed(1)}s: ${s.ok}/${s.processed} ok, ${s.errors.length} errors\n`);
  for (const e of s.errors) out.write(`  ${e.filename}: ${e.error}\n`);
  out.write(`Manifest: ${displayPath(s.manifestPath)}\n`);
  if (s.errors.length) out.write(`Retry the failed items with: pnpm run-batch --resume ${displayPath(s.runDir)}\n`);
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      label: { type: 'string', short: 'l' },
      resume: { type: 'string', short: 'r' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  loadDotEnv();
  const settings = serviceSettings();
  const services = createServices(settings);
  const abort = new AbortController();
  process.on('SIGINT', () => {
    if (abort.signal.aborted) process.exit(130);
    process.stdout.write('\nStopping after the current item (Ctrl-C again to quit now)…\n');
    abort.abort();
  });
  const common = { services, onProgress: printer(), signal: abort.signal };

  let summary: RunSummary;
  if (values.resume) {
    if (positionals.length || values.config || values.label) throw new Error(`--resume takes only a run folder\n${USAGE}`);
    summary = await resumeRun({ ...common, runDir: values.resume });
  } else {
    if (positionals.length !== 1) throw new Error(USAGE);
    const configFile = values.config ?? join(ROOT, 'configs', 'default.json');
    const config = loadConfigFile(configFile);
    summary = await startRun({ ...common, sourceDir: positionals[0]!, config, configFile, label: values.label ?? null, runsRoot: settings.runsDir });
  }
  return summary.errors.length ? 2 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(`\nError: ${err.message}`);
    process.exit(1);
  },
);
