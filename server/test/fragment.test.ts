import { describe, expect, it } from 'vitest';
import { fillTemplate, normaliseFragment } from '../src/fragment.ts';

describe('normaliseFragment', () => {
  it('collapses newlines and whitespace runs to single spaces and trims', () => {
    expect(normaliseFragment('  She stands\n\nwith one hand\ton her hip.  \r\n')).toBe('She stands with one hand on her hip.');
  });
  it('leaves other content alone', () => {
    expect(normaliseFragment('**Pose:** arms "up", 50%')).toBe('**Pose:** arms "up", 50%');
  });
});

describe('fillTemplate', () => {
  it('replaces the single placeholder', () => {
    expect(fillTemplate('A.\n\n{{fragment}}\n\nB.', 'She sits.')).toBe('A.\n\nShe sits.\n\nB.');
  });
  it('does not interpret $ patterns in the fragment', () => {
    expect(fillTemplate('x {{fragment}} y', "$& $1 $'")).toBe("x $& $1 $' y");
  });
  it('throws unless the placeholder occurs exactly once', () => {
    expect(() => fillTemplate('none', 'f')).toThrow(/found 0/);
    expect(() => fillTemplate('{{fragment}}{{fragment}}', 'f')).toThrow(/found 2/);
  });
});
