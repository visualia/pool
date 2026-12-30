// Copies the two libraries the Join page runs from node_modules to public/lib/ (git-ignored), so the page
// loads them from pool.visualia.space and no CDN. package.json pins the versions and package-lock.json their
// hashes. The version is in each path, so browsers can keep the files (src/index.js, LIB).
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const require = createRequire(import.meta.url);
const pins = JSON.parse(readFileSync(`${here}package.json`, 'utf8')).devDependencies;
const page = readFileSync(`${here}public/join.html`, 'utf8');
const LIBS = [
  ['@mlc-ai/web-llm', 'web-llm', { 'lib/index.js': 'index.js', LICENSE: 'LICENSE' }],
  ['onnxruntime-web', 'onnxruntime-web', { 'dist/ort.wasm.min.mjs': 'ort.wasm.min.mjs', 'dist/ort-wasm-simd-threaded.mjs': 'ort-wasm-simd-threaded.mjs', 'dist/ort-wasm-simd-threaded.wasm': 'ort-wasm-simd-threaded.wasm' }],
];

rmSync(`${here}public/lib`, { recursive: true, force: true });
for (const [name, folder, files] of LIBS) {
  const from = require.resolve.paths(name).map((p) => `${p}/${name}`).find((p) => { try { return readFileSync(`${p}/package.json`); } catch { return false; } });
  const version = from && JSON.parse(readFileSync(`${from}/package.json`, 'utf8')).version;
  const path = `/lib/${folder}-${pins[name]}/`;
  if (version !== pins[name] || !page.includes(path)) {
    console.error(`${name}: package.json says ${pins[name]}, installed ${version ?? 'nothing'}, join.html ${page.includes(path) ? 'agrees' : `has no ${path}`}`);
    process.exit(1);
  }
  for (const [file, as] of Object.entries(files)) {
    mkdirSync(dirname(`${here}public${path}${as}`), { recursive: true });
    cpSync(`${from}/${file}`, `${here}public${path}${as}`);
  }
}
console.log(`public/lib: ${LIBS.map(([name]) => `${name} ${pins[name]}`).join(', ')}`);
