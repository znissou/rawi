// Bundles the extension (dist/extension.js) and the Kokoro worker (dist/kokoro-worker.js).
// ONNX Runtime and the phonemizer are not bundled: rawi downloads them when Kokoro is set up
// (src/kokoro/runtime.ts), and the worker loads them from there.
// Flags: --production (minify, no source maps), --watch.
import * as esbuild from 'esbuild';
import fs from 'fs';

const production = process.argv.includes('--production');
const common = {
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};
const builds = [
  { ...common, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js', external: ['vscode'] },
  { ...common, entryPoints: ['src/kokoro/worker.ts'], outfile: 'dist/kokoro-worker.js' },
];

fs.rmSync('dist/node_modules', { recursive: true, force: true }); // from builds that shipped ONNX Runtime
if (process.argv.includes('--watch')) {
  for (const options of builds) await (await esbuild.context(options)).watch();
} else {
  await Promise.all(builds.map((options) => esbuild.build(options)));
}
