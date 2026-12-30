// Prepares a test of the app updating itself (check.yml, on release branches): signs a finished
// release file with a throwaway key and writes what an older test app needs to find it.
//
//   node update-test.mjs <release file> <platform, e.g. linux-x86_64> <empty folder>
//
// In the folder: the release file, latest.json (serve the folder on 127.0.0.1:8787) and
// old.json, the config for the older app: `tauri build --debug --config <folder>/old.json`.
// Started with VISUALIA_TEST_UPDATE=1, that app installs the release without a click.
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const [file, platform, dir] = process.argv.slice(2);
mkdirSync(dir, { recursive: true });
const tauri = (...args) => execFileSync(process.execPath, [join(here, '../node_modules/@tauri-apps/cli/tauri.js'), ...args], { cwd: here, stdio: 'ignore' });

const key = join(dir, 'throwaway.key');
tauri('signer', 'generate', '--ci', '-f', '-w', key, '-p', 'test');
const name = `new${extname(basename(file))}`;
copyFileSync(file, join(dir, name));
tauri('signer', 'sign', '-f', key, '-p', 'test', join(dir, name));

const { version } = JSON.parse(readFileSync(join(here, 'src-tauri/tauri.conf.json'), 'utf8'));
const signature = readFileSync(join(dir, `${name}.sig`), 'utf8').trim();
writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version, platforms: { [platform]: { url: `http://127.0.0.1:8787/${name}`, signature } } }));
writeFileSync(join(dir, 'old.json'), JSON.stringify({
  version: '0.0.1',
  bundle: { createUpdaterArtifacts: false },
  plugins: { updater: { pubkey: readFileSync(`${key}.pub`, 'utf8').trim(), endpoints: ['http://127.0.0.1:8787/latest.json'], dangerousInsecureTransportProtocol: true } },
}));
console.log(`0.0.1 will find ${version} for ${platform}`);
