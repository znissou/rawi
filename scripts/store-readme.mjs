// Writes README.store.md, the README that goes into the package.
//
// GitHub plays the demo video from the address on its own line in README.md. The VS Code
// Marketplace and Open VSX can't play video, and that address only works inside GitHub's own
// pages, so the package shows a poster image that links to the README on GitHub instead.
import fs from 'node:fs';

const VIDEO = /^https:\/\/github\.com\/user-attachments\/assets\/[0-9a-f-]+$/;
const POSTER =
  '[![Watch the 30-second demo, with sound, on GitHub](docs/images/demo.png)](https://github.com/znissou/rawi#readme)';

const lines = fs.readFileSync('README.md', 'utf8').split(/\r?\n/);
const found = lines.filter((line) => VIDEO.test(line.trim()));
if (found.length !== 1) {
  throw new Error(`README.md should hold the demo video's address on one line of its own; found ${found.length}.`);
}
const store = lines.map((line) => (VIDEO.test(line.trim()) ? POSTER : line)).join('\n');
fs.writeFileSync('README.store.md', store);
console.log('README.store.md written: the video line became the poster.');
