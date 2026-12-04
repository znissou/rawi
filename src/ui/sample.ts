/**
 * The reply the Getting Started walkthrough reads: short, and written like Claude Code's, with a file
 * path, a code block and a unit, so a new user hears what rawi does with each. The walkthrough's page
 * (media/walkthrough/try.md) shows it next to what is heard; a test keeps the two in step.
 */
export const SAMPLE_REPLY = [
  'The retry loop is fixed. It gave up after one attempt, so a slow server looked like a failure. The change is in `src/net/client.ts:42`:',
  '',
  '```ts',
  'for (let attempt = 1; attempt <= 3; attempt++) {',
  '  if (await send(request)) break;',
  '}',
  '```',
  '',
  'All 18 tests pass, and a request now takes 350 ms.',
].join('\n');

/**
 * Extensions whose Marketplace page says they can read Claude Code's replies aloud (checked
 * 2026-12-04, by their descriptions only: whether each reads every reply by default was not tested).
 * With one of them reading next to rawi, a reply is read by two voices.
 */
export const OTHER_READERS = [
  'abdalrhman-attar.read-aloud-for-claude-code',
  'abhishekshr.markdown-tts',
  'pigonai.echo-voice',
  'pigonai.echoavatar',
  'varterm.varterm-cursor',
  'speakingpromptly.audio-for-claude-code',
  'giladreich.claude-code-tts',
  'speechify.readback',
  'titanriu.response-narrator',
  'bluebonsai.talkative',
  'colinmyers.read-text-for-claude-code',
  'nanogram-llc.yomiage-ai-agents',
];

/** Which of the installed extensions (their IDs, in any case) are other readers. */
export function otherReaders(installed: readonly string[]): string[] {
  const known = new Set(OTHER_READERS);
  return installed.filter((id) => known.has(id.toLowerCase()));
}
