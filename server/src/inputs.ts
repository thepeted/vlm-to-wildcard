import { existsSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { ROOT } from './env.ts';

/** Conventional home of input folders (SPEC §3). */
export const DATASETS_DIR = join(ROOT, 'datasets');

export class InputFolderError extends Error {}

/**
 * Resolve an input-folder argument: the path itself (relative to `cwd`) when it exists, otherwise
 * `<datasets>/<arg>`. Throws InputFolderError naming both locations tried when neither exists.
 */
export function resolveInputFolder(arg: string, cwd: string, datasetsDir = DATASETS_DIR): string {
  const direct = resolve(cwd, arg);
  if (existsSync(direct)) return direct;
  const tried = [direct];
  if (!isAbsolute(arg)) {
    const inDatasets = resolve(datasetsDir, arg);
    if (existsSync(inDatasets)) return inDatasets;
    tried.push(inDatasets);
  }
  throw new InputFolderError(`input folder "${arg}" not found; tried:\n  ${tried.join('\n  ')}`);
}
