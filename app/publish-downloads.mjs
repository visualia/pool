// Puts the Windows and Linux apps, built by CI, up for download at
// https://pool.visualia.space/app/download/windows-x86_64 and /linux-x86_64.
// They don't update themselves: `downloads.json` is not the manifest the app reads.
//
//   node publish-downloads.mjs [--windows <visualia-pool.exe>] [--linux <visualia-pool.AppImage>] [--local]
//
// A platform left out keeps the file it has.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const local = process.argv.includes('--local');
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const files = [['windows-x86_64', arg('--windows'), 'exe'], ['linux-x86_64', arg('--linux'), 'AppImage']].filter(([, file]) => file);
if (!files.length) { console.error('usage: node publish-downloads.mjs [--windows <exe>] [--linux <AppImage>] [--local]'); process.exit(1); }
const BASE = local ? 'http://127.0.0.1:8787/app/files' : 'https://pool.visualia.space/app/files';
const { version } = JSON.parse(readFileSync(join(here, 'src-tauri/tauri.conf.json'), 'utf8'));

const put = (key, file, type) => execFileSync('npx', ['wrangler', 'r2', 'object', 'put', `visualia-pool-app/${key}`, '--file', resolve(file), '--content-type', type, local ? '--local' : '--remote'],
  { cwd: join(here, '../worker'), stdio: ['ignore', 'ignore', 'inherit'] });

const list = join(mkdtempSync(join(tmpdir(), 'pool-app-')), 'downloads.json');
let platforms = {};
try {
  execFileSync('npx', ['wrangler', 'r2', 'object', 'get', 'visualia-pool-app/downloads.json', '--file', list, local ? '--local' : '--remote'], { cwd: join(here, '../worker'), stdio: 'pipe' });
  ({ platforms } = JSON.parse(readFileSync(list, 'utf8')));
} catch (e) {
  if (!/does not exist/.test(`${e.stderr}${e.stdout}`)) throw e; // the first publish has no list yet
}
for (const [platform, file, end] of files) {
  const name = `visualia-pool-${version}-${platform}.${end}`;
  put(`files/${name}`, file, 'application/octet-stream');
  platforms[platform] = { version, url: `${BASE}/${name}` };
  console.log(`${BASE}/${name}`);
}
writeFileSync(list, JSON.stringify({ platforms }, null, 2));
put('downloads.json', list, 'application/json');
console.log(`published ${version} for download`);
