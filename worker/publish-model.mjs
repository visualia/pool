// Puts a model's files on our address and then switches the list to them.
//   node publish-model.mjs <name> [--only app|browser] [--plan] [--local --persist-to <dir>]
// --plan only says what would be copied. Files already there are skipped, so a stopped run can be started again.
// Then: commit src/models.json and deploy. The upscalers' files are made here: app/upscale/publish-weights.mjs.
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { filesOf } from './model-files.mjs';

const args = process.argv.slice(2), here = new URL('.', import.meta.url).pathname;
const after = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
const LIST = `${here}src/models.json`, name = args[0], only = after('--only'), local = args.includes('--local');
const model = JSON.parse(readFileSync(LIST, 'utf8')).models.find((m) => m.name === name);
if (!model) { console.error(`${name}: not in src/models.json`); process.exit(1); }
const files = (await filesOf(model)).filter((f) => !only || f.part === only);
const total = files.reduce((n, f) => n + (f.size ?? f.text.length), 0);
console.log(`${name}: ${files.length} files, ${(total / 1e9).toFixed(2)} GB`);
if (args.includes('--plan') || !files.length) process.exit(0);

const PORT = 8911, PART = 256 * 1024 * 1024, WHOLE = 4 * 1024 ** 3;
const dev = spawn('npx', ['wrangler', 'dev', '--config', `${here}publish/wrangler.jsonc`, '--port', String(PORT), ...(local ? ['--local', '--persist-to', after('--persist-to')] : ['--remote'])], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
let log = ''; dev.stdout.on('data', (d) => { log += d; }); dev.stderr.on('data', (d) => { log += d; });
const stop = () => { try { process.kill(-dev.pid); } catch { /* it has stopped */ } };
process.on('exit', stop); process.on('SIGINT', () => process.exit(130));

async function ask(body) {
  for (let i = 1; ; i++) {
    const res = await fetch(`http://127.0.0.1:${PORT}`, { method: 'POST', body: JSON.stringify(body) }).catch((e) => ({ ok: false, text: async () => String(e.message) }));
    if (res.ok) return res.json();
    const why = await res.text();
    if (i === 4) throw new Error(`${body.key}: ${why.slice(0, 200)}`);
    await new Promise((r) => setTimeout(r, 2000 * i));
  }
}
async function each(items, n, work) { const queue = [...items]; await Promise.all(Array.from({ length: n }, async () => { for (let x; (x = queue.shift());) await work(x); })); }

try {
  for (let i = 0; !(await fetch(`http://127.0.0.1:${PORT}`).then((r) => r.ok, () => false)); i++) {
    if (i > 60) throw new Error(`the copier did not start:\n${log.slice(-600)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  let done = 0, skipped = 0;
  await each(files.filter((f) => !f.text), 6, async (f) => {
    if ((await ask({ do: 'head', key: f.key })).size === f.size) skipped++;
    else if (f.size <= WHOLE) await ask({ do: 'copy', ...f });
    else {
      const { uploadId } = await ask({ do: 'start', key: f.key }), parts = [];
      await each(Array.from({ length: Math.ceil(f.size / PART) }, (_, i) => i), 4, async (i) => {
        parts[i] = await ask({ do: 'part', key: f.key, url: f.url, uploadId, part: i + 1, from: i * PART, size: Math.min(PART, f.size - i * PART) });
      });
      await ask({ do: 'finish', key: f.key, uploadId, parts, sha256: f.sha256 });
    }
    done += f.size;
    process.stdout.write(`\r${(done / 1e9).toFixed(2)} of ${(total / 1e9).toFixed(2)} GB   `);
  });
  for (const f of files.filter((x) => x.text)) await ask({ do: 'text', key: f.key, text: f.text }); // manifests last: they name the rest
  for (const f of files) if ((await ask({ do: 'head', key: f.key })).size !== (f.size ?? f.text.length)) throw new Error(`${f.key} is not there`);
  console.log(`\nall there${skipped ? `, ${skipped} were already` : ''}`);
  if (!local) {
    // One flag per place, on this model's own lines, so the file keeps its layout.
    let s = readFileSync(LIST, 'utf8');
    const start = s.indexOf(`"name": "${name}"`), next = s.indexOf('\n    { "name"', start), end = next < 0 ? s.length : next;
    let block = s.slice(start, end);
    for (const place of new Set(files.map((f) => f.part))) block = block.replace(new RegExp(`("${place}": \\{[^}]*?"ours": )false`), '$1true');
    s = s.slice(0, start) + block + s.slice(end);
    JSON.parse(s); writeFileSync(LIST, s);
    execFileSync(process.execPath, [`${here}built-in.mjs`], { stdio: 'inherit' });
    console.log('src/models.json now uses our address. Commit it and deploy.');
  }
} catch (err) { console.error(`\n${err.message}`); process.exitCode = 1; } finally { stop(); }
