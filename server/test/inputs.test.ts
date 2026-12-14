import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveInputFolder } from '../src/inputs.ts';

describe('resolveInputFolder', () => {
  const base = mkdtempSync(join(tmpdir(), 'vtw-inputs-'));
  const cwd = join(base, 'cwd');
  const datasets = join(base, 'datasets');
  mkdirSync(join(cwd, 'here'), { recursive: true });
  mkdirSync(join(datasets, 'stock-pose'), { recursive: true });
  mkdirSync(join(datasets, 'here'), { recursive: true });

  it('uses the path when it exists relative to cwd', () => {
    expect(resolveInputFolder('here', cwd, datasets)).toBe(join(cwd, 'here'));
  });

  it('uses an absolute path as is', () => {
    expect(resolveInputFolder(join(datasets, 'stock-pose'), '/', datasets)).toBe(join(datasets, 'stock-pose'));
  });

  it('falls back to datasets/<arg>', () => {
    expect(resolveInputFolder('stock-pose', cwd, datasets)).toBe(join(datasets, 'stock-pose'));
  });

  it('lists both locations when neither exists', () => {
    expect(() => resolveInputFolder('nope', cwd, datasets)).toThrow(new RegExp(`${join(cwd, 'nope')}[\\s\\S]*${join(datasets, 'nope')}`));
  });

  it('lists only the path for a missing absolute path', () => {
    expect(() => resolveInputFolder('/no/such/dir', cwd, datasets)).toThrow(/tried:\n {2}\/no\/such\/dir$/);
  });
});
