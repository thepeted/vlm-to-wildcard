import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AbortedError } from './abort.ts';
import { loadConfigFile } from './config.ts';
import { loadDotEnv, ROOT, serviceSettings, unslothKeySource } from './env.ts';
import { type ProgressEvent, resumeRun, type RunSummary, startRun } from './pipeline.ts';
import { resolveInputFolder } from './inputs.ts';
import { createServices } from './services.ts';

const USAGE = `Usage:
  pnpm run-batch <input-folder> [--config configs/default.json] [--label <label>]
    (<input-folder> is a path, or the name of a folder in datasets/)
  pnpm run-batch --resume <run-folder>`;

/** pnpm runs scripts from the package root; INIT_CWD is where the user typed the command. */
const CWD = process.env.INIT_CWD ?? process.cwd();
const userPath = (p: string) => resolve(CWD, p);

/** Paths inside the repo are shown relative to it. */
const displayPath = (p: string) => (p.startsWith(`${ROOT}/`) ? relative(ROOT, p) : p);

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
        const truncated = e.item.finishReason === 'length' ? ' (truncated)' : '';
        out.write(e.item.status === 'ok' ? ` ok${truncated} ${secs}\n` : ` ERROR ${secs}\n    ${e.item.errorStage}: ${e.item.error}\n`);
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
  out.write(`\n${s.aborted ? 'Interrupted' : 'Done'} after ${(s.ms / 1000).toFixed(1)}s: ${s.ok}/${s.processed} ok, ${s.errors.length} errors${s.remaining ? `, ${s.remaining} not processed` : ''}\n`);
  for (const e of s.errors) out.write(`  ${e.filename}: ${e.error}\n`);
  out.write(`Manifest: ${displayPath(s.manifestPath)}\n`);
  if (s.errors.length || s.remaining) out.write(`Finish with: pnpm run-batch --resume ${displayPath(s.runDir)}\n`);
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
  const keySource = unslothKeySource();
  if (keySource) console.log(`UNSLOTH_API_KEY from ${keySource}`);
  const settings = serviceSettings();
  const services = createServices(settings);
  const abort = new AbortController();
  process.on('SIGINT', () => {
    if (abort.signal.aborted) process.exit(130);
    process.stdout.write('\nStopping (Ctrl-C again to quit immediately)…\n');
    abort.abort();
  });
  const common = { services, onProgress: printer(), signal: abort.signal };

  let summary: RunSummary;
  if (values.resume) {
    if (positionals.length || values.config || values.label) throw new Error(`--resume takes only a run folder\n${USAGE}`);
    summary = await resumeRun({ ...common, runDir: userPath(values.resume) });
  } else {
    if (positionals.length !== 1) throw new Error(USAGE);
    const configFile = values.config ? userPath(values.config) : join(ROOT, 'configs', 'default.json');
    const config = loadConfigFile(configFile);
    summary = await startRun({ ...common, sourceDir: resolveInputFolder(positionals[0]!, CWD), config, configFile, label: values.label ?? null, runsRoot: settings.runsDir });
  }
  return summary.aborted ? 130 : summary.errors.length ? 2 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: Error) => {
    if (err instanceof AbortedError) {
      console.error('\nAborted before the run started; nothing was written.');
      process.exit(130);
    }
    console.error(`\nError: ${err.message}`);
    process.exit(1);
  },
);
