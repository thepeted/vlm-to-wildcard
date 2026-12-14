import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveConfig } from '../src/config.ts';
import { listImages, prepareForModel } from '../src/images.ts';
import type { Manifest } from '../src/manifest.ts';
import { type ProgressEvent, resumeRun, startRun } from '../src/pipeline.ts';
import type { Services } from '../src/services.ts';

const config = resolveConfig(
  { promptTemplate: 'Start.\n\n{{fragment}}\n\nEnd.', model: 'm', instruction: 'Describe.', temperature: 0.2, max_tokens: 50, renderSeed: 42 },
  '/',
);
const PNG = Buffer.from('89504e470d0a1a0a', 'hex');

function fakeServices(opts: { failDescribe?: Set<string>; failRender?: Set<string>; preflightError?: string } = {}) {
  const calls = { describe: [] as string[], render: [] as { prompt: string; seed: number }[] };
  const services: Services = {
    async preflight() {
      if (opts.preflightError) throw new Error(opts.preflightError);
      return ['fake ready'];
    },
    async describe(path) {
      const name = path.split('/').pop()!;
      calls.describe.push(name);
      if (opts.failDescribe?.has(name)) throw new Error('studio down');
      return { raw: `  Pose of\n${name}.\n`, finishReason: 'stop' };
    },
    async render(prompt, seed) {
      calls.render.push({ prompt, seed });
      if ([...(opts.failRender ?? [])].some((n) => prompt.includes(n))) throw new Error('ComfyUI failed: OOM');
      return PNG;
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
    expect(s.ok).toBe(3);
    expect(calls.describe).toEqual(['a.png', 'b.jpg', 'c.webp']);
    expect(calls.render.every((r) => r.seed === 42)).toBe(true);
    const m = read(s.runDir);
    expect(m.sourceDir).toBe(src);
    expect(m.label).toBe('x y');
    expect(m.config.promptTemplateText).toContain('{{fragment}}');
    const a = m.items[0]!;
    expect(a).toMatchObject({ filename: 'a.png', bucket: 'portrait', status: 'ok', raw: '  Pose of\na.png.\n', fragment: 'Pose of a.png.', image: 'a.png', error: null });
    expect(a.prompt).toBe('Start.\n\nPose of a.png.\n\nEnd.');
    for (const i of m.items) expect(existsSync(join(s.runDir, i.image!))).toBe(true);
    expect(events.filter((e) => e.type === 'item-done')).toHaveLength(3);
  });

  it('records per-item errors and carries on', async () => {
    const { services } = fakeServices({ failDescribe: new Set(['b.jpg']), failRender: new Set(['c.webp']) });
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') });
    expect(s.ok).toBe(1);
    expect(s.errors.map((e) => e.filename)).toEqual(['b.jpg', 'c.webp']);
    const m = read(s.runDir);
    expect(m.items[1]).toMatchObject({ status: 'error', errorStage: 'describe', error: 'studio down', fragment: null, image: null });
    expect(m.items[2]).toMatchObject({ status: 'error', errorStage: 'render', error: 'ComfyUI failed: OOM', fragment: 'Pose of c.webp.' });
  });

  it('fails before creating a run folder when a service is unavailable', async () => {
    const { services } = fakeServices({ preflightError: 'ComfyUI unavailable: cannot reach' });
    await expect(startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs') })).rejects.toThrow(/ComfyUI unavailable/);
    expect(existsSync(join(root, 'runs'))).toBe(false);
  });

  it('fails on an empty or missing folder', async () => {
    const { services } = fakeServices();
    mkdirSync(join(root, 'empty'));
    await expect(startRun({ services, sourceDir: join(root, 'empty'), config, runsRoot: root })).rejects.toThrow(/no images/);
    await expect(startRun({ services, sourceDir: join(root, 'nope'), config, runsRoot: root })).rejects.toThrow(/not found/);
  });

  it('stops after the current item when aborted', async () => {
    const { services } = fakeServices();
    const ac = new AbortController();
    const s = await startRun({ services, sourceDir: src, config, runsRoot: join(root, 'runs'), signal: ac.signal, onProgress: (e) => e.type === 'item-done' && ac.abort() });
    expect(s.processed).toBe(1);
    expect(read(s.runDir).items.map((i) => i.status)).toEqual(['ok', 'pending', 'pending']);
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
});

describe('images', () => {
  it('lists only image files, sorted by code point', async () => {
    writeFileSync(join(src, '.hidden.jpg'), '');
    expect(await listImages(src)).toEqual(['a.png', 'b.jpg', 'c.webp']);
  });

  it('applies EXIF orientation and downsizes to the long edge', async () => {
    // 200x100 stored, EXIF orientation 6 (rotate 90° CW) -> displayed 100x200
    const buf = await sharp({ create: { width: 200, height: 100, channels: 3, background: '#fff' } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const img = await prepareForModel(buf, 50);
    expect([img.width, img.height]).toEqual([25, 50]);
    expect(img.mime).toBe('image/png');
    const small = await prepareForModel(buf, 1024);
    expect([small.width, small.height]).toEqual([100, 200]); // never enlarged
  });
});
