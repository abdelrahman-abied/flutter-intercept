// CONTRACTS §28.2: "Get started with Flutter Intercept". VS Code says nothing about a wrong command, event or picture: the step
// then just never completes, or shows an empty space.
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

interface Step { id: string; title: string; description: string; media: { image: string; altText: string }; completionEvents: string[]; when?: string }

const EXTENSION = path.join(__dirname, '..', '..');
const { contributes } = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'package.json'), 'utf8'));
const [walkthrough] = contributes.walkthroughs as { id: string; title: string; description: string; steps: Step[] }[];
const { steps } = walkthrough;

const views: string[] = Object.values<{ id: string }[]>(contributes.views).flat().map((v) => v.id);
/** VS Code adds `<view>.focus` for every view. */
const commands = new Set<string>([...contributes.commands.map((c: { command: string }) => c.command), ...views.map((v) => `${v}.focus`)]);
/** `debugType` is VS Code's own; the others are set in `activate` (extension.ts `walkthroughStep`), checked below. */
const OURS = ['sawRequest', 'sawMock', 'sawAppErrors'];
const CONTEXT_KEYS = new Set(['debugType', ...OURS.map((k) => `flutterIntercept.${k}`)]);

const links = (s: Step) => [...s.description.matchAll(/\[([^\]]+)\]\(([^)]*)\)/g)].map(([, label, target]) => ({ label, target }));

describe('walkthrough', () => {
  it('has the four steps, each with a text', () => {
    expect(contributes.walkthroughs).toHaveLength(1);
    expect(walkthrough).toMatchObject({ id: 'flutterIntercept.start', title: 'Get started with Flutter Intercept' });
    expect(steps.map((s) => s.id)).toEqual(['run', 'look', 'mock', 'errors']);
    for (const s of steps) {
      expect(s.title.length).toBeGreaterThan(5);
      expect(s.description.length).toBeLessThanOrEqual(400);
      // Its small Markdown knows **bold** and ``code``, and nothing else: the rest would be shown as typed.
      expect(s.description.replace(/\*\*[^*]+\*\*|``[^`]+``/g, '')).not.toMatch(/[*`#<>]/);
    }
  });

  it('is never opened by VS Code itself after the installation, and its own keys are set by the extension', () => {
    const source = fs.readFileSync(path.join(EXTENSION, 'src', 'extension.ts'), 'utf8');
    expect((walkthrough as { when?: string }).when).toBe('flutterIntercept.ready'); // false until `activate` has run
    expect(source).toContain("'setContext', 'flutterIntercept.ready', true");
    for (const k of OURS) expect(source, k).toContain(`walkthroughStep('${k}')`);
  });

  it('links only to commands that exist', () => {
    for (const s of steps) {
      expect(links(s).length, s.id).toBeGreaterThan(0);
      for (const { target } of links(s)) expect(commands, `${s.id}: ${target}`).toContain(target.replace(/^command:/, ''));
    }
  });

  it('completes each step by an event of its own, one that can happen', () => {
    const all = steps.flatMap((s) => s.completionEvents);
    expect(new Set(all).size).toBe(all.length);
    for (const s of steps) {
      expect(s.completionEvents.length, s.id).toBeGreaterThan(0); // none: VS Code takes the first link of the text
      for (const event of s.completionEvents) {
        const [, kind, value] = /^(\w+):(.+)$/.exec(event)!;
        if (kind === 'onCommand') expect(commands, event).toContain(value);
        else if (kind === 'onView') expect(views, event).toContain(value);
        else if (kind === 'onContext') for (const [key] of value.replace(/'[^']*'/g, '').matchAll(/[\w.]+/g)) expect(CONTEXT_KEYS, event).toContain(key);
        else expect.fail(`unexpected event ${event}`);
      }
      // The button of one step must not tick off another.
      const others = steps.filter((o) => o !== s).flatMap((o) => o.completionEvents);
      for (const { target } of links(s)) expect(others, s.id).not.toContain(target.replace(/^command:/, 'onCommand:'));
    }
  });

  it('shows one small picture per step, described for those who do not see it, and ships no other', () => {
    const files = steps.map((s) => s.media.image);
    const folder = path.join(EXTENSION, 'media', 'walkthrough');
    expect(files.map((f) => path.posix.basename(f)).sort()).toEqual(fs.readdirSync(folder).sort());
    let total = 0;
    for (const s of steps) {
      expect(s.media.altText.length, s.id).toBeGreaterThan(20);
      const bytes = fs.readFileSync(path.join(EXTENSION, s.media.image));
      expect([...bytes.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
      expect(bytes.readUInt32BE(16)).toBeLessThanOrEqual(1600);
      for (const chunk of ['tEXt', 'iTXt', 'eXIf']) expect(bytes.includes(chunk), `${s.id}: ${chunk}`).toBe(false); // nothing about who made it
      total += bytes.length;
    }
    expect(total).toBeLessThanOrEqual(300 * 1024);
  });
});
