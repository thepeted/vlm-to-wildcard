import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

export const PLACEHOLDER = '{{fragment}}';

/** A run configuration as written in configs/*.json (SPEC §3). */
export interface RunConfig {
  /** Inline template text, or a path to a .txt file (relative paths resolve against the config file's folder). */
  promptTemplate: string;
  model: string;
  systemPrompt?: string;
  instruction: string;
  temperature: number;
  top_p?: number;
  top_k?: number;
  max_tokens: number;
  seed?: number;
  renderSeed: number;
  label?: string;
}

/** A run configuration with the template text resolved; this is what a run uses and the manifest stores. */
export interface ResolvedConfig extends RunConfig {
  /** Where the template came from: "inline" or the absolute .txt path. */
  promptTemplateSource: string;
  /** The template text with exactly one {{fragment}}. */
  promptTemplateText: string;
}

export class ConfigError extends Error {}

const KNOWN = new Set(['promptTemplate', 'model', 'systemPrompt', 'instruction', 'temperature', 'top_p', 'top_k', 'max_tokens', 'seed', 'renderSeed', 'label']);

/** A template value is a file path when it is a single line ending in .txt. */
export function isTemplatePath(value: string): boolean {
  return !value.includes('\n') && !value.includes(PLACEHOLDER) && /\.txt$/i.test(value.trim());
}

export function countPlaceholders(template: string): number {
  return template.split(PLACEHOLDER).length - 1;
}

/** Validate shape and fill defaults. Throws ConfigError listing every problem found. */
export function validateConfig(input: unknown, where = 'config'): RunConfig {
  const errors: string[] = [];
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ConfigError(`${where}: must be a JSON object`);
  const c = input as Record<string, unknown>;
  for (const key of Object.keys(c)) if (!KNOWN.has(key)) errors.push(`unknown field "${key}"`);

  const reqString = (k: string) => {
    if (typeof c[k] !== 'string' || !(c[k] as string).trim()) errors.push(`"${k}" is required (non-empty string)`);
  };
  const optString = (k: string) => {
    if (c[k] !== undefined && typeof c[k] !== 'string') errors.push(`"${k}" must be a string`);
  };
  const number = (k: string, opts: { required?: boolean; int?: boolean; min?: number; max?: number }) => {
    const v = c[k];
    if (v === undefined) {
      if (opts.required) errors.push(`"${k}" is required (number)`);
      return;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) return void errors.push(`"${k}" must be a number`);
    if (opts.int && !Number.isSafeInteger(v)) errors.push(`"${k}" must be an integer`);
    if (opts.min !== undefined && v < opts.min) errors.push(`"${k}" must be >= ${opts.min}`);
    if (opts.max !== undefined && v > opts.max) errors.push(`"${k}" must be <= ${opts.max}`);
  };

  reqString('promptTemplate');
  reqString('model');
  reqString('instruction');
  optString('systemPrompt');
  optString('label');
  number('temperature', { required: true, min: 0, max: 2 });
  number('top_p', { min: 0, max: 1 });
  number('top_k', { int: true, min: 0 });
  number('max_tokens', { required: true, int: true, min: 1 });
  number('seed', { int: true });
  number('renderSeed', { int: true, min: 0 });
  if (typeof c.promptTemplate === 'string' && !isTemplatePath(c.promptTemplate)) {
    const before = errors.length;
    checkPlaceholder(c.promptTemplate, errors);
    if (errors.length > before && looksLikePath(c.promptTemplate)) {
      errors[errors.length - 1] += ` (if "${c.promptTemplate}" is meant as a template file, the path must end in .txt)`;
    }
  }

  if (errors.length) throw new ConfigError(`${where}: ${errors.join('; ')}`);
  return { ...(c as unknown as RunConfig), renderSeed: (c.renderSeed as number | undefined) ?? 42 };
}

/** A single line with no placeholder and no spaces, e.g. "prompts/pose.md": probably a mistyped path. */
const looksLikePath = (v: string) => !v.includes('\n') && !v.includes(PLACEHOLDER) && !/\s/.test(v.trim()) && /[/.]/.test(v);

function checkPlaceholder(text: string, errors: string[]): void {
  const n = countPlaceholders(text);
  if (n !== 1) errors.push(`promptTemplate must contain ${PLACEHOLDER} exactly once (found ${n})`);
}

/**
 * Validate a config and resolve its template text. A template path is resolved relative to
 * `baseDir` (the config file's folder) unless absolute.
 */
export function resolveConfig(input: unknown, baseDir: string, where = 'config', readText = (p: string) => readFileSync(p, 'utf8')): ResolvedConfig {
  const cfg = validateConfig(input, where);
  let text = cfg.promptTemplate;
  let source = 'inline';
  if (isTemplatePath(cfg.promptTemplate)) {
    source = isAbsolute(cfg.promptTemplate) ? cfg.promptTemplate : resolve(baseDir, cfg.promptTemplate);
    try {
      text = readText(source);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const why = code === 'ENOENT' ? 'file not found' : (err as Error).message;
      throw new ConfigError(`${where}: cannot read promptTemplate file ${source} (${why}; relative paths resolve against the config file's folder)`);
    }
    const errors: string[] = [];
    checkPlaceholder(text, errors);
    if (errors.length) throw new ConfigError(`${where}: ${source}: ${errors.join('; ')}`);
  }
  return { ...cfg, promptTemplateSource: source, promptTemplateText: text.trim() };
}

export function loadConfigFile(path: string): ResolvedConfig {
  const abs = resolve(path);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (err) {
    throw new ConfigError(`cannot read config ${abs} (${(err as Error).message})`);
  }
  return resolveConfig(raw, dirname(abs), abs);
}

/** Re-check a config snapshot read back from a manifest (template already resolved). */
export function validateSnapshot(input: unknown, where: string): ResolvedConfig {
  const c = input as Partial<ResolvedConfig> | null;
  if (!c || typeof c.promptTemplateText !== 'string') throw new ConfigError(`${where}: config snapshot has no promptTemplateText`);
  const { promptTemplateSource, promptTemplateText, ...rest } = c as ResolvedConfig;
  const cfg = validateConfig(rest, where);
  const errors: string[] = [];
  checkPlaceholder(promptTemplateText, errors);
  if (errors.length) throw new ConfigError(`${where}: ${errors.join('; ')}`);
  return { ...cfg, promptTemplateSource, promptTemplateText };
}
