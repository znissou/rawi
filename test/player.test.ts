import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createPlayer, synthesizeSpeech, systemSpeech } from '../src/audio/player';
import { parseWav } from '../src/audio/stream';
import { silentLogger } from '../src/util/log';

/** Stands in for media/win-player.ps1: it says it's ready, reads one command, then dies. */
const DYING_HELPER = `
[Console]::Out.WriteLine('ready'); [Console]::Out.Flush()
$null = [Console]::In.ReadLine()
exit 3
`;

describe.skipIf(process.platform !== 'win32')('Windows audio player', () => {
  it('says so at once when its helper dies, so a reading doesn\'t wait for it for ever', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rawi-player-test-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true })); // also after a failure or a timeout
    fs.mkdirSync(path.join(dir, 'media'));
    fs.writeFileSync(path.join(dir, 'media', 'win-player.ps1'), DYING_HELPER);
    const errors: string[] = [];
    const player = createPlayer(dir, { started() {}, ended() {}, error: (m) => errors.push(m) }, silentLogger);
    onTestFinished(() => player.dispose());
    // Windows' voice was making speech when the helper died: that fails now, not after its 20 s limit.
    await expect(player.synthesize!('Hello.', path.join(dir, 'hello.wav'))).rejects.toThrow('The audio player stopped.');
    expect(errors).toEqual(['The audio player stopped (code 3).']);
  }, 10_000);
});

describe("The system's own voice, outside Windows", () => {
  it('is `say` on macOS, eSpeak NG on Linux when installed, and takes the text on standard input', () => {
    const mac = systemSpeech('darwin', () => false)!;
    expect(mac.name).toBe("macOS's voice");
    expect(mac.command('/tmp/a.wav')).toEqual(['say', ['-o', '/tmp/a.wav', '--file-format=WAVE', '--data-format=LEI16@22050', '-f', '-']]);
    expect(systemSpeech('linux', (c) => c === 'espeak-ng')!.command('/tmp/a.wav')).toEqual(['espeak-ng', ['-w', '/tmp/a.wav', '--stdin']]);
    expect(systemSpeech('linux', (c) => c === 'espeak')!.command('/tmp/a.wav')[0]).toBe('espeak');
    expect(systemSpeech('linux', () => false)).toBeUndefined();
    expect(systemSpeech('win32', () => true)).toBeUndefined(); // Windows' voice comes from the audio helper
  });

  it('says why when its command fails or is missing', async () => {
    const node = (script: string) => ({ name: 'Test voice', command: (): [string, string[]] => [process.execPath, ['-e', script]] });
    await expect(synthesizeSpeech(node('process.stderr.write("no voice installed"); process.exit(2)'), 'Hello.', 'x.wav'))
      .rejects.toThrow('Test voice failed (code 2): no voice installed.');
    await expect(synthesizeSpeech({ name: 'Test voice', command: () => ['rawi-no-such-command', []] }, 'Hello.', 'x.wav'))
      .rejects.toThrow(/Test voice could not start/);
    await expect(synthesizeSpeech(node('setTimeout(() => {}, 5000)'), 'Hello.', 'x.wav', 200)).rejects.toThrow('Test voice took too long.');
  });

  // Runs where the system has such a voice: macOS, and Linux with eSpeak NG (installed in CI).
  it.skipIf(!systemSpeech())('writes speech the player can read, also for text that looks like an option', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rawi-voice-test-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'hello.wav');
    const { voice } = await synthesizeSpeech(systemSpeech()!, '--version is the flag. Hello from the backup voice.', file);
    expect(voice).toBe(systemSpeech()!.name);
    const audio = parseWav(fs.readFileSync(file));
    expect(audio.channels).toBe(1);
    expect(audio.rate).toBeGreaterThanOrEqual(16000);
    const seconds = audio.pcm.length / 2 / audio.rate;
    expect(seconds).toBeGreaterThan(1);
    expect(seconds).toBeLessThan(15);
    let peak = 0;
    for (let i = 0; i + 1 < audio.pcm.length; i += 2) peak = Math.max(peak, Math.abs(audio.pcm.readInt16LE(i)));
    expect(peak).toBeGreaterThan(3000); // speech, not silence
  }, 30_000);
});
