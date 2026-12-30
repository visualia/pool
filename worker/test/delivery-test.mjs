// Model files and the registry (src/files.js) with a real Ollama, and the lists (src/lists.js).
//   node test/delivery-test.mjs            the routes and lists alone
//   OLLAMA_TEST=1 node test/delivery-test.mjs   also: a second Ollama with an empty folder pulls a small model
//                                          through them (46 MB from ollama.com the first time)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { filesOf } from '../model-files.mjs';
import { modelFile, registry } from '../src/files.js';
import { MODELS, appList, browserList } from '../src/lists.js';

// R2, as much of it as files.js uses
const store = new Map();
const bucket = {
  head: async (k) => (store.has(k) ? { size: store.get(k).length } : null),
  get: async (k, o) => { const b = store.get(k); if (!b) return null; const { offset = 0, length = b.length } = o?.range ?? {}; return { size: b.length, body: new Blob([b.subarray(offset, offset + length)]).stream() }; },
};
const ask = (path, init) => { const url = new URL(`https://x${path}`); const r = new Request(url, init); return path.startsWith('/v2') ? registry(r, url, bucket, 'https://files') : modelFile(r, url, bucket); };

// the lists
const app = appList();
assert.ok(app.length <= 8, 'installed apps take at most 8 models');
assert.deepEqual(JSON.parse(readFileSync(new URL('../../app/pool-core/src/models.json', import.meta.url), 'utf8')), { models: app }, 'the app\'s built-in copy is old: node worker/built-in.mjs');
for (const m of app) assert.ok(m.file ? m.sha256.length === 64 : m.tag, `${m.name}: a file with its SHA-256, or an Ollama tag`);
assert.equal(new Set(MODELS.map((m) => m.name)).size, MODELS.length);
for (const m of browserList()) assert.ok(m.file || m.webllm, `${m.name}: a file or a WebLLM model`);

// the routes
const d = 'a'.repeat(64);
store.set(`models/blobs/sha256-${d}`, Buffer.from('0123456789'));
store.set('models/ollama/m/1/manifest.json', Buffer.from('{"plain":1}')); store.set('models/ollama/m/1/list.json', Buffer.from('{"list":1}'));
let r = await ask(`/models/blobs/sha256-${d}`, { headers: { range: 'bytes=2-4' } });
assert.deepEqual([r.status, r.headers.get('content-range'), await r.text()], [206, 'bytes 2-4/10', '234']);
r = await ask(`/models/blobs/sha256-${d}`, { headers: { range: 'bytes=8-99' } }); assert.equal(await r.text(), '89');
assert.equal((await ask(`/models/blobs/sha256-${d}`, { headers: { range: 'bytes=10-' } })).status, 416);
r = await ask(`/v2/pool/m/blobs/sha256:${d}`); assert.deepEqual([r.status, r.headers.get('location')], [307, `https://files/models/blobs/sha256-${d}`]);
assert.equal((await ask(`/v2/pool/m/blobs/sha256:${d}`, { method: 'HEAD' })).headers.get('content-length'), '10');
assert.equal(await (await ask('/v2/pool/m/manifests/1')).text(), '{"plain":1}');
assert.equal(await (await ask('/v2/pool/m/manifests/1', { headers: { accept: 'application/vnd.ollama.manifest.list.v2+json' } })).text(), '{"list":1}');
for (const bad of ['/models/blobs/../../latest.json', '/models/latest.json', '/v2/pool/m/manifests/2', '/v2/other/m/manifests/1']) assert.equal((await ask(bad)).status, 404, bad);
assert.equal((await ask('/v2/pool/m/blobs/uploads/', { method: 'POST' })).status, 405);
console.log('delivery-test: lists and routes pass');

if (process.env.OLLAMA_TEST) {
  const tag = process.env.OLLAMA_TEST === '1' ? 'all-minilm:22m' : process.env.OLLAMA_TEST, dir = mkdtempSync(`${tmpdir()}/ollama-`), asked = [];
  for (const f of await filesOf({ app: { tag, source: { ollama: tag } } })) store.set(f.key, f.text ? Buffer.from(f.text) : Buffer.from(await (await fetch(f.url)).arrayBuffer()));
  const server = createServer(async (q, a) => { // 127.0.0.1 is the registry, localhost the files
    asked.push(`${q.method} ${q.url}`);
    const url = new URL(q.url, 'http://x'), req = new Request(url, { method: q.method, headers: q.headers });
    const res = await (q.url.startsWith('/v2') ? registry(req, url, bucket, 'http://localhost:8901') : modelFile(req, url, bucket));
    a.writeHead(res.status, Object.fromEntries(res.headers)); if (res.body) Readable.fromWeb(res.body).pipe(a); else a.end();
  }).listen(8901, '::');
  const ollama = spawn('ollama', ['serve'], { env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11502', OLLAMA_MODELS: dir }, stdio: 'ignore' });
  const call = (path, body, method = 'POST') => fetch(`http://127.0.0.1:11502/api/${path}`, { method, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 40 && !(await fetch('http://127.0.0.1:11502').then((x) => x.ok, () => false)); i++) await new Promise((x) => setTimeout(x, 250));
    const from = `http://127.0.0.1:8901/pool/${tag}`, pull = async () => (await (await call('pull', { model: from, insecure: true })).text()).trim().split('\n').at(-1);
    assert.equal(await pull(), '{"status":"success"}');
    const [{ name }] = (await (await fetch('http://127.0.0.1:11502/api/tags')).json()).models;
    assert.equal((await call('copy', { source: name, destination: tag })).status, 200);
    assert.equal((await call('delete', { model: name }, 'DELETE')).status, 200);
    asked.length = 0;
    assert.equal(await pull(), '{"status":"success"}');
    assert.ok(!asked.some((x) => x.startsWith('GET /models/')), 'files already here are not downloaded again');
    console.log(`delivery-test: Ollama pulled ${tag} from us, kept it under its usual name, and downloaded nothing the second time`);
  } finally { ollama.kill(); server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); }
}
