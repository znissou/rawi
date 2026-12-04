import { fork } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { downloadKokoro } from '../src/kokoro/files';
import { ENGINE_BYTES, downloadEngine, findEngine } from '../src/kokoro/runtime';

/**
 * The whole of Kokoro's setup, for real: downloads the engine from the npm registry and the model
 * from GitHub (435 MB, kept in RAWI_E2E_DIR between runs), then has the built worker speak with them.
 * This is the check that Kokoro works on a system: CI runs it on Windows, Linux and macOS.
 * Off unless RAWI_E2E is set, and it needs `node esbuild.mjs` first.
 */
const WORKER = path.join(__dirname, '..', 'dist', 'kokoro-worker.js');
const DIR = path.resolve(process.env.RAWI_E2E_DIR || path.join(os.tmpdir(), 'rawi-e2e'));

describe.skipIf(!process.env.RAWI_E2E)(`Kokoro, downloaded and run on ${process.platform} ${process.arch}`, () => {
  it('downloads its engine and model, and speaks', async () => {
    expect(fs.existsSync(WORKER), 'dist/kokoro-worker.js is built').toBe(true);
    const signal = new AbortController().signal;
    const cached = findEngine(DIR) !== undefined;
    let last = 0;
    const engine = await downloadEngine(DIR, (done) => (last = done), signal);
    if (!cached) expect(last).toBe(ENGINE_BYTES);
    expect(findEngine(DIR)).toBe(engine);
    const native = path.join(engine, 'node_modules', 'onnxruntime-node', 'bin', 'napi-v3', process.platform, process.arch);
    expect(fs.readdirSync(native)).toContain('onnxruntime_binding.node');
    const files = await downloadKokoro(DIR, () => undefined, signal);

    const proc = fork(WORKER, [], { serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    try {
      const reply = (type: string) => new Promise<Record<string, unknown>>((resolve, reject) => {
        proc.on('message', (m: Record<string, unknown>) => (m.type === type ? resolve(m) : m.type === 'error' && reject(new Error(String(m.message)))));
        proc.on('exit', (code) => reject(new Error(`The worker stopped (code ${code}).`)));
      });
      const ready = reply('ready');
      proc.send({ type: 'init', model: files.model, voices: files.voices, threads: 2, engine });
      expect((await ready).voices).toContain('af_heart');
      const audio = reply('audio');
      proc.send({ type: 'speak', id: 1, text: 'Hello there.', voice: 'af_heart', speed: 1 });
      const pcm = Buffer.from((await audio).pcm as Uint8Array);
      const seconds = pcm.length / 2 / 24000;
      expect(seconds).toBeGreaterThan(0.6);
      expect(seconds).toBeLessThan(2.5);
      let peak = 0;
      for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
      expect(peak).toBeGreaterThan(3000); // speech, not silence
    } finally {
      proc.kill();
    }
  }, 20 * 60_000);
});
