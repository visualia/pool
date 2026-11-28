// node worker/test/tools-test.mjs
//
// An agent's turn through the pool (plans/local-coding.md section 2, join A):
// the Pool Durable Object from src/index.js, run in Node with a stand-in for
// `cloudflare:workers`, and fake workers on fake sockets. A request with tools
// goes to a node worker that said `tools` in its hello, never a tab; the job
// frame carries the tools and the tool messages; the worker's tool calls come
// back whole with done and leave the pool as OpenAI stream chunks. Needs no
// network, no wrangler and no model.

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
const { Pool } = await import('../src/index.js');

// A worker's socket as the Pool sees it: what it was sent, and its attachment.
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

async function join(person, hello, last) {
  const ws = new Socket(person);
  sockets.push(ws);
  await pool.webSocketMessage(ws, JSON.stringify({ type: 'hello', ...hello }));
  ws.attachment.last = last; // who has been idle longest
  return ws;
}
const say = (ws, frame) => pool.webSocketMessage(ws, JSON.stringify(frame));
const ask = (input, model = 'qwen3.5-9b') =>
  pool.fetch(new Request('https://pool/job', { method: 'POST', body: JSON.stringify({ model, input }) }));
const lastJob = (ws) => ws.sent.filter((f) => f.type === 'job').at(-1);

// The pool's stream as the gateway reads it: data events, comments, the end.
async function read(res) {
  const text = await res.text();
  const events = [], comments = [];
  for (const block of text.split('\n\n').filter(Boolean)) {
    if (block.startsWith(':')) comments.push(block);
    else if (block === 'data: [DONE]') events.push('[DONE]');
    else events.push(JSON.parse(block.slice(5)));
  }
  return { events, comments };
}

const WEATHER = { type: 'function', function: { name: 'get_weather', description: 'The weather in a city', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } };

// The tab has been idle longest, so a plain job would go to it first; an old
// app (no `tools` in its hello) has the model too.
const tab = await join('tab-person', { models: ['qwen3.5-9b', 'qwen3-4b'] }, 0);
const old = await join('old-app', { kind: 'node', models: ['qwen3.5-9b'] }, 1);
const node = await join('node-person', { kind: 'node', tools: true, models: ['qwen3.5-9b', 'gemma4-26b'] }, 2);
assert.equal(node.sent[0].type, 'welcome');
assert.equal(node.attachment.tools, true);
assert.equal(tab.attachment.tools, false, 'a tab never takes tools, whatever it says');
assert.equal(old.attachment.tools, false);

// ---- 1. a turn with tools: to the node, the calls back whole --------------------
{
  const res = await ask({
    messages: [
      { role: 'system', content: 'Use the tools.' },
      { role: 'user', content: [{ type: 'text', text: 'Weather in Tartu?' }] },
    ],
    tools: [WEATHER], tool_choice: 'auto', max_tokens: 30_000,
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-pool-served-by'), 'node-person');
  assert.equal(res.headers.get('x-pool-kind'), 'node');
  assert.equal(tab.sent.filter((f) => f.type === 'job').length, 0, 'the tab got nothing');
  const job = lastJob(node);
  assert.deepEqual(job.tools, [WEATHER]);
  assert.equal(job.tool_choice, 'auto');
  assert.equal(job.max_tokens, 16_000, 'capped at the node limit');
  assert.equal(job.messages[1].content, 'Weather in Tartu?', 'text parts become one string');
  await say(node, { type: 'working', id: job.id });
  await say(node, {
    type: 'done', id: job.id, finish_reason: 'tool_calls',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tartu"}' } }],
    usage: { prompt_tokens: 210, completion_tokens: 18, energy_j: 41.5, energy_net_j: 30.2, sys_energy_j: 55, energy_source: 'macmon' },
  });
  const { events, comments } = await read(res);
  assert.deepEqual(comments, [': working'], 'working reaches the gateway as a comment');
  const delta = events[0].choices[0].delta;
  assert.deepEqual(delta.tool_calls, [{ index: 0, id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tartu"}' } }]);
  assert.equal(events[1].choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(events[2].usage, { prompt_tokens: 210, completion_tokens: 18, energy_j: 41.5, energy_net_j: 30.2, sys_energy_j: 55, energy_source: 'macmon' });
  assert.equal(events[3], '[DONE]');
  assert.equal(node.attachment.job, null, 'the node is free again');
}

// ---- 2. the next step: the tool's answer goes back, text comes out --------------
{
  const res = await ask({
    messages: [
      { role: 'user', content: 'Weather in Tartu?' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tartu"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: '-3 C, snow' },
    ],
    tools: [WEATHER],
  });
  const job = lastJob(node);
  assert.deepEqual(job.messages[1], { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Tartu"}' } }] });
  assert.deepEqual(job.messages[2], { role: 'tool', content: '-3 C, snow', tool_call_id: 'call_1' });
  await say(node, { type: 'delta', id: job.id, content: 'Snowy, -3 C.' });
  await say(node, { type: 'done', id: job.id, finish_reason: 'stop', usage: { prompt_tokens: 260, completion_tokens: 6 } });
  const { events } = await read(res);
  assert.equal(events[0].choices[0].delta.content, 'Snowy, -3 C.');
  assert.equal(events[1].choices[0].finish_reason, 'stop');
  assert.equal(events.at(-1), '[DONE]');
}

// ---- 3. a plain chat still goes to the tab, which is idle longest ---------------
{
  const res = await ask({ messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(res.headers.get('x-pool-kind'), 'tab');
  const job = lastJob(tab);
  assert.equal(job.tools, undefined);
  await say(tab, { type: 'delta', id: job.id, content: 'Hello' });
  await say(tab, { type: 'done', id: job.id, finish_reason: 'stop', usage: {} });
  const { events } = await read(res);
  assert.equal(events[0].choices[0].delta.content, 'Hello');
}

// ---- 4. the worker leaves mid-turn: the stream ends with pool_error -------------
{
  const res = await ask({ messages: [{ role: 'user', content: 'Weather?' }], tools: [WEATHER] });
  const job = lastJob(node);
  await say(node, { type: 'delta', id: job.id, content: 'Let me check' });
  await pool.webSocketClose(node);
  const { events } = await read(res);
  assert.equal(events.at(-1).pool_error, 'worker left');
  assert.ok(!events.includes('[DONE]'));
  node.attachment.job = null; // it comes back for the next cases
}

// ---- 5. the worker sends tool calls that are not OpenAI's shape -----------------
{
  const res = await ask({ messages: [{ role: 'user', content: 'Weather?' }], tools: [WEATHER] });
  const job = lastJob(node);
  await say(node, { type: 'done', id: job.id, tool_calls: [{ function: { name: 'get weather!', arguments: {} } }], usage: {} });
  const { events } = await read(res);
  assert.equal(events.at(-1).pool_error, 'worker sent unusable tool calls');
  assert.equal(node.sent.at(-1).type, 'cancel');
}

// ---- 6. refusals, before any worker is asked ------------------------------------
{
  const status = async (input, model) => {
    const res = await ask(input, model);
    return [res.status, (await res.json()).error];
  };
  const user = [{ role: 'user', content: 'Weather?' }];
  assert.deepEqual(await status({ messages: user, tools: [WEATHER] }, 'qwen3-4b'), [422, 'this pool model takes no tools']);
  assert.deepEqual(await status({ messages: user, tools: [{ type: 'function', function: { name: 'no spaces' } }] }), [422, 'these tools are not for the pool']);
  assert.deepEqual(await status({ messages: user, tools: [WEATHER], tool_choice: 'sometimes' }), [422, 'this tool_choice is not for the pool']);
  assert.deepEqual(await status({ messages: user, tools: [WEATHER], response_format: { type: 'json_object' } }), [422, 'tools with a response_format are not for the pool']);
  assert.deepEqual(await status({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] }], tools: [WEATHER] }), [422, 'only plain text messages and tool calls go to the pool']);
  assert.deepEqual(await status({ messages: [{ role: 'user', content: 'x'.repeat(150_001) }], tools: [WEATHER] }), [413, 'prompt too long for the pool']);
  // A history with tool calls is an agent's turn even without tools in this request.
  const sockets0 = sockets.splice(sockets.indexOf(node), 1);
  assert.deepEqual(await status({ messages: [...user, { role: 'tool', tool_call_id: 'call_1', content: 'sunny' }] }), [503, 'no worker online for this model with tools']);
  assert.deepEqual(await status({ messages: user, tools: [WEATHER] }), [503, 'no worker online for this model with tools']);
  sockets.push(...sockets0);
}

console.log('tools-test: 6 cases pass (node only, calls whole, working, worker left, bad calls, refusals)');
