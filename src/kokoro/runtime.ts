import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

/**
 * Kokoro's engine: the code that runs the model, downloaded when Kokoro is set up instead of shipped
 * in the extension. Two reasons: ONNX Runtime's native library differs per system (34 MB each), and
 * the phonemizer contains eSpeak NG, which is under the GPL.
 *
 * The packages come from the npm registry as published, each checked against its SHA-512 there
 * (`npm view <name>@<version> dist.integrity`), and only the files this computer needs are unpacked,
 * into `<storage>/kokoro-engine/<version>-<platform>-<arch>/node_modules`. The worker loads them from
 * that folder. A folder counts once its `ready.json` is written, which happens last.
 */

export interface EnginePackage {
  name: string;
  version: string;
  /** Size of the .tgz in bytes. */
  size: number;
  /** SHA-512 of the .tgz, base64, as the npm registry gives it after "sha512-". */
  sha512: string;
  /** Whether to unpack this file (its path inside the package, with `/`). */
  keep(file: string, platform: string, arch: string): boolean;
}

const ORT_VERSION = '1.21.0';
const PHONEMIZER_VERSION = '1.2.1';
/** ONNX Runtime's native library is published for these, inside the one onnxruntime-node package. */
const SUPPORTED = ['win32-x64', 'win32-arm64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64'];

export const ENGINE_PACKAGES: EnginePackage[] = [
  {
    name: 'onnxruntime-node',
    version: ORT_VERSION,
    size: 80_019_455,
    sha512: 'NeaCX6WW2L8cRCSqy3bInlo5ojjQqu2fD3D+9W5qb5irwxhEyWKXeH2vZ8W9r6VxaMPUan+4/7NDwZMtouZxEw==',
    keep: (f, platform, arch) => f === 'package.json' || f === 'LICENSE' || /^dist\/[^/]+\.js$/.test(f)
      || f.startsWith(`bin/napi-v3/${platform}/${arch}/`),
  },
  {
    name: 'onnxruntime-common',
    version: ORT_VERSION,
    size: 64_246,
    sha512: 'Q632iLLrtCAVOTO65dh2+mNbQir/QNTVBG3h/QdZBpns7mZ0RYbLRBgGABPbpU9351AgYy7SJf1WaeVwMrBFPQ==',
    // dist/cjs/package.json marks that folder as CommonJS, in a package whose own type is "module".
    keep: (f) => f === 'package.json' || f === 'LICENSE' || (f.startsWith('dist/cjs/') && (f.endsWith('.js') || f.endsWith('.json'))),
  },
  {
    name: 'phonemizer',
    version: PHONEMIZER_VERSION,
    size: 1_369_002,
    sha512: 'v0KJ4mi2T4Q7eJQ0W15Xd4G9k4kICSXE8bpDeJ8jisL4RyJhNWsweKTOi88QXFc4r4LZlz5jVL5lCHhkpdT71A==',
    keep: (f) => f === 'package.json' || f === 'LICENSE' || f === 'dist/phonemizer.cjs',
  },
];
export const ENGINE_BYTES = ENGINE_PACKAGES.reduce((n, p) => n + p.size, 0);
export const ENGINE_MB = Math.round(ENGINE_BYTES / 1e6);

const REGISTRY = 'https://registry.npmjs.org';
const MARKER = 'ready.json';

export interface EngineOptions {
  platform?: string;
  arch?: string;
  packages?: EnginePackage[];
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

/** Whether Kokoro's engine exists for this kind of computer. */
export function engineSupported(platform: string = process.platform, arch: string = process.arch): boolean {
  return SUPPORTED.includes(`${platform}-${arch}`);
}

function engineDir(storageDir: string, platform: string, arch: string): string {
  return path.join(storageDir, 'kokoro-engine', `${ORT_VERSION}-${platform}-${arch}`);
}

/** The folder holding the engine's `node_modules`, when it is fully unpacked. */
export function findEngine(storageDir: string, platform: string = process.platform, arch: string = process.arch): string | undefined {
  const dir = engineDir(storageDir, platform, arch);
  return fs.existsSync(path.join(dir, MARKER)) ? dir : undefined;
}

/**
 * Downloads and unpacks the engine. `progress` counts downloaded bytes. Nothing is left half done:
 * a damaged or interrupted download unpacks nothing, and the folder only appears once it is complete.
 */
export async function downloadEngine(
  storageDir: string,
  progress: (doneBytes: number, totalBytes: number) => void,
  signal: AbortSignal,
  options: EngineOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const packages = options.packages ?? ENGINE_PACKAGES;
  const fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
  if (!engineSupported(platform, arch)) throw new Error(`Kokoro's engine isn't published for ${platform} ${arch}.`);
  const found = findEngine(storageDir, platform, arch);
  if (found) return found;

  const dir = engineDir(storageDir, platform, arch);
  const building = `${dir}.part`;
  await fs.promises.rm(building, { recursive: true, force: true });
  await fs.promises.mkdir(building, { recursive: true });
  const total = packages.reduce((n, p) => n + p.size, 0);
  let before = 0;
  try {
    for (const pkg of packages) {
      const archive = path.join(building, `${pkg.name}.tgz`);
      const res = await fetchImpl(`${REGISTRY}/${pkg.name}/-/${pkg.name}-${pkg.version}.tgz`, { signal });
      if (!res.ok || !res.body) throw new Error(`Download of ${pkg.name} failed: HTTP ${res.status}.`);
      const hash = crypto.createHash('sha512');
      const out = fs.createWriteStream(archive);
      let got = 0;
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          hash.update(chunk);
          got += chunk.length;
          if (!out.write(chunk)) await new Promise<void>((r) => out.once('drain', () => r()));
          progress(before + got, total);
        }
      } finally {
        await new Promise<void>((r) => out.end(() => r()));
      }
      if (hash.digest('base64') !== pkg.sha512) throw new Error(`${pkg.name} arrived damaged (checksum mismatch). Try again.`);
      const files = await extractTgz(archive, path.join(building, 'node_modules', pkg.name), (f) => pkg.keep(f, platform, arch));
      if (!files) throw new Error(`${pkg.name} has no files for ${platform} ${arch}.`);
      await fs.promises.rm(archive, { force: true });
      before += pkg.size;
      progress(before, total);
    }
    const versions = Object.fromEntries(packages.map((p) => [p.name, p.version]));
    await fs.promises.writeFile(path.join(building, MARKER), JSON.stringify({ platform, arch, packages: versions }, null, 2));
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.rename(building, dir);
  } catch (err) {
    await fs.promises.rm(building, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return dir;
}

/**
 * Unpacks the regular files of an npm package archive that `keep` wants into `dest`, and returns how
 * many. Paths lose their first folder ("package/"). Links and other special entries are never
 * written, and a path that would leave `dest` stops the whole thing.
 */
export async function extractTgz(archive: string, dest: string, keep: (file: string) => boolean): Promise<number> {
  const root = path.resolve(dest);
  const input = fs.createReadStream(archive).pipe(zlib.createGunzip());
  let buf: Buffer = Buffer.alloc(0);
  let count = 0;
  /** The entry being read: bytes of content left, padding after it, and where they go (if anywhere). */
  let entry: { left: number; pad: number; out?: fs.WriteStream; name?: { type: string; parts: Buffer[] } } | undefined;
  /** A long path for the next entry, from a GNU "L" entry or a pax "path=" record. */
  let longName: string | undefined;
  let ended = false;

  const write = (out: fs.WriteStream, data: Buffer) =>
    new Promise<void>((resolve, reject) => out.write(data, (err) => (err ? reject(err) : resolve())));
  const close = (out: fs.WriteStream) => new Promise<void>((resolve) => out.end(() => resolve()));

  try {
    for await (const chunk of input as AsyncIterable<Buffer>) {
      if (ended) continue;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      for (;;) {
        if (entry) {
          if (entry.left > 0) {
            if (!buf.length) break;
            const data = buf.subarray(0, Math.min(entry.left, buf.length));
            if (entry.out) await write(entry.out, data);
            else if (entry.name) entry.name.parts.push(Buffer.from(data));
            entry.left -= data.length;
            buf = buf.subarray(data.length);
            continue;
          }
          if (buf.length < entry.pad) break;
          buf = buf.subarray(entry.pad);
          if (entry.out) await close(entry.out);
          if (entry.name) {
            const body = Buffer.concat(entry.name.parts).toString('utf8');
            if (entry.name.type === 'L') longName = body.replace(/\0+$/, '');
            else longName = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body)?.[1] ?? longName;
          }
          entry = undefined;
        }
        if (buf.length < 512) break;
        const header = buf.subarray(0, 512);
        buf = buf.subarray(512);
        if (header.every((b) => b === 0)) { // the end of the archive
          ended = true;
          break;
        }
        const text = (from: number, length: number) => {
          const end = header.indexOf(0, from);
          return header.toString('utf8', from, end >= from && end < from + length ? end : from + length);
        };
        const size = parseInt(text(124, 12).trim() || '0', 8);
        if (!Number.isFinite(size) || size < 0) throw new Error('The archive is damaged.');
        const type = String.fromCharCode(header[156] || 48);
        entry = { left: size, pad: (512 - (size % 512)) % 512 };
        if (type === 'L' || type === 'x') {
          if (size > 64 * 1024) throw new Error('The archive is damaged.');
          entry.name = { type, parts: [] };
          continue;
        }
        const prefix = text(345, 155);
        const name = longName ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100));
        longName = undefined;
        const inside = name.split('/').slice(1).join('/');
        if (type !== '0' || !inside || !keep(inside)) continue; // only regular files that are wanted
        const target = path.resolve(root, inside);
        if (inside.split('/').includes('..') || path.isAbsolute(inside) || !target.startsWith(root + path.sep)) {
          throw new Error(`The archive holds a file outside its folder (${name}).`);
        }
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        entry.out = fs.createWriteStream(target);
        count++;
      }
    }
    if (entry) throw new Error('The archive is cut short.');
  } finally {
    if (entry?.out) await close(entry.out);
    input.destroy();
  }
  return count;
}
