// Makes screenshot.png for the README: the real window (ui/) in Chromium, with
// the app's Rust side answered by fixed, made-up values. No Ollama, key or pool needed.
//
//   node screenshot.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright';
import { MODELS } from '../worker/src/models.js';

const here = new URL('.', import.meta.url).pathname;
const ui = join(here, 'ui');
const conf = JSON.parse(await readFile(join(here, 'src-tauri/tauri.conf.json'), 'utf8'));
const { width, height } = conf.app.windows[0];

execFileSync('npm', ['run', 'prepare-app'], { cwd: here, stdio: 'ignore' });

const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const server = createServer(async (req, res) => {
  const path = normalize(join(ui, new URL(req.url, 'http://x').pathname.replace(/\/$/, '/index.html')));
  if (!path.startsWith(ui)) return res.writeHead(403).end();
  const body = await readFile(path).catch(() => null);
  if (!body) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': types[extname(path)] ?? 'application/octet-stream' }).end(body);
}).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));

const memory = 24;
const models = MODELS.filter((m) => !m.image && !m.depth) /* the app never lists depth: it runs in tabs */.map((m) => ({
  name: m.name, label: m.label, tag: m.tag ?? m.name, gb: m.gb, need_gb: m.need_gb,
  fits: m.need_gb <= memory, disk: true, disk_gb: Math.ceil(m.gb * 1.1 + 10),
  here: ['qwen3.5-9b', 'upscale-fast'].includes(m.name),
}));
const answers = {
  check: { ollama: true, version: '0.13.0', ollama_old: false, ollama_min: '0.0.0', memory_gb: memory, chip: 'Apple M3', mlx: false, models, ready: true },
  has_key: true,
  update_status: { current: conf.version, ready: null, off: false },
  status: { running: true, last: { type: 'joined', person: 'Mari', models: ['qwen3.5-9b'], workers: 4 } },
};

// Playwright's own Chromium if downloaded, else the installed Google Chrome.
const browser = await chromium.launch().catch(() => chromium.launch({ channel: 'chrome' }));
try {
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, colorScheme: 'light' });
  await page.addInitScript((answers) => {
    const handlers = {};
    window.__TAURI__ = {
      core: { invoke: async (cmd) => answers[cmd] ?? null },
      event: { listen: async (name, fn) => { (handlers[name] ??= []).push(fn); } },
    };
    window.__emit = (name, payload) => (handlers[name] ?? []).forEach((fn) => fn({ payload }));
  }, answers);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => document.getElementById('toggle')?.textContent && !document.getElementById('pool').hidden);
  await page.evaluate(() => {
    const at = (minutesAgo) => Date.now() - minutesAgo * 60_000;
    const jobs = [
      { t: at(41), kind: 'chat', model: 'pool/qwen3.5-9b', tokens: 612, seconds: 14.2, energy_j: 310 },
      { t: at(33), kind: 'upscale', model: 'pool/upscale-fast', tokens: null, seconds: 2.4, energy_j: 41 },
      { t: at(18), kind: 'chat', model: 'pool/qwen3.5-9b', tokens: 1184, seconds: 26.9, energy_j: 590 },
      { t: at(6), kind: 'chat', model: 'pool/qwen3.5-9b', tokens: 347, seconds: 8.1, energy_j: 176 },
    ];
    for (const j of jobs) window.__emit('worker', { type: 'job', ...j });
    window.__emit('worker', { type: 'joined', person: 'Mari' });
    window.__emit('worker', { type: 'live', mem_used_gb: 14.2, mem_total_gb: 24, c: 61, pause_c: 75, watts: 18.4 });
  });
  await page.screenshot({ path: join(here, 'screenshot.png'), fullPage: true });
} finally {
  await browser.close();
  server.close();
}
console.log('wrote app/screenshot.png');
