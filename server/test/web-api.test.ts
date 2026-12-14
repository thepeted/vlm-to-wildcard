import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockRuns, MOCK_SOURCES, type MockTree } from '../src/mock/mockRuns.ts';
import { createApp } from '../src/web/app.ts';
import type { FolderInfo, RunDetail, RunInfo } from '../src/web/runs.ts';

let tree: MockTree;
let server: Server;
let base: string;
const NOW = new Date('2026-12-14T12:00:00Z');

beforeAll(async () => {
  tree = await createMockRuns(mkdtempSync(join(tmpdir(), 'vtw-web-')), NOW);
  // A run folder with an unreadable manifest, and a stray file at the top level.
  mkdirSync(join(tree.runsDir, 'mock-poses', '20261204-000000-broken'));
  writeFileSync(join(tree.runsDir, 'mock-poses', '20261204-000000-broken', 'manifest.json'), '{nope');
  writeFileSync(join(tree.runsDir, 'stray.txt'), 'x');
  server = createApp({ runsDir: tree.runsDir, now: () => NOW.getTime() + 60_000 }).listen(0, '127.0.0.1');
  await new Promise((res) => server.once('listening', res));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
  if (tree) rmSync(tree.root, { recursive: true, force: true });
});

const getJson = async <T>(path: string) => {
  const res = await fetch(base + path);
  return { status: res.status, body: (await res.json()) as T };
};

/** Raw request, so `..` and odd encodings reach the server exactly as written. */
function rawGet(path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/`, { path, headers }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

describe('folders and runs', () => {
  it('lists input folders with run counts', async () => {
    const { status, body } = await getJson<FolderInfo[]>('/api/folders');
    expect(status).toBe(200);
    expect(body.map((f) => [f.name, f.runs])).toEqual([
      ['mock-moved', 1],
      ['mock-poses', 4],
    ]);
    expect(body[1]!.sourceDir).toBe(tree.sourceDir);
  });

  it('lists runs newest first with status, counts, model; broken manifests reported', async () => {
    const { body } = await getJson<(RunInfo | { run: string; error: string })[]>('/api/folders/mock-poses/runs');
    expect(body.map((r) => r.run)).toEqual(['20261204-000000-broken', '20261203-110000-live', '20261202-100000', '20261201-090000-baseline']);
    expect(body[0]).toMatchObject({ error: expect.any(String) });
    const [, live, interrupted, baseline] = body as RunInfo[];
    expect(live).toMatchObject({ id: 'mock-poses/20261203-110000-live', status: 'running', stale: false, label: 'live', model: 'mock/qwen-vl-mock-GGUF', counts: { total: 6, ok: 3, error: 0, pending: 3 } });
    expect(interrupted).toMatchObject({ status: 'interrupted', counts: { ok: 2, pending: 4 } });
    expect(baseline).toMatchObject({ status: 'complete', sourceAvailable: true, counts: { total: 6, ok: 4, error: 2, pending: 0 } });
  });

  it('flags a running run as stale when its manifest has not changed for a while', async () => {
    const app = createApp({ runsDir: tree.runsDir, now: () => NOW.getTime() + 60 * 60_000 });
    const s = app.listen(0, '127.0.0.1');
    await new Promise((res) => s.once('listening', res));
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/runs/mock-poses/20261203-110000-live`);
    expect(((await res.json()) as RunDetail).stale).toBe(true);
    s.close();
  });

  it('404s for an unknown folder or run', async () => {
    expect((await getJson('/api/folders/nope/runs')).status).toBe(404);
    expect((await getJson('/api/runs/mock-poses/nope')).status).toBe(404);
  });

  it('returns 200 and an empty list when the runs folder does not exist', async () => {
    const s = createApp({ runsDir: join(tree.root, 'missing') }).listen(0, '127.0.0.1');
    await new Promise((res) => s.once('listening', res));
    const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/folders`);
    expect(await res.json()).toEqual([]);
    s.close();
  });
});

describe('run detail', () => {
  it('returns config, items with keys, file versions and errors', async () => {
    const { status, body } = await getJson<RunDetail>('/api/runs/mock-poses/20261201-090000-baseline');
    expect(status).toBe(200);
    expect(body.config.instruction).toMatch(/pose/);
    expect(body.config.renderSeed).toBe(42);
    expect(body.items).toHaveLength(MOCK_SOURCES.length);
    const ok = body.items[0]!;
    expect(ok).toMatchObject({ key: 'mock-poses/20261201-090000-baseline/arms-crossed.jpg', status: 'ok', image: 'arms-crossed.png' });
    expect(ok.sourceVersion).toEqual(expect.any(String));
    expect(ok.imageVersion).toEqual(expect.any(String));
    const describeErr = body.items[2]!;
    expect(describeErr).toMatchObject({ status: 'error', errorStage: 'describe', fragment: null, imageVersion: null });
    expect(describeErr.error).toMatch(/500/);
    const renderErr = body.items[4]!;
    expect(renderErr).toMatchObject({ status: 'error', errorStage: 'render', imageVersion: null });
    expect(renderErr.fragment).toBeTruthy();
    expect(body.items[5]!.finishReason).toBe('length');
  });

  it('reports a missing source folder without failing', async () => {
    const { status, body } = await getJson<RunDetail>('/api/runs/mock-moved/20261130-080000');
    expect(status).toBe(200);
    expect(body.sourceAvailable).toBe(false);
    expect(body.items.every((i) => i.sourceVersion === null && i.imageVersion !== null)).toBe(true);
    expect((await fetch(`${base}/api/runs/mock-moved/20261130-080000/source/arms-crossed.jpg`)).status).toBe(404);
    expect((await fetch(`${base}/api/runs/mock-moved/20261130-080000/image/arms-crossed.jpg?size=thumb`)).status).toBe(200);
  });
});

describe('image serving', () => {
  const runUrl = `/api/runs/mock-poses/20261201-090000-baseline`;

  it('serves an EXIF-rotated, downscaled JPEG preview of the source', async () => {
    const res = await fetch(`${base}${runUrl}/source/rotated-exif.jpg?size=thumb`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/image\/jpeg/);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    const md = await sharp(Buffer.from(await res.arrayBuffer())).metadata();
    // Displayed 700x1050 (stored 1050x700 + orientation 6) -> thumb long edge 320, portrait.
    expect([md.width, md.height]).toEqual([213, 320]);
  });

  it('serves view previews at 1024 long edge and the original for size=full', async () => {
    const view = await sharp(Buffer.from(await (await fetch(`${base}${runUrl}/image/arms-crossed.jpg`)).arrayBuffer())).metadata();
    expect(Math.max(view.width!, view.height!)).toBe(1024);
    const full = await fetch(`${base}${runUrl}/image/arms-crossed.jpg?size=full`);
    expect(full.headers.get('content-type')).toMatch(/image\/png/);
    expect((await sharp(Buffer.from(await full.arrayBuffer())).metadata()).height).toBe(1216);
  });

  it('marks versioned URLs immutable and answers 304 for a matching ETag', async () => {
    const res = await fetch(`${base}${runUrl}/image/arms-crossed.jpg?size=thumb&v=abc`);
    expect(res.headers.get('cache-control')).toMatch(/immutable/);
    const etag = res.headers.get('etag')!;
    // Not fetch(): with If-None-Match it also sends Cache-Control: no-cache, which forces a 200.
    expect(await rawGet(`${runUrl}/image/arms-crossed.jpg?size=thumb&v=abc`, { 'If-None-Match': etag })).toBe(304);
  });

  it('404s for items without an image, unknown items and unknown kinds', async () => {
    expect((await fetch(`${base}${runUrl}/image/kneeling.png`)).status).toBe(404); // describe error
    expect((await fetch(`${base}${runUrl}/image/sitting-wide.webp`)).status).toBe(404); // render error
    expect((await fetch(`${base}${runUrl}/source/not-in-manifest.jpg`)).status).toBe(404);
    expect((await fetch(`${base}${runUrl}/manifest/arms-crossed.jpg`)).status).toBe(404);
    expect((await fetch(`${base}${runUrl}/image/arms-crossed.jpg?size=huge`)).status).toBe(400);
  });

  it('only serves files referenced by the manifest (not the manifest itself or other files)', async () => {
    expect((await fetch(`${base}${runUrl}/image/manifest.json`)).status).toBe(404);
    expect((await fetch(`${base}${runUrl}/source/arms-crossed.png`)).status).toBe(404);
  });

  it('rejects path traversal in folder, run and filename', async () => {
    const attempts = [
      '/api/runs/..%2F..%2Fetc/passwd/source/x.jpg',
      '/api/runs/%2E%2E/mock-poses/source/x.jpg',
      '/api/runs/mock-poses/..%2F..%2F..%2Fetc/image/passwd',
      `${runUrl}/source/..%2F..%2F..%2Fruns%2Fmock-poses%2F20261201-090000-baseline%2Fmanifest.json`,
      `${runUrl}/image/..%2Fmanifest.json`,
      '/api/folders/..%2F..%2F/runs',
      '/api/folders/%2E%2E/runs',
    ];
    for (const p of attempts) {
      const status = await rawGet(p);
      expect([400, 404], p).toContain(status);
    }
    expect(await rawGet('/api/runs/../../etc/passwd')).toBe(404);
  });

  it('does not serve a source the manifest names with a path in it', async () => {
    const dir = join(tree.runsDir, 'evil', '20260101-000000');
    mkdirSync(dir, { recursive: true });
    const m = JSON.parse(JSON.stringify(await (await fetch(`${base}${runUrl}`)).json()));
    m.version = 1;
    m.items = [{ ...m.items[0], filename: '../runs/mock-poses/20261201-090000-baseline/arms-crossed.png', image: '../../mock-poses/20261201-090000-baseline/arms-crossed.png' }];
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    const enc = encodeURIComponent(m.items[0].filename);
    expect(await rawGet(`/api/runs/evil/20260101-000000/source/${enc}`)).toBe(404);
    expect(await rawGet(`/api/runs/evil/20260101-000000/image/${enc}`)).toBe(404);
    const detail = (await getJson<RunDetail>('/api/runs/evil/20260101-000000')).body;
    expect(detail.items[0]).toMatchObject({ sourceVersion: null, imageVersion: null });
    rmSync(join(tree.runsDir, 'evil'), { recursive: true });
  });
});
