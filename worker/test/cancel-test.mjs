// node worker/test/cancel-test.mjs
//
// The asker leaves before the answer: the Pool Durable Object from src/index.js,
// run in Node with a stand-in for `cloudflare:workers`, behind the gateway's
// door (ForGateway) as it is live. The request's signal aborts, the worker gets
// `cancel`, it is free for the next job, and nothing is counted as failed.
// Needs no network, no wrangler and no model.

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const STUB = `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:workers') return { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true };
    return next(specifier, context);
  },
});
globalThis.WebSocketRequestResponsePair = class {};
const { Pool, ForGateway } = await import('../src/index.js');

class Socket {
  constructor(person) { this.sent = []; this.attachment = { person, models: [], job: null, last: 0 }; }
  send(s) { this.sent.push(JSON.parse(s)); }
  serializeAttachment(a) { this.attachment = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  close() {}
}
const sockets = [];
const ctx = { setWebSocketAutoResponse() {}, getWebSockets: () => sockets };
const pool = new Pool(ctx, {});
const env = { POOL: { idFromName: (n) => n, get: () => ({ fetch: (url, init) => pool.fetch(new Request(url, init)) }) } };
const door = new ForGateway(ctx, env);

const node = new Socket('node-person');
sockets.push(node);
const say = (frame) => pool.webSocketMessage(node, JSON.stringify(frame));
await say({ type: 'hello', kind: 'node', models: ['clef-flash', 'upscale-fast', 'chilloutmix', 'birefnet-lite', 'depth-anything-v2-small'] });

const ask = (path, body, signal) => door.fetch(new Request(`https://pool${path}`, { method: 'POST', headers: { 'x-visualia-school': 'eka' }, body: JSON.stringify(body), signal }));
const jobs = () => node.sent.filter((f) => f.type === 'job');
const cancels = () => node.sent.filter((f) => f.type === 'cancel');
const until = async (what, ok) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 5)); } throw new Error(`never: ${what}`); };
const PICTURE = 'iVBORw0KGgo=';
const KINDS = [
  ['/decide', { model: 'clef-flash', state: 'It rains.', questions: { wet: 'bool' } }],
  ['/upscale', { model: 'upscale-fast', image: PICTURE }],
  ['/image', { model: 'chilloutmix', prompt: 'a bog' }],
  ['/cutout', { model: 'birefnet-lite', image: PICTURE }],
  ['/depth', { model: 'depth-anything-v2-small', image: PICTURE }],
];

for (const [path, body] of KINDS) {
  // ---- the asker leaves while the worker works ----
  const before = jobs().length, control = new AbortController();
  const answer = ask(path, body, control.signal).catch(() => null);
  await until(`${path}: the job reaches the worker`, () => jobs().length === before + 1);
  const job = jobs().at(-1);
  assert.equal(job.kind, path.slice(1));
  assert.equal(pool.status().busy, 1);
  control.abort();
  await until(`${path}: cancel`, () => cancels().at(-1)?.id === job.id);
  await answer;
  assert.equal(pool.status().busy, 0, `${path}: the worker is free again`);
  assert.deepEqual(pool.status().running, []);

  // ---- what the worker still sends for it is ignored, and the next job is served ----
  await say({ type: 'done', id: job.id, image: PICTURE, answers: {} });
  const next = ask(path, body, new AbortController().signal);
  await until(`${path}: the next job`, () => jobs().length === before + 2);
  await say({ type: 'done', id: jobs().at(-1).id, image: PICTURE, answers: { wet: true }, width: 1, height: 1 });
  assert.equal((await next).status, 200);
}
// ---- a chat, before its first word ----
{
  await say({ type: 'hello', kind: 'node', models: ['qwen3.5-9b', 'upscale-fast'] });
  const control = new AbortController();
  const res = await ask('/job', { model: 'qwen3.5-9b', input: { messages: [{ role: 'user', content: 'Hi' }] } }, control.signal);
  const job = jobs().at(-1), text = res.text();
  control.abort();
  await until('chat: cancel', () => cancels().at(-1)?.id === job.id);
  assert.ok(!(await text).includes('pool_error'), 'a chat that was stopped has not failed');
  assert.equal(pool.status().busy, 0);
}
const stopped = KINDS.length + 1;
assert.equal(cancels().length, stopped, 'one cancel for each stopped job, none for the finished ones');
assert.deepEqual(pool.status().not_served, [], 'a stopped job is not a failed one');

// ---- the asker left before a worker was asked: no job at all ----
const n = jobs().length;
const gone = await pool.fetch(new Request('https://pool/upscale', { method: 'POST', body: JSON.stringify(KINDS[1][1]), signal: AbortSignal.abort() })).catch(() => null);
assert.notEqual(gone?.status, 200);
assert.equal(jobs().length, n);

// ---- an asker who goes after the answer cancels nothing ----
const late = new AbortController();
const served = ask('/upscale', KINDS[1][1], late.signal);
await until('the last job', () => jobs().length === n + 1);
await say({ type: 'done', id: jobs().at(-1).id, image: PICTURE, width: 1, height: 1 });
await (await served).json();
late.abort();
await new Promise((r) => setTimeout(r, 20));
assert.equal(cancels().length, stopped);

console.log('cancel-test: decide, upscale, image, cutout, depth and chat stop when the asker leaves, the worker is free, nothing counted as failed');
