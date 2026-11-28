// node worker/test/status-test.mjs
//
// GET /status (README "Status", plans/surfaces.md step 1): the Pool Durable
// Object from src/index.js, run in Node with a stand-in for
// `cloudflare:workers`, and fake workers on fake sockets. Status lists the
// computers, their models, busy or idle, the jobs running and the jobs not
// served, and never a person, a prompt or an answer. Needs no network, no
// wrangler and no model.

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
globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = new Socket(); } };
const { default: site, Pool, ForGateway } = await import('../src/index.js');

class Socket {
  constructor() { this.sent = []; this.attachment = null; }
  send(s) { this.sent.push(JSON.parse(s)); }
  serializeAttachment(a) { this.attachment = structuredClone(a); }
  deserializeAttachment() { return structuredClone(this.attachment); }
  close() {}
}
const sockets = [];
const ctx = { setWebSocketAutoResponse() {}, getWebSockets: () => sockets, acceptWebSocket: (ws) => sockets.push(ws) };
const pool = new Pool(ctx, {});
// Node's Response refuses status 101: connect() builds the socket and its attachment first, which is what we need.
const Real = globalThis.Response;
globalThis.Response = class extends Real { constructor(body, init = {}) { super(body, init.status === 101 ? {} : init); } };

// A worker joins as /connect makes it: the person in the attachment, then hello.
async function join(person, hello) {
  await pool.fetch(new Request('https://pool/connect', { headers: { 'x-pool-person': person } }));
  const ws = sockets.at(-1);
  await pool.webSocketMessage(ws, JSON.stringify({ type: 'hello', ...hello }));
  return ws;
}
const say = (ws, frame) => pool.webSocketMessage(ws, JSON.stringify(frame));
const status = async () => (await pool.fetch(new Request('https://pool/status'))).json();
const lastJob = (ws) => ws.sent.filter((f) => f.type === 'job').at(-1);
const PERSONS = ['eka-teacher', 'eka-student-007'];
const PROMPT = 'a secret prompt about the bog';
const noPeople = (s) => {
  const text = JSON.stringify(s);
  for (const p of [...PERSONS, PROMPT]) assert.ok(!text.includes(p), `status never says ${p}`);
  assert.ok(!/person|served_by/.test(text), 'no person fields');
};

// ---- nobody in: empty, no queue ----
let s = await status();
assert.equal(s.online, 0);
assert.deepEqual(s.computers, []);
assert.deepEqual(s.running, []);
assert.equal(s.queued, 0);
assert.deepEqual(s.not_served, []);
assert.ok(Date.parse(s.at) >= Date.parse(s.since));

// ---- a computer and a tab join; a socket that never said hello is not counted ----
const node = await join(PERSONS[0], { kind: 'node', models: ['qwen3.5-9b', 'upscale-fast'] });
const tab = await join(PERSONS[1], { models: ['qwen3-4b', 'depth-anything-v2-small'] });
await pool.fetch(new Request('https://pool/connect', { headers: { 'x-pool-person': 'eka-quiet' } }));
s = await status();
assert.equal(s.online, 2);
assert.equal(s.busy, 0);
assert.deepEqual(s.computers.map((c) => [c.kind, c.models, c.busy]), [
  ['node', ['qwen3.5-9b', 'upscale-fast'], false],
  ['tab', ['qwen3-4b', 'depth-anything-v2-small'], false],
]);
assert.ok(s.computers.every((c) => /^[0-9a-f]{8}$/.test(c.tag)), 'each computer has a random tag');
assert.notEqual(s.computers[0].tag, s.computers[1].tag);
noPeople(s);

// ---- a chat job runs on the node: busy, running by kind and model ----
const chat = await pool.fetch(new Request('https://pool/job', {
  method: 'POST', body: JSON.stringify({ model: 'qwen3.5-9b', input: { messages: [{ role: 'user', content: PROMPT }], max_tokens: 4000 } }),
}));
assert.equal(chat.status, 200);
s = await status();
assert.equal(s.busy, 1);
assert.deepEqual(s.computers[0].job, { kind: 'chat', model: 'qwen3.5-9b' });
assert.deepEqual(s.running, [{ kind: 'chat', model: 'qwen3.5-9b', n: 1 }]);
noPeople(s);

// ---- a depth job on the tab, while the chat runs ----
const depth = pool.fetch(new Request('https://pool/depth', { method: 'POST', body: JSON.stringify({ model: 'depth-anything-v2-small', image: 'iVBORw0KGgo=' }) }));
await new Promise((r) => setTimeout(r, 0));
s = await status();
assert.equal(s.busy, 2);
assert.deepEqual(s.running.sort((a, b) => a.kind.localeCompare(b.kind)), [
  { kind: 'chat', model: 'qwen3.5-9b', n: 1 },
  { kind: 'depth', model: 'depth-anything-v2-small', n: 1 },
]);
await say(tab, { type: 'done', id: lastJob(tab).id, image: 'iVBORw0KGgo=', width: 1, height: 1 });
assert.equal((await depth).status, 200);

// ---- no free worker: refused at once, counted as not served ----
const busy = await pool.fetch(new Request('https://pool/job', {
  method: 'POST', body: JSON.stringify({ model: 'qwen3.5-9b', input: { messages: [{ role: 'user', content: PROMPT }] } }),
}));
assert.equal(busy.status, 503);
const nobody = await pool.fetch(new Request('https://pool/cutout', { method: 'POST', body: JSON.stringify({ model: 'birefnet-lite', image: 'iVBORw0KGgo=' }) }));
assert.equal(nobody.status, 503);

// ---- the worker fails: counted as failed, the computer is idle again ----
await say(node, { type: 'error', id: lastJob(node).id, message: `out of memory on ${PROMPT}` });
await chat.text();
s = await status();
assert.equal(s.busy, 0);
assert.deepEqual(s.running, []);
assert.deepEqual(s.not_served.sort((a, b) => `${a.kind}${a.reason}`.localeCompare(`${b.kind}${b.reason}`)), [
  { kind: 'chat', model: 'qwen3.5-9b', reason: 'failed', n: 1 },
  { kind: 'chat', model: 'qwen3.5-9b', reason: 'none free', n: 1 },
  { kind: 'cutout', model: 'birefnet-lite', reason: 'none free', n: 1 },
]);
noPeople(s);

// ---- the asker leaves: not a failure ----
const left = await pool.fetch(new Request('https://pool/job', {
  method: 'POST', body: JSON.stringify({ model: 'qwen3.5-9b', input: { messages: [{ role: 'user', content: 'hi' }] } }),
}));
await left.body.cancel();
await new Promise((r) => setTimeout(r, 0));
assert.equal((await status()).not_served.find((x) => x.reason === 'failed').n, 1);
assert.equal((await status()).busy, 0);

// ---- the site's /status: signed in only, the person's own school ----
const asked = [];
const env = {
  SESSION_SECRET: 'test-secret',
  GATEWAY: { person: async (id) => (id === 'eka-student-007' ? { person: id, school: 'eka' } : null) },
  POOL: { idFromName: (n) => n, get: (n) => { asked.push(n); return { fetch: (u, init) => pool.fetch(new Request(u, init)) }; } }, // a stub takes a URL, as a real one does
};
const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('eka-student-007'));
const cookie = `__Host-pool=eka-student-007.${Buffer.from(mac).toString('base64url')}`;

const anon = await site.fetch(new Request('https://pool.visualia.space/status'), env);
assert.equal(anon.status, 401);
const signed = await site.fetch(new Request('https://pool.visualia.space/status', { headers: { cookie } }), env);
assert.equal(signed.status, 200);
assert.equal(signed.headers.get('cache-control'), 'no-store');
assert.equal((await signed.json()).online, 2);
assert.deepEqual(asked, ['eka']);

// ---- the gateway's door: status(school) ----
const door = new ForGateway(ctx, env);
assert.equal((await door.status('eka')).online, 2);
assert.equal(await door.status(''), null);

console.log('status: computers, models, busy, running and not served, no people or prompts: ok');
