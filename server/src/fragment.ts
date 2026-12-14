import { PLACEHOLDER } from './config.ts';

/** SPEC §4: newlines and runs of whitespace collapse to single spaces, then trim. Always one line. */
export function normaliseFragment(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

/** Put the fragment in place of the template's single {{fragment}}. */
export function fillTemplate(template: string, fragment: string): string {
  const parts = template.split(PLACEHOLDER);
  if (parts.length !== 2) throw new Error(`template must contain ${PLACEHOLDER} exactly once (found ${parts.length - 1})`);
  return parts[0] + fragment + parts[1];
}
