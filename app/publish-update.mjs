// Publishes one version of the app for the Mac, Windows and Linux (plans/worker-app.md step 4):
// signs each file with the update key, uploads them to the R2 bucket the pool serves at
// https://pool.visualia.space/app/, then latest.json last, so an app never sees a manifest
// whose file is missing. Apps install it only when someone clicks Update; /app/download/<platform>
// gives the same files to new people.
//
//   node publish-update.mjs --mac "Visualia Pool.app.tar.gz" --windows <…-setup.exe> --linux <….AppImage> --notes "what changed" [--local]
//
// The files come from the CI run of the release (README.md, "Publish a release"). All three at once: the
// manifest has one version. A platform left out is not offered at all; the script asks for --partial then.
// --local writes to `wrangler dev`'s R2 instead (worker, port 8787), for tests; VERSION=x.y.z names a test build.
// The key: ~/.config/visualia/pool-updater.key, or TAURI_SIGNING_PRIVATE_KEY_PATH (never in the repo).
import { existsSync, readFileSync, writeFileSync, mkdtempSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const here = new URL('.', import.meta.url).pathname;
const arg = (name) => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
const local = process.argv.includes('--local');
const files = [
  ['darwin-aarch64', arg('--mac'), '.app.tar.gz'],
  ['windows-x86_64', arg('--windows'), '-setup.exe'],
  ['linux-x86_64', arg('--linux'), '.AppImage'],
];
const missing = files.filter(([, file]) => !file || !existsSync(file)).map(([platform]) => platform);
if (missing.length === files.length || (missing.length && !process.argv.includes('--partial'))) {
  console.error(`no file for ${missing.join(', ')} (see the top of this script)`);
  process.exit(1);
}
const BASE = local ? 'http://127.0.0.1:8787/app/files' : 'https://pool.visualia.space/app/files';
const version = process.env.VERSION ?? JSON.parse(readFileSync(join(here, 'src-tauri/tauri.conf.json'), 'utf8')).version;
const key = process.env.TAURI_SIGNING_PRIVATE_KEY_PATH ?? join(homedir(), '.config/visualia/pool-updater.key');
const dir = mkdtempSync(join(tmpdir(), 'pool-app-'));

// wrangler runs from worker, whose wrangler.jsonc names the bucket.
const put = (name, file, type) => execFileSync('npx', ['wrangler', 'r2', 'object', 'put', `visualia-pool-app/${name}`, '--file', file, '--content-type', type, local ? '--local' : '--remote'],
  { cwd: join(here, '../worker'), stdio: ['ignore', 'ignore', 'inherit'] });

// Sign everything before anything goes up.
const signed = files.filter(([platform]) => !missing.includes(platform)).map(([platform, file, end]) => {
  const name = `visualia-pool-${version}-${platform}${end}`;
  copyFileSync(resolve(file), join(dir, name));
  execFileSync(process.execPath, [join(here, '../node_modules/@tauri-apps/cli/tauri.js'), 'signer', 'sign', '-f', key, '-p', '', join(dir, name)], { stdio: 'ignore' });
  return { platform, name, signature: readFileSync(join(dir, `${name}.sig`), 'utf8').trim() };
});
for (const { name } of signed) put(`files/${name}`, join(dir, name), 'application/octet-stream');
const platforms = Object.fromEntries(signed.map(({ platform, name, signature }) => [platform, { url: `${BASE}/${name}`, signature }]));
const manifest = join(dir, 'latest.json');
writeFileSync(manifest, JSON.stringify({ version, notes: arg('--notes') ?? '', pub_date: new Date().toISOString(), platforms }, null, 2));
put('latest.json', manifest, 'application/json');
console.log(`published ${version}${local ? ' to wrangler dev' : ''}: ${Object.keys(platforms).join(', ')}`);
