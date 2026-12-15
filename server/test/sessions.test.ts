import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createMockRuns, type MockTree } from '../src/mock/mockRuns.ts';
import { type Approval, buildOutputs, type CommitResult, fileText, sessionName, type SessionSummary, type SessionView } from '../src/sessions.ts';
import { createApp } from '../src/web/app.ts';

const approval = (folder: string, run: string, filename: string, fragment: string, bucket: Approval['bucket'] = 'portrait'): Approval => ({
  key: `${folder}/${run}/${filename}`,
  folder,
  run,
  filename,
  bucket,
  fragment,
  approvedAt: '2026-12-14T00:00:00.000Z',
});

describe('session names', () => {
  it('are made file-name safe like run labels', () => {
    expect(sessionName('  my poses / v2 ')).toBe('my-poses-v2');
    expect(sessionName('poses.final_1')).toBe('poses.final_1');
  });
  it('must keep a letter or digit', () => {
    expect(() => sessionName('../..')).toThrow(/letter or digit/);
    expect(() => sessionName('')).toThrow(/letter or digit/);
  });
});

describe('buildOutputs', () => {
  it('sorts by folder, filename, run; drops exact duplicates (first kept); splits buckets', () => {
    const out = buildOutputs('s', [
      approval('b', '20261202-000000', 'a.jpg', 'B'),
      approval('a', '20261202-000000', 'z.jpg', 'Z2'),
      approval('a', '20261201-000000', 'z.jpg', 'Z1'),
      approval('a', '20261201-000000', 'y.jpg', 'Z1'),
      approval('a', '20261201-000000', 'x.jpg', 'L', 'landscape'),
    ]);
    expect(out).toEqual([
      { bucket: 'portrait', file: 's-portrait.txt', lines: ['Z1', 'Z2', 'B'], duplicates: 1 },
      { bucket: 'landscape', file: 's-landscape.txt', lines: ['L'], duplicates: 0 },
    ]);
  });
  it('writes LF lines with a trailing newline', () => {
    expect(fileText(['a', 'b'])).toBe('a\nb\n');
    expect(fileText([])).toBe('');
  });
});

describe('sessions API', () => {
  let tree: MockTree;
  let outputsDir: string;
  let server: Server;
  let base: string;

  beforeAll(async () => {
    tree = await createMockRuns(mkdtempSync(join(tmpdir(), 'vtw-sess-')), new Date('2026-12-14T12:00:00Z'));
    outputsDir = join(tree.root, 'outputs');
    let t = Date.parse('2026-12-15T00:00:00Z');
    server = createApp({ runsDir: tree.runsDir, outputsDir, now: () => new Date((t += 1000)) }).listen(0, '127.0.0.1');
    await new Promise((res) => server.once('listening', res));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server?.close();
    if (tree) rmSync(tree.root, { recursive: true, force: true });
  });

  beforeEach(() => rmSync(outputsDir, { recursive: true, force: true }));

  const call = async <T>(method: string, path: string, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as T };
  };
  const create = (name: string) => call<SessionView>('POST', '/api/sessions', { name });
  const approve = (s: string, folder: string, run: string, filename: string) => call<SessionView & { error?: string }>('POST', `/api/sessions/${s}/approve`, { folder, run, filename });
  const revert = (s: string, key: string) => call<SessionView>('POST', `/api/sessions/${s}/revert`, { key });
  const commit = (s: string) => call<CommitResult>('POST', `/api/sessions/${s}/commit`, {});
  const BASE = '20261201-090000-baseline';
  const LIVE = '20261203-110000-live';

  it('creates, lists and refuses duplicate sessions', async () => {
    const c = await create('My poses');
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ name: 'My-poses', approvals: [], committedAt: null, upToDate: false });
    expect(existsSync(join(outputsDir, 'sessions', 'My-poses.json'))).toBe(true);
    expect((await create('My poses')).status).toBe(409);
    expect((await create('///')).status).toBe(400);
    const list = await call<SessionSummary[]>('GET', '/api/sessions');
    expect(list.body.map((s) => [s.name, s.approvals])).toEqual([['My-poses', 0]]);
    expect((await call('GET', '/api/sessions/nope')).status).toBe(404);
    expect((await call('GET', '/api/sessions/..%2Fx')).status).toBe(404);
  });

  it('opens a session only by its exact name (no second spelling on a case-insensitive disk)', async () => {
    await create('foo');
    expect((await call('GET', '/api/sessions/FOO')).status).toBe(404);
    expect((await approve('FOO', 'mock-poses', BASE, 'arms-crossed.jpg')).status).toBe(404);
    expect((await commit('FOO')).status).toBe(404);
    expect((await create('FOO')).status).toBe(process.platform === 'darwin' ? 409 : 201);
    expect((await call('GET', '/api/sessions/foo')).status).toBe(200);
    expect(existsSync(join(outputsDir, 'FOO-portrait.txt'))).toBe(false);
  });

  it('approves finished items only, idempotently; revert removes', async () => {
    await create('s');
    const a = await approve('s', 'mock-poses', BASE, 'arms-crossed.jpg');
    expect(a.status).toBe(200);
    expect(a.body.approvals).toEqual([expect.objectContaining({ key: `mock-poses/${BASE}/arms-crossed.jpg`, bucket: 'portrait', runExists: true, fragment: expect.stringMatching(/^The figure stands/) })]);
    expect((await approve('s', 'mock-poses', BASE, 'arms-crossed.jpg')).body.approvals).toHaveLength(1);

    expect((await approve('s', 'mock-poses', BASE, 'kneeling.png')).status).toBe(409); // describe error
    expect((await approve('s', 'mock-poses', BASE, 'sitting-wide.webp')).status).toBe(409); // render error
    expect((await approve('s', 'mock-poses', LIVE, 'rotated-exif.jpg')).status).toBe(409); // pending in a running run
    expect((await approve('s', 'mock-poses', BASE, 'nope.jpg')).status).toBe(404);
    expect((await approve('s', 'mock-poses', '..', 'x')).status).toBe(400);
    expect((await approve('nope', 'mock-poses', BASE, 'arms-crossed.jpg')).status).toBe(404);

    // A completed item of a run still in progress can be approved.
    expect((await approve('s', 'mock-poses', LIVE, 'kneeling.png')).status).toBe(200);

    const r = await revert('s', `mock-poses/${BASE}/arms-crossed.jpg`);
    expect(r.body.approvals.map((x) => x.key)).toEqual([`mock-poses/${LIVE}/kneeling.png`]);
    expect((await revert('s', 'not/there/x')).status).toBe(200);
  });

  it('refuses to approve an item whose render was deleted', async () => {
    await create('s');
    const png = join(tree.runsDir, 'mock-poses', BASE, 'stretching.png');
    const saved = readFileSync(png);
    unlinkSync(png);
    try {
      const res = await approve('s', 'mock-poses', BASE, 'stretching.jpg');
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/missing/);
    } finally {
      writeFileSync(png, saved);
    }
  });

  it('serialises concurrent approvals (none lost)', async () => {
    await create('s');
    const files = ['arms-crossed.jpg', 'hands-on-hips.jpg', 'rotated-exif.jpg', 'stretching.jpg'];
    await Promise.all(files.map((f) => approve('s', 'mock-poses', BASE, f)));
    const s = await call<SessionView>('GET', '/api/sessions/s');
    expect(s.body.approvals).toHaveLength(4);
  });

  it('commits the file pair: sorted, deduplicated, empty bucket gets no file', async () => {
    await create('s');
    // Same fragment in two runs (the mock reuses fragments per filename): one line.
    await approve('s', 'mock-poses', LIVE, 'arms-crossed.jpg');
    await approve('s', 'mock-poses', BASE, 'arms-crossed.jpg');
    await approve('s', 'mock-poses', BASE, 'hands-on-hips.jpg');
    const before = await call<SessionView>('GET', '/api/sessions/s');
    expect(before.body.upToDate).toBe(false);
    expect(before.body.outputs[0]).toMatchObject({ bucket: 'portrait', duplicates: 1, upToDate: false });

    const c = await commit('s');
    expect(c.status).toBe(200);
    expect(c.body.dropped).toBe(0);
    expect(c.body.written).toEqual([join(outputsDir, 's-portrait.txt')]);
    const lines = readFileSync(join(outputsDir, 's-portrait.txt'), 'utf8').split('\n');
    expect(lines).toHaveLength(3); // two fragments + trailing newline
    expect(lines[0]).toMatch(/^The figure stands/);
    expect(lines[1]).toMatch(/^Standing with feet/);
    expect(existsSync(join(outputsDir, 's-landscape.txt'))).toBe(false);
    expect(c.body.session).toMatchObject({ upToDate: true, committedAt: expect.any(String) });

    // A change after the commit shows as not up to date; hand-editing the file does too.
    await revert('s', `mock-poses/${LIVE}/arms-crossed.jpg`);
    expect((await call<SessionView>('GET', '/api/sessions/s')).body.upToDate).toBe(true); // duplicate: same lines
    writeFileSync(join(outputsDir, 's-portrait.txt'), 'edited\n');
    expect((await call<SessionView>('GET', '/api/sessions/s')).body.upToDate).toBe(false);
  });

  it('re-commit with an emptied bucket deletes its old file', async () => {
    await create('s');
    await approve('s', 'mock-poses', BASE, 'arms-crossed.jpg');
    await commit('s');
    await revert('s', `mock-poses/${BASE}/arms-crossed.jpg`);
    const c = await commit('s');
    expect(c.body.removed).toEqual([join(outputsDir, 's-portrait.txt')]);
    expect(existsSync(join(outputsDir, 's-portrait.txt'))).toBe(false);
    expect(c.body.session.upToDate).toBe(true);
  });

  it('drops approvals from deleted runs at commit, flagging them before', async () => {
    const extra = join(tree.runsDir, 'mock-poses', '20261205-000000-temp');
    mkdirSync(extra);
    const src = join(tree.runsDir, 'mock-poses', BASE);
    writeFileSync(join(extra, 'manifest.json'), readFileSync(join(src, 'manifest.json')));
    writeFileSync(join(extra, 'arms-crossed.png'), readFileSync(join(src, 'arms-crossed.png')));
    await create('s');
    await approve('s', 'mock-poses', '20261205-000000-temp', 'arms-crossed.jpg');
    await approve('s', 'mock-poses', BASE, 'hands-on-hips.jpg');
    rmSync(extra, { recursive: true });

    const v = await call<SessionView>('GET', '/api/sessions/s');
    expect(v.body.dropped).toBe(1);
    expect(v.body.approvals.find((a) => a.run === '20261205-000000-temp')?.runExists).toBe(false);
    expect(v.body.outputs[0]!.lines).toHaveLength(1);

    const c = await commit('s');
    expect(c.body.dropped).toBe(1);
    expect(c.body.session.approvals.map((a) => a.filename)).toEqual(['hands-on-hips.jpg']);
    const stored = JSON.parse(readFileSync(join(outputsDir, 'sessions', 's.json'), 'utf8')) as { approvals: unknown[] };
    expect(stored.approvals).toHaveLength(1);
  });

  it('requires JSON for writes', async () => {
    await create('s');
    const res = await fetch(`${base}/api/sessions/s/commit`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' });
    expect(res.status).toBe(415);
  });
});
