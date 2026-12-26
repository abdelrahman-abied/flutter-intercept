// CONTRACTS §26: a launch that couldn't be prepared runs without interception, and the user reads why.
import { describe, expect, it } from 'vitest';
import { launchProblemText, showLaunchErrors } from '../../src/ui/launchProblem';

describe('launch problems', () => {
  it('one plain sentence, whatever the error holds', () => {
    expect(launchProblemText(new Error("can't write .dart_tool/x: it is a folder."))).toBe("Flutter Intercept: this launch runs without interception: can't write .dart_tool/x: it is a folder.");
    expect(launchProblemText('Error: a\nb')).toBe('Flutter Intercept: this launch runs without interception: a b.');
    expect(launchProblemText('')).toContain('unknown problem');
    expect(launchProblemText('x'.repeat(5000)).length).toBeLessThan(600);
  });

  it('is told when a session starts, once, and not when the other pass of the hook did intercept it', () => {
    let at = 0;
    const shown: string[] = [];
    const { events, started } = showLaunchErrors<{ result: string; reason?: string }>([], (m) => shown.push(m), () => at);
    events.push({ result: 'rewrite' }, { result: 'skip', reason: 'off' });
    started();
    expect(shown).toEqual([]);
    expect(events.push({ result: 'error', reason: 'Error: a link' })).toBe(3);
    events.push({ result: 'error', reason: 'Error: a link' });
    expect(shown).toEqual([]);
    started();
    started();
    expect(shown).toHaveLength(1);
    // first pass failed, second one intercepts
    events.push({ result: 'error', reason: 'Error: other' }, { result: 'rewrite' });
    started();
    expect(shown).toHaveLength(1);
    // the other way round; then the same again, at once and later
    for (at of [100, 200, 20_000]) {
      events.push({ result: 'rewrite' }, { result: 'error', reason: 'Error: other' });
      started();
    }
    expect(shown).toHaveLength(3);
    expect(events).toHaveLength(12);
  });
});
