import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { DOWNLOAD_MB } from '../src/kokoro/files';
import { ENGINE_MB } from '../src/kokoro/runtime';
import { speakableText } from '../src/text/speakable';
import { OTHER_READERS, SAMPLE_REPLY, otherReaders } from '../src/ui/sample';

const root = path.join(__dirname, '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');
const pkg = JSON.parse(read('package.json'));

interface Step { id: string; title: string; description: string; media: { markdown: string }; completionEvents: string[]; when?: string }
const walkthrough = pkg.contributes.walkthroughs[0] as { id: string; steps: Step[] };
const steps = walkthrough.steps;
const step = (id: string) => steps.find((s) => s.id === id)!;
const commands = new Set((pkg.contributes.commands as { command: string }[]).map((c) => c.command));
const links = (text: string) => [...text.matchAll(/\]\(command:([\w.]+)\)/g)].map((m) => m[1]);

// VS Code shows a link to a command that doesn't exist, or a missing page, without any error.
describe('the Getting Started walkthrough', () => {
  it('only links to commands rawi has, in its steps and in the Replies view', () => {
    const texts = [...steps.map((s) => s.description), ...(pkg.contributes.viewsWelcome as { contents: string }[]).map((w) => w.contents)];
    const used = texts.flatMap(links);
    expect(used.length).toBeGreaterThan(8);
    expect(used.filter((c) => !commands.has(c))).toEqual([]);
    const events = steps.flatMap((s) => s.completionEvents).filter((e) => e.startsWith('onCommand:')).map((e) => e.slice('onCommand:'.length));
    expect(events.filter((c) => !commands.has(c))).toEqual([]);
  });

  it('has a page for every step, and the package carries the pages', () => {
    for (const s of steps) expect(fs.existsSync(path.join(root, s.media.markdown)), s.id).toBe(true);
    expect(steps.every((s) => /^media\/walkthrough\/[\w-]+\.md$/.test(s.media.markdown))).toBe(true);
    expect(read('.vscodeignore').split(/\r?\n/)).toContain('!media/walkthrough/*.md');
  });

  it('is opened by the ID the extension builds', () => {
    expect(read('src/extension.ts')).toContain('`${ctx.extension.id}#' + walkthrough.id + '`');
  });

  it('only follows context keys rawi sets', () => {
    const set = new Set([...read('src/extension.ts').matchAll(/'setContext', '([\w.]+)'/g)].map((m) => m[1]));
    const keys = (text: string) => [...text.matchAll(/rawi\.\w+/g)].map((m) => m[0]);
    const used = steps.flatMap((s) => [...keys(s.when ?? ''), ...s.completionEvents.filter((e) => e.startsWith('onContext:')).flatMap(keys)]);
    expect(used.length).toBeGreaterThan(6);
    expect(used.filter((k) => !set.has(k))).toEqual([]);
  });

  it('starts with the choice of a voice, whatever Kokoro still needs', () => {
    const first = steps.filter((s) => s.title === 'Choose a voice');
    expect(first.map((s) => s.when)).toEqual(['rawi.kokoro == none', 'rawi.kokoro == engine', 'rawi.kokoro == ready', 'rawi.kokoro == unsupported']);
    expect(steps.indexOf(first[3])).toBe(3); // before every other step
    // rawi ticks these itself when a voice is already there (extension.ts, tickVoiceStep).
    const ticked = /const VOICE_STEPS = \[([^\]]+)\]/.exec(read('src/extension.ts'))![1].split(',').map((t) => t.trim().replace(/'/g, ''));
    expect(ticked).toEqual(first.map((s) => s.id));
    for (const s of first) {
      expect(s.completionEvents).toEqual(['onContext:rawi.canSpeak']);
      // Both ways to get a voice, except where Kokoro can't run.
      expect(links(s.description)).toEqual(s.id === 'voiceCloud' ? ['rawi.setApiKey'] : ['rawi.setApiKey', 'rawi.setUpKokoro']);
    }
    // The sizes are the ones rawi downloads.
    expect(step('voice').description).toContain(`about ${DOWNLOAD_MB + ENGINE_MB} MB`);
    expect(step('voiceEngine').description).toContain(`download of ${ENGINE_MB} MB`);
    expect(step('voiceReady').description).not.toMatch(/\d MB/);
  });

  it('shows the other-reader step only when one is turned on', () => {
    expect(step('otherReader').when).toBe('rawi.otherReader');
    expect(links(step('otherReader').description)).toEqual(['rawi.showOtherReaders']);
    expect(steps.indexOf(step('otherReader'))).toBeLessThan(steps.indexOf(step('tryIt'))); // before two voices are heard
  });

  it("shows the sample reply as written, and as rawi's own text pipeline reads it", () => {
    const page = read(step('tryIt').media.markdown).replace(/\r\n/g, '\n');
    expect(page).toContain(SAMPLE_REPLY);
    const spoken = speakableText(SAMPLE_REPLY).split('\n').filter(Boolean);
    expect(spoken).toEqual([
      'The retry loop is fixed. It gave up after one attempt, so a slow server looked like a failure. The change is in client.ts, line 42:',
      'TypeScript code, 3 lines.',
      'All 18 tests pass, and a request now takes 350 milliseconds.',
    ]);
    const heard = page.slice(page.indexOf('**Rawi reads:**'));
    for (const line of spoken) expect(heard).toContain(line);
  });
});

describe('other readers', () => {
  it('finds the ones installed, whatever the case of their ID', () => {
    expect(otherReaders(['anthropic.claude-code', 'Abdalrhman-Attar.read-aloud-for-claude-code', 'znissou.rawi', 'PigonAI.echo-voice']))
      .toEqual(['Abdalrhman-Attar.read-aloud-for-claude-code', 'PigonAI.echo-voice']);
    expect(otherReaders(['anthropic.claude-code'])).toEqual([]);
  });

  it('keeps its list in lower case, as it is compared', () => {
    expect(OTHER_READERS.filter((id) => id !== id.toLowerCase())).toEqual([]);
    expect(new Set(OTHER_READERS).size).toBe(OTHER_READERS.length);
  });
});
