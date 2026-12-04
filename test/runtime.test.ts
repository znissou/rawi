import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DOWNLOAD_MB, MODEL_BYTES } from '../src/kokoro/files';
import { ENGINE_BYTES, ENGINE_MB, ENGINE_PACKAGES, EnginePackage, downloadEngine, engineSupported, extractTgz, findEngine } from '../src/kokoro/runtime';

type Entry = { name: string; data?: string | Buffer; type?: string; prefix?: string };

/** A .tgz like `npm pack` writes: ustar entries, two empty blocks at the end, gzipped. */
function tgz(entries: Entry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '');
    const h = Buffer.alloc(512);
    h.write(e.name, 0, 100, 'utf8');
    h.write('0000644\0', 100);
    h.write('0000000\0', 108);
    h.write('0000000\0', 116);
    h.write(data.length.toString(8).padStart(11, '0') + '\0', 124);
    h.write('00000000000\0', 136);
    h.write('        ', 148);
    h.write(e.type ?? '0', 156);
    h.write('ustar\0' + '00', 257);
    if (e.prefix) h.write(e.prefix, 345, 155, 'utf8');
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

const sha512 = (b: Buffer) => crypto.createHash('sha512').update(b).digest('base64');
const tree = (dir: string): string[] => fs.existsSync(dir)
  ? (fs.readdirSync(dir, { recursive: true }) as string[]).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => f.replace(/\\/g, '/')).sort()
  : [];

describe("Kokoro's engine", () => {
  let tmp: string;
  let n = 0;
  const fresh = () => {
    const dir = path.join(tmp, String(++n));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rawi-engine-test-'));
  });
  afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

  /** Two small packages shaped like the real ones, and a fetch that serves them. */
  function fakes(change: { damage?: boolean; cutShort?: boolean } = {}) {
    const native = tgz([
      { name: 'package/package.json', data: '{"name":"native"}' },
      { name: 'package/dist/index.js', data: 'module.exports = 1;' },
      { name: 'package/bin/napi-v3/linux/x64/binding.node', data: crypto.randomBytes(3000) },
      { name: 'package/bin/napi-v3/win32/x64/binding.node', data: 'windows' },
      { name: 'package/README.md', data: 'not needed' },
    ]);
    const text = tgz([{ name: 'package/package.json', data: '{"name":"text"}' }, { name: 'package/dist/text.cjs', data: 'exports.x = 1;' }]);
    const packages: EnginePackage[] = [
      { name: 'native', version: '1.0.0', size: native.length, sha512: sha512(native), keep: (f, platform, arch) => f === 'package.json' || f.startsWith('dist/') || f.startsWith(`bin/napi-v3/${platform}/${arch}/`) },
      { name: 'text', version: '2.0.0', size: text.length, sha512: sha512(text), keep: (f) => f === 'package.json' || f === 'dist/text.cjs' },
    ];
    const asked: string[] = [];
    const fetchImpl = async (url: string): Promise<Response> => {
      asked.push(url);
      let body = url.includes('/native/') ? native : text;
      if (change.damage && url.includes('/text/')) body = Buffer.concat([body.subarray(0, body.length - 1), Buffer.from([body[body.length - 1] ^ 1])]);
      if (change.cutShort && url.includes('/text/')) {
        const half = body.subarray(0, 10);
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(half);
            c.error(new Error('connection lost'));
          },
        }));
      }
      return new Response(body);
    };
    return { packages, fetchImpl, asked };
  }
  const linux = { platform: 'linux', arch: 'x64' };

  it("downloads each package, checks it, and unpacks only this computer's files", async () => {
    const storage = fresh();
    const { packages, fetchImpl, asked } = fakes();
    const seen: number[] = [];
    const dir = await downloadEngine(storage, (done, total) => seen.push(done / total), new AbortController().signal, { ...linux, packages, fetchImpl });
    expect(asked).toEqual(['https://registry.npmjs.org/native/-/native-1.0.0.tgz', 'https://registry.npmjs.org/text/-/text-2.0.0.tgz']);
    expect(findEngine(storage, 'linux', 'x64')).toBe(dir);
    expect(tree(dir)).toEqual([
      'node_modules/native/bin/napi-v3/linux/x64/binding.node',
      'node_modules/native/dist/index.js',
      'node_modules/native/package.json',
      'node_modules/text/dist/text.cjs',
      'node_modules/text/package.json',
      'ready.json',
    ]);
    expect(fs.statSync(path.join(dir, 'node_modules/native/bin/napi-v3/linux/x64/binding.node')).size).toBe(3000);
    expect(seen.at(-1)).toBe(1);
    expect(findEngine(storage, 'win32', 'x64')).toBeUndefined(); // another system's engine is not this one's
    // Already there: nothing is downloaded again.
    await downloadEngine(storage, () => undefined, new AbortController().signal, { ...linux, packages, fetchImpl });
    expect(asked).toHaveLength(2);
  });

  it('unpacks nothing from a package that fails its checksum', async () => {
    const storage = fresh();
    const { packages, fetchImpl } = fakes({ damage: true });
    await expect(downloadEngine(storage, () => undefined, new AbortController().signal, { ...linux, packages, fetchImpl }))
      .rejects.toThrow(/text arrived damaged/);
    expect(findEngine(storage, 'linux', 'x64')).toBeUndefined();
    expect(tree(storage)).toEqual([]);
  });

  it('leaves nothing behind when the download is interrupted, and works on the next try', async () => {
    const storage = fresh();
    const broken = fakes({ cutShort: true });
    await expect(downloadEngine(storage, () => undefined, new AbortController().signal, { ...linux, packages: broken.packages, fetchImpl: broken.fetchImpl }))
      .rejects.toThrow(/connection lost/);
    expect(findEngine(storage, 'linux', 'x64')).toBeUndefined();
    expect(tree(storage)).toEqual([]);
    const { packages, fetchImpl } = fakes();
    await downloadEngine(storage, () => undefined, new AbortController().signal, { ...linux, packages, fetchImpl });
    expect(findEngine(storage, 'linux', 'x64')).toBeDefined();
  });

  it('refuses a computer the engine is not published for', async () => {
    expect(engineSupported('win32', 'x64') && engineSupported('darwin', 'arm64') && engineSupported('linux', 'arm64')).toBe(true);
    expect(engineSupported('linux', 'arm') || engineSupported('freebsd', 'x64') || engineSupported('win32', 'ia32')).toBe(false);
    const { packages, fetchImpl, asked } = fakes();
    await expect(downloadEngine(fresh(), () => undefined, new AbortController().signal, { platform: 'freebsd', arch: 'x64', packages, fetchImpl }))
      .rejects.toThrow(/isn't published for freebsd x64/);
    expect(asked).toEqual([]);
  });

  it('never writes outside its folder, and never writes links', async () => {
    const dir = fresh();
    const write = (name: string, entries: Entry[]) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, tgz(entries));
      return file;
    };
    const out = path.join(dir, 'out');
    await expect(extractTgz(write('up.tgz', [{ name: 'package/../../escaped.txt', data: 'x' }]), out, () => true))
      .rejects.toThrow(/outside its folder/);
    await expect(extractTgz(write('prefix.tgz', [{ name: 'evil.txt', prefix: 'package/../..', data: 'x' }]), out, () => true))
      .rejects.toThrow(/outside its folder/);
    expect(fs.existsSync(path.join(dir, 'escaped.txt')) || fs.existsSync(path.join(dir, 'evil.txt'))).toBe(false);
    // A symbolic link, a hard link and a folder entry are skipped; the file next to them is unpacked.
    const count = await extractTgz(write('links.tgz', [
      { name: 'package/link', type: '2' },
      { name: 'package/hard', type: '1' },
      { name: 'package/dir/', type: '5' },
      { name: 'package/dir/ok.txt', data: 'ok' },
      { name: 'ok.txt', prefix: 'package/deep/er', data: 'prefixed' },
    ]), out, () => true);
    expect(count).toBe(2);
    expect(tree(out)).toEqual(['deep/er/ok.txt', 'dir/ok.txt']);
    expect(fs.readFileSync(path.join(out, 'deep/er/ok.txt'), 'utf8')).toBe('prefixed');
  });

  it('fails on an archive that is cut short', async () => {
    const dir = fresh();
    const whole = zlib.gunzipSync(tgz([{ name: 'package/a.txt', data: 'a'.repeat(2000) }]));
    fs.writeFileSync(path.join(dir, 'cut.tgz'), zlib.gzipSync(whole.subarray(0, 512 + 1000)));
    await expect(extractTgz(path.join(dir, 'cut.tgz'), path.join(dir, 'out'), () => true)).rejects.toThrow(/cut short/);
  });

  it('is the three packages rawi names, and the sizes the Replies view states', () => {
    expect(ENGINE_PACKAGES.map((p) => `${p.name}@${p.version}`)).toEqual(['onnxruntime-node@1.21.0', 'onnxruntime-common@1.21.0', 'phonemizer@1.2.1']);
    for (const p of ENGINE_PACKAGES) expect(Buffer.from(p.sha512, 'base64')).toHaveLength(64);
    const dev = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    // The tests run Kokoro on the same versions rawi downloads.
    expect(dev.devDependencies['onnxruntime-node']).toBe('1.21.0');
    expect(dev.devDependencies.phonemizer).toBe('1.2.1');
    const welcome = (dev.contributes.viewsWelcome as { contents: string; when: string }[]);
    const text = (when: string) => welcome.find((w) => w.when.includes(when))!.contents;
    expect(text('rawi.kokoro == none')).toContain(`about ${Math.round((MODEL_BYTES + ENGINE_BYTES) / 1e6)} MB`);
    expect(text('rawi.kokoro == engine')).toContain(`download of ${ENGINE_MB} MB`);
    expect(DOWNLOAD_MB + ENGINE_MB).toBe(435);
  });

  it("keeps what Kokoro loads from the real packages, and only this computer's native files", () => {
    const [ort, common, phonemizer] = ENGINE_PACKAGES;
    const kept = (p: EnginePackage, files: string[]) => files.filter((f) => p.keep(f, 'darwin', 'arm64'));
    expect(kept(ort, [
      'package.json', 'LICENSE', 'README.md', 'dist/index.js', 'dist/binding.js', 'dist/index.js.map', 'dist/index.d.ts', 'lib/index.ts', 'script/install.js',
      'bin/napi-v3/darwin/arm64/onnxruntime_binding.node', 'bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib',
      'bin/napi-v3/darwin/x64/onnxruntime_binding.node', 'bin/napi-v3/win32/x64/DirectML.dll',
    ])).toEqual(['package.json', 'LICENSE', 'dist/index.js', 'dist/binding.js',
      'bin/napi-v3/darwin/arm64/onnxruntime_binding.node', 'bin/napi-v3/darwin/arm64/libonnxruntime.1.21.0.dylib']);
    // dist/cjs/package.json says that folder is CommonJS: without it Node refuses to load the package.
    expect(kept(common, ['package.json', 'dist/cjs/index.js', 'dist/cjs/package.json', 'dist/cjs/index.d.ts', 'dist/cjs/index.js.map', 'dist/esm/index.js', 'lib/index.ts']))
      .toEqual(['package.json', 'dist/cjs/index.js', 'dist/cjs/package.json']);
    expect(kept(phonemizer, ['package.json', 'dist/phonemizer.cjs', 'dist/phonemizer.js', 'types/phonemizer.d.ts'])).toEqual(['package.json', 'dist/phonemizer.cjs']);
  });
});
