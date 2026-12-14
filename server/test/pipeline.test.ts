import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import { AbortedError } from '../src/abort.ts';
import { ComfyError } from '../src/comfy/client.ts';
import { resolveConfig } from '../src/config.ts';
import { ROOT } from '../src/env.ts';
import { listImages, orientedSize, prepareForModel } from '../src/images.ts';
import { type Manifest, readManifest } from '../src/manifest.ts';
import { type ProgressEvent, resumeRun, startRun } from '../src/pipeline.ts';
import type { Services } from '../src/services.ts';

const config = resolveConfig(
  { promptTemplate: 'Start.\n\n{{fragment}}\n\nEnd.', model: 'm', instruction: 'Describe.', temperature: 0.2, max_tokens: 50, renderSeed: 42 },
  '/',
);
const PNG = Buffer.from('89504e470d0a1a0a0000', 'hex');

interface FakeOpts {
  failDescribe?: Set<string>;
  failRender?: Set<string>;
  preflightError?: string;
  model?: string;
  /** Called at the start of render/describe; may abort the run's controller. */
  onRender?: (prompt: string) => void;
  onPreflight?: () => void;
  /** Renders wait until the signal aborts. */
  hangRender?: boolean;
}

function fakeServices(opts: FakeOpts = {}) {
  const calls = { describe: [] as string[], render: [] as { prompt: string; seed: number }[], renderSignals: [] as (AbortSignal | undefined)[] };
  let promptN = 0;
  const services: Services = {
    workflowFile: join(ROOT, 'worflow', 'krea2-simple.json'),
    async preflight() {
      opts.onPreflight?.();
      if (opts.preflightError) throw new Error(opts.preflightError);
      return { info: ['fake ready'], studio: { model: 'm', quant: 'Q4' } };
    },
    async describe(path) {
      const name = path.split('/').pop()!;
      calls.describe.push(name);
      if (opts.failDescribe?.has(name)) throw new Error('studio down');
      return { raw: `  Pose of\n${name}.\n`, finishReason: name.startsWith('c') ? 'length' : 'stop', model: opts.model ?? 'm' };
    },
    async render(prompt, seed, _bucket, signal) {
      calls.render.push({ prompt, seed });
      calls.renderSignals.push(signal);
      opts.onRender?.(prompt);
      if (opts.hangRender) {
        await new Promise((_, reject) => {
          if (signal?.aborted) reject(new AbortedError());
          signal?.addEventListener('abort', () => reject(new AbortedError()));
        });
      }
      promptN += 1;
      if ([...(opts.failRender ?? [])].some((n) => prompt.includes(n))) {
        const e = new ComfyError('ComfyUI failed: OOM');
        e.promptId = `p${promptN}`;
        throw e;
      }
      return { png: PNG, promptId: `p${promptN}` };
    },
  };
  return { services, calls };
}

let root: string;
let src: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'vtw-pipe-'));
  src = join(root, 'my-images');
  mkdirSync(src);
  for (const name of ['b.jpg', 'a.png', 'c.webp']) {
    await sharp({ create: { width: 30, height: 20, channels: 3, background: '#808080' } }).toFile(join(src, name));
  }
  writeFileSync(join(src, 'notes.txt'), 'ignored');
  return () => rmSync(root, { recursive: true, force: true });
});

const read = (dir: string) => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Manifest;

describe('startRun', () => {
  it('describes, renders and records every image in sorted order', async () => {
    const { services, calls } = fakeServices();
    const events: ProgressEvent[] = [];
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs'), label: 'x y', now: new Date(2026, 0, 2, 3, 4, 5), onProgress: (e) => events.push(e) });

    expect(s.runDir).toBe(join(root, 'runs', 'my-images', '20260102-030405-x-y'));
    expect(s).toMatchObject({ ok: 3, processed: 3, aborted: false, remaining: 0 });
    expect(calls.describe).toEqual(['a.png', 'b.jpg', 'c.webp']);
    expect(calls.render.every((r) => r.seed === 42)).toBe(true);
    const m = read(s.runDir);
    expect(m).toMatchObject({ sourceDir: src, label: 'x y', status: 'complete', workflow: 'worflow/krea2-simple.json', studio: { model: 'm', quant: 'Q4' } });
    expect(m.finishedAt).not.toBeNull();
    expect(m.config.promptTemplateText).toContain('{{fragment}}');
    const a = m.items[0]!;
    expect(a).toMatchObject({
      filename: 'a.png',
      bucket: 'portrait',
      width: 30,
      height: 20,
      status: 'ok',
      raw: '  Pose of\na.png.\n',
      fragment: 'Pose of a.png.',
      image: 'a.png',
      error: null,
      model: 'm',
      promptId: 'p1',
    });
    expect(a.prompt).toBe('Start.\n\nPose of a.png.\n\nEnd.');
    expect(m.items[2]!.finishReason).toBe('length');
    for (const i of m.items) expect(existsSync(join(s.runDir, i.image!))).toBe(true);
    expect(events.filter((e) => e.type === 'item-done')).toHaveLength(3);
    expect(events).toContainEqual({ type: 'info', message: 'skipping 1 non-image entry: notes.txt' });
  });

  it('records per-item errors (with the ComfyUI prompt id) and carries on', async () => {
    const { services } = fakeServices({ failDescribe: new Set(['b.jpg']), failRender: new Set(['c.webp']) });
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') });
    expect(s.ok).toBe(1);
    expect(s.errors.map((e) => e.filename)).toEqual(['b.jpg', 'c.webp']);
    const m = read(s.runDir);
    expect(m.status).toBe('complete');
    expect(m.items[1]).toMatchObject({ status: 'error', errorStage: 'describe', error: 'studio down', fragment: null, image: null });
    expect(m.items[2]).toMatchObject({ status: 'error', errorStage: 'render', error: 'ComfyUI failed: OOM', fragment: 'Pose of c.webp.', promptId: 'p2' });
  });

  it('fails an item when Studio answers with another model', async () => {
    const { services, calls } = fakeServices({ model: 'other/model' });
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') });
    expect(s.ok).toBe(0);
    expect(calls.render).toHaveLength(0);
    expect(read(s.runDir).items[0]).toMatchObject({ status: 'error', errorStage: 'describe', model: 'other/model', fragment: null });
    expect(s.errors[0]!.error).toMatch(/answered with model other\/model, expected m/);
  });

  it('fails before creating a run folder when a service is unavailable', async () => {
    const { services } = fakeServices({ preflightError: 'ComfyUI unavailable: cannot reach' });
    await expect(startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') })).rejects.toThrow(/ComfyUI unavailable/);
    expect(existsSync(join(root, 'runs'))).toBe(false);
  });

  it('does not create a run folder when aborted during preflight', async () => {
    const ac = new AbortController();
    const { services } = fakeServices({ onPreflight: () => ac.abort() });
    await expect(startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs'), signal: ac.signal })).rejects.toBeInstanceOf(AbortedError);
    expect(existsSync(join(root, 'runs'))).toBe(false);
  });

  it('fails on an empty or missing folder', async () => {
    const { services } = fakeServices();
    mkdirSync(join(root, 'empty'));
    await expect(startRun({ services, sourceDir: join(root, 'empty'), config, runsRoot: root })).rejects.toThrow(/no images/);
    await expect(startRun({ services, sourceDir: join(root, 'nope'), config, runsRoot: root })).rejects.toThrow(/not found/);
  });

  it('fails up front when two sources would render to the same PNG name', async () => {
    const { services } = fakeServices();
    await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).toFile(join(src, 'a.png.png'));
    await sharp({ create: { width: 4, height: 4, channels: 3, background: '#000' } }).toFile(join(src, 'a.jpg'));
    await expect(startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') })).rejects.toThrow(/would both render to a.png.png/);
  });

  it('stops between items when aborted and reports the rest as remaining', async () => {
    const { services } = fakeServices();
    const ac = new AbortController();
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs'), signal: ac.signal, onProgress: (e) => e.type === 'item-done' && ac.abort() });
    expect(s).toMatchObject({ processed: 1, aborted: true, remaining: 2 });
    const m = read(s.runDir);
    expect(m.status).toBe('interrupted');
    expect(m.items.map((i) => i.status)).toEqual(['ok', 'pending', 'pending']);
  });

  it('cancels an in-flight render promptly and leaves the item pending with its fragment', async () => {
    const ac = new AbortController();
    const { services, calls } = fakeServices({ hangRender: true, onRender: () => setTimeout(() => ac.abort(), 5) });
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs'), signal: ac.signal });
    expect(calls.renderSignals[0]).toBe(ac.signal);
    expect(s).toMatchObject({ processed: 0, aborted: true, remaining: 3 });
    const m = read(s.runDir);
    expect(m.status).toBe('interrupted');
    expect(m.items[0]).toMatchObject({ status: 'pending', error: null, fragment: 'Pose of a.png.', image: null });

    const again = fakeServices();
    const r = await resumeRun({ services: again.services, runDir: s.runDir });
    expect(r.ok).toBe(3);
    expect(again.calls.describe).toEqual(['b.jpg', 'c.webp']); // a.png kept its fragment
    expect(read(s.runDir).status).toBe('complete');
  });
});

describe('resumeRun', () => {
  it('retries only errored and missing items, reusing an existing fragment', async () => {
    const first = fakeServices({ failDescribe: new Set(['b.jpg']), failRender: new Set(['c.webp']) });
    const s1 = await startRun({ services: first.services, sourceDir: src, config, runsRoot: join(root, 'runs') });

    const second = fakeServices();
    const s2 = await resumeRun({ services: second.services, runDir: s1.runDir });
    expect(s2.processed).toBe(2);
    expect(second.calls.describe).toEqual(['b.jpg']); // c.webp kept its fragment, only re-rendered
    expect(second.calls.render).toHaveLength(2);
    expect(read(s1.runDir).items.every((i) => i.status === 'ok')).toBe(true);

    rmSync(join(s1.runDir, 'a.png')); // user deleted a render
    const third = fakeServices();
    const s3 = await resumeRun({ services: third.services, runDir: s1.runDir });
    expect(s3.processed).toBe(1);
    expect(third.calls.render).toHaveLength(1);
    expect(existsSync(join(s1.runDir, 'a.png'))).toBe(true);

    const fourth = fakeServices({ preflightError: 'should not be called' });
    expect((await resumeRun({ services: fourth.services, runDir: s1.runDir })).processed).toBe(0);
  });

  it('clears the previous raw output when a describe is retried and fails again', async () => {
    const { services } = fakeServices({ model: 'other' });
    const s1 = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') });
    expect(read(s1.runDir).items[0]!.raw).not.toBeNull();
    const again = fakeServices({ failDescribe: new Set(['a.png', 'b.jpg', 'c.webp']) });
    await resumeRun({ services: again.services, runDir: s1.runDir });
    expect(read(s1.runDir).items[0]).toMatchObject({ raw: null, finishReason: null, model: null, error: 'studio down' });
  });

  it('uses the stored config, not the current one', async () => {
    const { services } = fakeServices({ failRender: new Set(['a.png']) });
    const s1 = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') });
    const m = read(s1.runDir);
    m.config.renderSeed = 7;
    writeFileSync(join(s1.runDir, 'manifest.json'), JSON.stringify(m));
    const again = fakeServices();
    await resumeRun({ services: again.services, runDir: s1.runDir });
    expect(again.calls.render.map((r) => r.seed)).toEqual([7]);
  });

  it('reads manifests written before the run-level status fields existed', async () => {
    const dir = join(root, 'old');
    mkdirSync(dir);
    const updatedAt = '2026-12-14T14:11:18.979Z';
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, updatedAt, sourceDir: src, config, items: [{ filename: 'a.png', status: 'ok', image: 'a.png' }, { filename: 'b.png', status: 'error' }] }));
    const m = await readManifest(dir);
    // No pending items: the pass completed. finishedAt falls back to the last update.
    expect(m).toMatchObject({ status: 'complete', finishedAt: updatedAt, studio: null, pid: null, hostname: null });
    expect(m.items[0]).toMatchObject({ filename: 'a.png', status: 'ok', width: null, model: null, promptId: null });
  });

  it('infers "interrupted" for a legacy manifest with pending items', async () => {
    const dir = join(root, 'old-pending');
    mkdirSync(dir);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, sourceDir: src, config, items: [{ filename: 'a.png', status: 'ok', image: 'a.png' }, { filename: 'b.png', status: 'pending' }] }));
    expect(await readManifest(dir)).toMatchObject({ status: 'interrupted', finishedAt: null });
  });

  it('keeps an explicit running status and records the process running the pass', async () => {
    const { services } = fakeServices();
    const s1 = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs-pid') });
    const m = read(s1.runDir);
    expect(m).toMatchObject({ pid: process.pid, hostname: hostname() });
    m.status = 'running';
    writeFileSync(join(s1.runDir, 'manifest.json'), JSON.stringify(m));
    expect((await readManifest(s1.runDir)).status).toBe('running');
  });
});

describe('images', () => {
  it('lists only image files, sorted by code point, and reports the rest', async () => {
    writeFileSync(join(src, '.hidden.jpg'), '');
    mkdirSync(join(src, 'sub.jpg'));
    expect(await listImages(src)).toEqual({ images: ['a.png', 'b.jpg', 'c.webp'], skipped: ['notes.txt', 'sub.jpg'] });
  });

  it('applies EXIF orientation and downsizes to the long edge', async () => {
    // 200x100 stored, EXIF orientation 6 (rotate 90° CW) -> displayed 100x200
    const buf = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#fff' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const img = await prepareForModel(buf, 50);
    expect([img.width, img.height]).toEqual([25, 50]);
    expect(img.mime).toBe('image/png');
    const small = await prepareForModel(buf, 1024);
    expect([small.width, small.height]).toEqual([100, 200]); // never enlarged
    writeFileSync(join(root, 'rot.jpg'), buf);
    expect(await orientedSize(join(root, 'rot.jpg'))).toEqual({ width: 100, height: 200 });
  });
});
