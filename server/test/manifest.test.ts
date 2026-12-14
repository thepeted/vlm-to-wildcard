import { describe, expect, it } from 'vitest';
import { imageNames, type Manifest, pendingItem, planResume, runDirFor, sanitizeLabel, timestamp } from '../src/manifest.ts';

describe('run folder naming', () => {
  const d = new Date(2026, 11, 4, 9, 5, 7); // local time
  it('formats YYYYMMDD-HHMMSS', () => {
    expect(timestamp(d)).toBe('20261204-090507');
  });
  it('builds runs/<folder>/<stamp>[-label]', () => {
    expect(runDirFor('/r', '/data/stock-pose', d)).toBe('/r/stock-pose/20261204-090507');
    expect(runDirFor('/r', '/data/stock-pose/', d, 'temp 0.7!')).toBe('/r/stock-pose/20261204-090507-temp-0.7');
    expect(runDirFor('/r', '/data/stock-pose', d, '  ')).toBe('/r/stock-pose/20261204-090507');
  });
  it('sanitises labels', () => {
    expect(sanitizeLabel('../evil/x')).toBe('evil-x');
    expect(sanitizeLabel('ok_label-1.2')).toBe('ok_label-1.2');
  });
});

describe('imageNames', () => {
  it('uses <stem>.png, falling back to <filename>.png on a stem clash', () => {
    const m = imageNames(['a.jpg', 'A.png', 'b.webp']);
    expect(m.get('a.jpg')).toBe('a.jpg.png');
    expect(m.get('A.png')).toBe('A.png.png');
    expect(m.get('b.webp')).toBe('b.png');
  });
  it('throws when two sources still map to the same name (case-insensitively)', () => {
    expect(() => imageNames(['a.jpg', 'a.png', 'a.jpg.png'])).toThrow(/"a.jpg" and "a.jpg.png" would both render to a.jpg.png/);
    expect(() => imageNames(['X.jpg', 'x.png.png', 'x.png'])).toThrow(/would both render/);
  });
});

describe('planResume', () => {
  const item = (filename: string, patch: Partial<ReturnType<typeof pendingItem>> = {}) => ({ ...pendingItem(filename), ...patch });
  const manifest = (items: ReturnType<typeof pendingItem>[]) => ({ items }) as unknown as Manifest;

  it('selects pending, errored, ok-without-png and new files; keeps order by filename', () => {
    const m = manifest([
      item('a.jpg', { status: 'ok', image: 'a.png' }),
      item('b.jpg', { status: 'error', error: 'boom' }),
      item('c.jpg', { status: 'ok', image: 'c.png' }),
      item('d.jpg'),
    ]);
    const pngs = new Set(['a.png']); // c.png deleted by the user
    const { items, todo } = planResume(m, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'aa.jpg'], (n) => pngs.has(n));
    expect(todo).toEqual(['aa.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    expect(items.map((i) => i.filename)).toEqual(['a.jpg', 'aa.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
  });

  it('keeps entries whose source file is gone but does not retry them', () => {
    const m = manifest([item('gone.jpg', { status: 'error' }), item('x.jpg', { status: 'ok', image: 'x.png' })]);
    const { items, todo } = planResume(m, ['x.jpg'], () => true);
    expect(todo).toEqual([]);
    expect(items).toHaveLength(2);
  });
});
