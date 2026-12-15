import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMockRuns, MOCK_MARKER, MOCK_SOURCES, type MockTree } from '../src/mock/mockRuns.ts';
import { createApp } from '../src/web/app.ts';
import { isStale, type Liveness, STALE_MS, type FolderInfo, type RunDetail, type RunInfo } from '../src/web/runs.ts';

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
  server = createApp({ runsDir: tree.runsDir, outputsDir: join(tree.root, 'outputs'), liveness: { now: () => NOW.getTime() + 60_000 } }).listen(0, '127.0.0.1');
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
  return raw('GET', path, headers).then((r) => r.status);
}

function raw(method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(`${base}/`, { method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(body);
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

  it('flags a running run without a process record as stale only after STALE_MS', async () => {
    const at = async (mins: number) => {
      const s = createApp({ runsDir: tree.runsDir, outputsDir: join(tree.root, 'outputs'), liveness: { now: () => NOW.getTime() + mins * 60_000 } }).listen(0, '127.0.0.1');
      await new Promise((res) => s.once('listening', res));
      const res = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/api/runs/mock-poses/20261203-110000-live`);
      s.close();
      return ((await res.json()) as RunDetail).stale;
    };
    expect(await at(20)).toBe(false); // one slow item is not a dead run
    expect(await at(STALE_MS / 60_000 + 1)).toBe(true);
  });

  it('404s for an unknown folder or run', async () => {
    expect((await getJson('/api/folders/nope/runs')).status).toBe(404);
    expect((await getJson('/api/runs/mock-poses/nope')).status).toBe(404);
  });

  it('returns 200 and an empty list when the runs folder does not exist', async () => {
    const s = createApp({ runsDir: join(tree.root, 'missing'), outputsDir: join(tree.root, 'outputs') }).listen(0, '127.0.0.1');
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

describe('errors and caching', () => {
  const runUrl = `/api/runs/mock-poses/20261201-090000-baseline`;

  it('does not cache failed image responses, even for versioned URLs', async () => {
    const res = await fetch(`${base}${runUrl}/image/kneeling.png?size=thumb&v=abc`);
    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBeNull();
    const full = await fetch(`${base}${runUrl}/source/nope.jpg?size=full&v=abc`);
    expect(full.status).toBe(404);
    expect(full.headers.get('cache-control')).toBeNull();
  });

  it('answers 422 for an image sharp cannot decode, without caching it', async () => {
    const src = join(tree.root, 'corrupt-src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, 'arms-crossed.jpg'), 'definitely not a jpeg');
    const dir = join(tree.runsDir, 'corrupt', '20260101-000000');
    mkdirSync(dir, { recursive: true });
    const m = JSON.parse(readFileSync(join(tree.runs.complete, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, sourceDir: src }));
    const res = await fetch(`${base}/api/runs/corrupt/20260101-000000/source/arms-crossed.jpg?size=view&v=x`);
    expect(res.status).toBe(422);
    expect(res.headers.get('cache-control')).toBeNull();
    expect(((await res.json()) as { error: string }).error).toMatch(/cannot decode/);
    rmSync(join(tree.runsDir, 'corrupt'), { recursive: true });
  });

  it('maps malformed %-encoding to 400', async () => {
    expect(await rawGet('/api/runs/%E0%A4%A/x')).toBe(400);
  });

  it('rejects requests whose Host is not this server by a loopback name (DNS rebinding)', async () => {
    const port = (server.address() as AddressInfo).port;
    expect(await rawGet('/api/folders', { Host: 'evil.example:' + port })).toBe(403);
    expect(await rawGet('/api/folders', { Host: `127.0.0.1:${port + 1}` })).toBe(403);
    expect(await rawGet('/api/folders', { Host: '127.0.0.1' })).toBe(403);
    expect(await rawGet('/api/folders', { Host: `localhost:${port}` })).toBe(200);
  });

  it('requires application/json for requests that change state', async () => {
    expect((await raw('POST', '/api/folders', { 'Content-Type': 'text/plain' }, 'x')).status).toBe(415);
    expect((await raw('POST', '/api/folders', { 'Content-Type': 'application/x-www-form-urlencoded' }, 'a=b')).status).toBe(415);
    // JSON gets through to routing (no POST routes yet), and bad JSON is a 400 not a 500.
    expect((await raw('POST', '/api/folders', { 'Content-Type': 'application/json' }, '{}')).status).toBe(404);
    expect((await raw('POST', '/api/folders', { 'Content-Type': 'application/json' }, '{bad')).status).toBe(400);
  });
});

describe('isStale', () => {
  const base: Liveness = { now: () => Date.parse('2026-12-14T12:00:00Z'), hostname: 'this-mac', pidAlive: () => true };
  const m = { status: 'running' as const, updatedAt: '2026-12-14T10:00:00Z', pid: 123, hostname: 'this-mac' };

  it('trusts the pid on the same machine, however old the last update', () => {
    expect(isStale(m, base)).toBe(false);
    expect(isStale(m, { ...base, pidAlive: () => false })).toBe(true);
  });

  it('falls back to the update time for another machine or no pid', () => {
    expect(isStale({ ...m, hostname: 'windows' }, base)).toBe(true);
    expect(isStale({ ...m, pid: null, updatedAt: '2026-12-14T11:50:00Z' }, base)).toBe(false);
  });

  it('is never stale unless running', () => {
    expect(isStale({ ...m, status: 'complete' }, { ...base, pidAlive: () => false })).toBe(false);
  });
});

describe('mock tree generator', () => {
  it('refuses to replace a non-empty folder that is not a mock tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vtw-notmock-'));
    writeFileSync(join(dir, 'precious.txt'), 'keep me');
    await expect(createMockRuns(dir)).rejects.toThrow(/refusing/);
    expect(existsSync(join(dir, 'precious.txt'))).toBe(true);
    rmSync(dir, { recursive: true });
  });

  it('marks its tree so it can be regenerated', () => {
    expect(existsSync(join(tree.root, MOCK_MARKER))).toBe(true);
  });
});

describe('pidAlive', () => {
  it('is true for this process and false for a pid that does not exist', async () => {
    const { pidAlive } = await import('../src/web/runs.ts');
    expect(pidAlive(process.pid)).toBe(true);
    const { spawnSync } = await import('node:child_process');
    const child = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' });
    expect(pidAlive(Number(child.stdout.trim()))).toBe(false);
  });
});
