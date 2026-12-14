import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, isTemplatePath, loadConfigFile, resolveConfig, validateConfig, validateSnapshot } from '../src/config.ts';

const base = {
  promptTemplate: 'A photo. {{fragment}} The end.',
  model: 'm',
  instruction: 'Describe the pose.',
  temperature: 0.2,
  max_tokens: 200,
};

describe('validateConfig', () => {
  it('accepts a minimal config and defaults renderSeed to 42', () => {
    expect(validateConfig(base).renderSeed).toBe(42);
  });

  it('rejects missing required fields, listing them all', () => {
    const err = (() => {
      try {
        validateConfig({ promptTemplate: 'x {{fragment}}' });
      } catch (e) {
        return e as Error;
      }
    })();
    expect(err).toBeInstanceOf(ConfigError);
    expect(err!.message).toMatch(/"model" is required/);
    expect(err!.message).toMatch(/"instruction" is required/);
    expect(err!.message).toMatch(/"temperature" is required/);
    expect(err!.message).toMatch(/"max_tokens" is required/);
  });

  it('rejects an inline template without or with a repeated placeholder', () => {
    expect(() => validateConfig({ ...base, promptTemplate: 'no placeholder here' })).toThrow(/exactly once \(found 0\)/);
    expect(() => validateConfig({ ...base, promptTemplate: '{{fragment}} and {{fragment}}' })).toThrow(/found 2/);
  });

  it('rejects unknown fields and bad numbers', () => {
    expect(() => validateConfig({ ...base, temprature: 1 })).toThrow(/unknown field "temprature"/);
    expect(() => validateConfig({ ...base, max_tokens: 1.5 })).toThrow(/integer/);
    expect(() => validateConfig({ ...base, top_p: 2 })).toThrow(/<= 1/);
    expect(() => validateConfig({ ...base, renderSeed: -1 })).toThrow(/>= 0/);
  });

  it('rejects non-objects', () => {
    expect(() => validateConfig([])).toThrow(ConfigError);
  });
});

describe('template resolution', () => {
  it('treats a single-line .txt value as a path', () => {
    expect(isTemplatePath('prompts/pose-template.txt')).toBe(true);
    expect(isTemplatePath('A photo of {{fragment}} in file.txt')).toBe(false);
    expect(isTemplatePath('line one\nprompt.txt')).toBe(false);
  });

  it('resolves a relative template path against the config file folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'vtw-cfg-'));
    writeFileSync(join(dir, 'tpl.txt'), 'Hello\n\n{{fragment}}\n\nBye\n');
    writeFileSync(join(dir, 'c.json'), JSON.stringify({ ...base, promptTemplate: 'tpl.txt' }));
    const cfg = loadConfigFile(join(dir, 'c.json'));
    expect(cfg.promptTemplateSource).toBe(join(dir, 'tpl.txt'));
    expect(cfg.promptTemplateText).toBe('Hello\n\n{{fragment}}\n\nBye');
  });

  it('checks the placeholder in a template file', () => {
    expect(() => resolveConfig({ ...base, promptTemplate: 't.txt' }, '/x', 'c', () => 'no placeholder')).toThrow(/found 0/);
    expect(() => resolveConfig({ ...base, promptTemplate: 'missing.txt' }, '/nonexistent')).toThrow(
      /cannot read promptTemplate file \/nonexistent\/missing.txt \(file not found; relative paths resolve against the config file's folder\)/,
    );
  });

  it('hints when a path-like value does not end in .txt', () => {
    expect(() => validateConfig({ ...base, promptTemplate: 'prompts/pose.md' })).toThrow(/found 0\) \(if "prompts\/pose.md" is meant as a template file, the path must end in .txt\)/);
    expect(() => validateConfig({ ...base, promptTemplate: 'a plain sentence.' })).not.toThrow(/must end in .txt/);
  });

  it('keeps inline templates as inline', () => {
    const cfg = resolveConfig(base, '/x');
    expect(cfg.promptTemplateSource).toBe('inline');
    expect(cfg.promptTemplateText).toBe(base.promptTemplate);
  });

  it('validates a manifest snapshot', () => {
    const snap = resolveConfig(base, '/x');
    expect(validateSnapshot(JSON.parse(JSON.stringify(snap)), 'm').promptTemplateText).toBe(base.promptTemplate);
    expect(() => validateSnapshot({ ...snap, promptTemplateText: 'none' }, 'm')).toThrow(/found 0/);
  });

  it('the shipped default config is valid', () => {
    const cfg = loadConfigFile(join(import.meta.dirname, '..', '..', 'configs', 'default.json'));
    expect(cfg.model).toBe('unsloth/gemma-4-12b-it-GGUF');
    expect(cfg.renderSeed).toBe(42);
    expect(cfg.promptTemplateText.split('{{fragment}}')).toHaveLength(2);
  });
});
