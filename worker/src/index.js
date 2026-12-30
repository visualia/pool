// visualia pool: shared compute that connects out only (plans/pool.md).
//
// GET  /join      the pool page: sign in with a course key, then "Join the pool"
// GET  /share     old address, redirects to /join
// POST /login     course key (form body, never the URL) -> signed host-only cookie
// POST /logout
// GET  /me        { person, school } for the signed-in person, else 401
// GET  /connect   WebSocket upgrade: a worker (a tab, or visualia-pool-cli / the app) joins its own school's Pool
// GET  /status    what the signed-in person's school Pool is doing now: computers, models, jobs (Pool.status)
//
// The gateway reaches the pool only through a service binding (entrypoint
// ForGateway), never over the internet. One Pool Durable Object per school
// holds the open worker sockets and relays jobs. Nothing about a job is stored:
// the prompt passes through memory to one worker, the tokens pass back.

import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { MODELS, REGISTRY, BROWSER_HOSTS, appList, browserList } from './lists.js';
import { file, modelFile, registry } from './files.js';

const COOKIE = '__Host-pool';
const FIRST_MS = 30_000;     // a worker must start answering within this
const IDLE_MS = 15_000;      // ...and not go quiet for longer than this between tokens
// A worker that is busy without words to send (reading a long prompt, writing a
// tool call, which Ollama sends whole) says { working } every few seconds; that
// keeps a job alive for at most this long in all.
const WORKING_MS = 900_000;
// Per model: characters in, tokens out, characters back (a worker sending more is
// cut off). The tab models have a 4,096-token context; the node models can make
// whole pages. `tools`: characters in (messages and tool definitions) for an
// agent's turn with tools, which only node models take, and only on a worker
// that said it can (hello `tools`); the app gives those turns a 64k context
// (pool-core TOOL_CTX). 16,000 tokens out is the studio's page turn
// (plans/local-coding.md section 2).
const LIMITS = {
  'qwen2.5-1.5b': { prompt: 12_000, tokens: 2048, out: 32_000 },
  'qwen3-4b': { prompt: 12_000, tokens: 2048, out: 32_000 },
  'qwen3.5-4b': { prompt: 12_000, tokens: 2048, out: 32_000 },
  'qwen3.5-9b': { prompt: 48_000, tokens: 16_000, out: 128_000, tools: 150_000 },
  'gemma4-26b': { prompt: 48_000, tokens: 16_000, out: 128_000, tools: 150_000 },
};
const MAX_TOOLS = 64;        // tool definitions in one request
const MAX_CALLS = 16;        // tool calls in one answer
// A tab has a 4,096-token context whatever the model, so a node model's job
// goes to a tab only when it fits these (qwen3.5-9b runs in tabs and on nodes).
const TAB = { prompt: 12_000, tokens: 2048 };
// Decision models answer /v1/decide (state + typed questions -> answers), one
// JSON reply, no stream. Loaded when asked: a cold start takes 8-18 s.
const DECIDE = { 'clef-flash': { prompt: 32_000, out: 32_000 } };
const DECIDE_MS = 40_000;    // the whole answer, model load included
// Upscalers (Real-ESRGAN in the Visualia Pool app, no Ollama): a picture in,
// 4x back as a JPEG, base64 both ways. The app takes at most 640x640.
const UPSCALE = new Set(MODELS.filter((m) => m.work === 'upscale').map((m) => m.name));
const UPSCALE_IN = 4_000_000;   // base64 characters in (about 3 MB)
const UPSCALE_OUT = 24_000_000; // ...and back
const UPSCALE_MS = 120_000;     // the whole job, model load and tuning included
// Picture models (Stable Diffusion in the Visualia Pool app, through sd-cli): a
// prompt in, one picture back, base64. The models with `app.image` in
// models.json, by name; `side` is the largest side the model draws.
const IMAGE = new Map(MODELS.filter((m) => m.app?.image).map((m) => [m.name, m.app.image]));
const IMAGE_PROMPT = 1000;      // characters
const IMAGE_OUT = 6_000_000;    // base64 characters back (a PNG, about 4.5 MB)
const IMAGE_MS = 180_000;       // the whole job, model load included (the app stops at 170 s)
// Background removers (the pool3d helper in the Visualia Pool app): a picture
// in, the same picture as a PNG with alpha back, base64 (plans/pool-3d.md).
const CUTOUT = new Set(MODELS.filter((m) => m.work === 'cutout').map((m) => m.name));
const CUTOUT_OUT = 6_000_000;   // base64 characters back (a 1024-pixel PNG with alpha is well under)
const CUTOUT_MS = 60_000;       // the whole job, model load included (the app stops at 50 s)
// Depth (Depth Anything V2 small, plans/pool-3d.md section 12): a picture in, a
// grey PNG back (near = white), base64. Tabs take it (join.html, public/depth.js),
// about 3 s a picture on one thread; the app does not offer it yet.
const DEPTH = new Set(MODELS.filter((m) => m.work === 'depth').map((m) => m.name));
const DEPTH_OUT = 2_000_000;    // base64 characters back (a grey PNG at the picture's size)
const DEPTH_MS = 60_000;        // the whole job, model download included
const LEFT = 'caller left';
const MAX_SCHEMA = 8_000;    // characters of JSON schema

// ---- the gateway's door ---------------------------------------------------------

// Reachable only through a service binding with `entrypoint: "ForGateway"`.
// The gateway has already checked the asker's key; it sends the school (to pick
// the right Pool) and the job, and nothing about who asked.
export class ForGateway extends WorkerEntrypoint {
  // The model list is the pool's; the gateway serves only the pool/ names on it.
  // What the gateway reads: name, and what it is for (`file`: not a chat model).
  models() {
    return MODELS.map(({ name, work, file, app }) => ({ name, work, ...(file ? { file } : {}), ...(app?.image ? { image: app.image } : {}), ...(['decide', 'cutout', 'depth'].includes(work) ? { [work]: true } : {}) }));
  }

  // What the school's Pool is doing now (Pool.status): no prompts, no people.
  async status(school) {
    if (typeof school !== 'string' || !school) return null;
    const pool = this.env.POOL.get(this.env.POOL.idFromName(school));
    return (await pool.fetch('https://pool/status')).json();
  }

  async fetch(request) {
    const school = request.headers.get('x-visualia-school');
    if (!school) return json({ error: 'no school' }, 400);
    const pool = this.env.POOL.get(this.env.POOL.idFromName(school));
    const asked = new URL(request.url).pathname;
    const path = ['/decide', '/upscale', '/image', '/cutout', '/depth'].includes(asked) ? asked : '/job';
    // The signal goes along by hand: when the asker leaves, the Pool stops the job.
    return pool.fetch(`https://pool${path}`, { method: 'POST', body: await request.text(), signal: request.signal });
  }
}

// ---- the public side: the pool page, sign in, connect ------------------------------

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.hostname === REGISTRY) return await registry(request, url, env.APP, `https://${env.HOST}`);
      if (url.pathname === '/' || url.pathname === '/share') return Response.redirect(`${url.origin}/join`, 301);
      if (url.pathname === '/join') return joinPage(request, env);
      if (url.pathname === '/login' && request.method === 'POST') return await login(request, env);
      if (url.pathname === '/logout' && request.method === 'POST') return logout(request, env);
      if (url.pathname === '/me') {
        const who = await session(request, env);
        return who ? json(who) : json({ error: 'not signed in' }, 401);
      }
      if (url.pathname === '/connect') return await connect(request, env);
      if (url.pathname === '/status' && request.method === 'GET') {
        const who = await session(request, env);
        if (!who) return json({ error: 'not signed in' }, 401);
        const pool = env.POOL.get(env.POOL.idFromName(who.school));
        return json(await (await pool.fetch('https://pool/status')).json(), 200, { 'cache-control': 'no-store' });
      }
      if (url.pathname === '/models' && request.method === 'GET') return json({ models: browserList() }, 200, { 'cache-control': 'public, max-age=300' });
      if (url.pathname.startsWith('/models/') && ['GET', 'HEAD'].includes(request.method)) return await modelFile(request, url, env.APP);
      if (url.pathname.startsWith('/app/') && ['GET', 'HEAD'].includes(request.method)) return await appUpdate(request, url, env);
      const file = await env.ASSETS.fetch(request); // visualia.css
      if (!url.pathname.startsWith('/lib/') || !file.ok) return file;
      // LIB: the Join page's libraries (copy-lib.mjs). The version is in the path, so a browser keeps them.
      const headers = new Headers(file.headers);
      headers.set('cache-control', 'public, max-age=31536000, immutable');
      return new Response(file.body, { status: file.status, headers });
    } catch (err) {
      return json({ error: 'pool error', detail: String(err?.message ?? err) }, 500);
    }
  },
};

// ---- updates for the Visualia Pool app (plans/worker-app.md step 4) ------------------
// R2 bucket APP holds `latest.json` (Tauri's manifest: version, notes, pub_date,
// platforms {"darwin-aarch64": {url, signature}}) and `files/<name>`, written by
// app/publish-update.mjs. The app checks the signature against its
// own key, so these routes need no sign-in: they serve what anyone may download.
//   GET /app/update/<target>/<arch>/<current version>  200 + manifest, or 204
//   GET /app/files/<name>                               the update itself
//   GET /app/models                                     the model list (src/models.json)
//   GET /app/download/<target>-<arch>                   302 to the newest app (e.g. darwin-aarch64), for the README
// Since 0.5.3 all three platforms are in `latest.json`. `downloads.json` held Windows and Linux 0.5.2, and is only a fallback.
async function appUpdate(request, url, env) {
  const parts = url.pathname.split('/').slice(2); // ['update', target, arch, version] | ['files', name] | ['models'] | ['download', platform]
  if (parts[0] === 'models' && parts.length === 1) return json({ models: appList() }, 200, { 'cache-control': 'public, max-age=300' });
  if (parts[0] === 'download' && parts.length === 2) {
    let file;
    for (const list of ['latest.json', 'downloads.json']) {
      const obj = file ? null : await env.APP.get(list);
      if (obj) file = (await obj.json()).platforms?.[parts[1]]?.url;
    }
    if (!file) return json({ error: 'no app for this platform yet' }, 404);
    return new Response(null, { status: 302, headers: { location: file, 'cache-control': 'no-store' } });
  }
  if (parts[0] === 'update' && parts.length === 4) {
    const [, target, arch, current] = parts;
    const obj = await env.APP.get('latest.json');
    if (!obj) return new Response(null, { status: 204 });
    const manifest = await obj.json();
    if (!manifest.platforms?.[`${target}-${arch}`] || !newer(manifest.version, current)) return new Response(null, { status: 204 });
    return json(manifest);
  }
  if (parts[0] === 'files' && parts.length === 2 && /^[\w.-]+$/.test(parts[1])) {
    return file(request, env.APP, `files/${parts[1]}`);
  }
  return json({ error: 'not found' }, 404);
}

// Is version a newer than b? Plain x.y.z numbers; anything else is never newer.
export function newer(a, b) {
  const nums = (v) => (/^\d+\.\d+\.\d+$/.test(v ?? '') ? v.split('.').map(Number) : null);
  const [x, y] = [nums(a), nums(b)];
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

// The page may talk only to the addresses it lists in "Addresses": the browser
// enforces it with this policy.
const CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  ["connect-src 'self' wss://pool.visualia.space", ...BROWSER_HOSTS].join(' '),
  "img-src 'self' data:",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

async function joinPage(request, env) {
  const res = await env.ASSETS.fetch(new Request(new URL('/join', request.url), request));
  const headers = new Headers(res.headers);
  headers.set('content-security-policy', CSP);
  headers.set('referrer-policy', 'same-origin');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(res.body, { status: res.status, headers });
}

async function connect(request, env) {
  if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'WebSocket only' }, 426);
  // Only this site's own page may open a worker socket (the cookie alone isn't enough).
  // visualia-pool-cli and the app, which are no browsers, sign in the same way and send this Origin too.
  if (request.headers.get('origin') !== origin(env)) return json({ error: 'wrong origin' }, 403);
  const who = await session(request, env);
  if (!who) return json({ error: 'not signed in' }, 401);
  const pool = env.POOL.get(env.POOL.idFromName(who.school));
  return pool.fetch('https://pool/connect', { headers: { upgrade: 'websocket', 'x-pool-person': who.person } });
}

// The gateway checks the key (service binding GATEWAY, entrypoint ForPool); the
// pool keeps no data. 10 tries a minute per address. The key arrives in the form
// body and is never stored.
async function login(request, env) {
  if (request.headers.get('origin') !== origin(env)) return json({ error: 'wrong origin' }, 403);
  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (!(await env.LOGIN_LIMIT.limit({ key: ip })).success) return text('Too many attempts. Wait a minute.', 429);
  const form = await request.formData();
  const key = String(form.get('key') ?? '').trim();
  const who = key ? await env.GATEWAY.signIn(key) : null;
  if (!who) return new Response(null, { status: 303, headers: { location: '/join?wrong' } });
  const value = `${who.person}.${await sign(env, who.person)}`;
  return new Response(null, {
    status: 303,
    headers: {
      location: '/join',
      'set-cookie': `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${60 * 60 * 24 * 120}`,
    },
  });
}

function logout(request, env) {
  if (request.headers.get('origin') !== origin(env)) return json({ error: 'wrong origin' }, 403);
  return new Response(null, {
    status: 303,
    headers: { location: '/join', 'set-cookie': `${COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0` },
  });
}

// The signed cookie, and the person must still hold a key that isn't revoked:
// revoking a key also stops that person's worker at its next connect.
async function session(request, env) {
  const m = (request.headers.get('cookie') ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  if (!m) return null;
  const i = m[1].lastIndexOf('.');
  const person = m[1].slice(0, i);
  if (!person || m[1].slice(i + 1) !== (await sign(env, person))) return null;
  return env.GATEWAY.person(person);
}

// ---- the Pool: one per school ---------------------------------------------------
//
// The frames, both directions: protocol/frames.md (keep it in step with this file).
//
// To the gateway, a job is an OpenAI-style event stream. If the worker leaves,
// errs or stalls, the stream ends with { pool_error } instead of [DONE], so the
// gateway can finish the answer in the cloud.

export class Pool extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.jobs = new Map(); // job id -> job; in memory only, a job lives as long as its request
    this.missed = new Map(); // 'kind model reason' -> jobs not served since this object woke (status); counts only
    this.since = Date.now();
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === '/connect') return this.connect(request);
    if (path === '/status') return json(this.status());
    if (path === '/job') return this.job(request);
    if (path === '/decide') return this.decide(request);
    if (path === '/upscale') return this.upscale(request);
    if (path === '/image') return this.image(request);
    if (path === '/cutout') return this.cutout(request);
    if (path === '/depth') return this.depth(request);
    return json({ error: 'not found' }, 404);
  }

  connect(request) {
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    // `tag`: a random name for this connection, for status; it says nothing about the person.
    pair[1].serializeAttachment({ person: request.headers.get('x-pool-person'), models: [], job: null, last: 0, tag: crypto.randomUUID().slice(0, 8) });
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  // An idle worker with the model; the one idle longest goes first. Marks it busy.
  // `tools`: only a node worker that said it takes tools.
  take(model, id, tabOk = true, tools = false) {
    const free = this.workers()
      .filter(({ a }) => !a.job && a.models?.includes(model) && (tabOk || a.kind === 'node') && (!tools || (a.kind === 'node' && a.tools)))
      .sort((x, y) => x.a.last - y.a.last)[0];
    if (!free) return this.miss(kindOf(model), model, 'none free');
    free.a.job = id;
    free.a.last = Date.now();
    free.ws.serializeAttachment(free.a);
    return free;
  }

  // Sends one job and waits for its one answer (every kind but chat, which streams).
  // If the asker leaves first, the job ends and the worker is told to stop.
  one(request, free, frame, maxOut, ms) {
    return new Promise((resolve) => {
      const { id, kind, model } = frame;
      const left = () => this.end(job, null, LEFT);
      const job = { id, ws: free.ws, model, kind, maxOut, over: false, timer: null, reply: (answer) => { request.signal?.removeEventListener('abort', left); resolve(answer); } };
      this.jobs.set(id, job);
      request.signal?.addEventListener('abort', left);
      free.ws.send(JSON.stringify({ type: 'job', ...frame }));
      this.arm(job, ms);
    });
  }

  async decide(request) {
    const body = await request.json().catch(() => null);
    const model = String(body?.model ?? '');
    const limit = DECIDE[model];
    if (!limit) return json({ error: 'not a pool decision model' }, 400);
    if (typeof body.state !== 'string' || !body.questions || typeof body.questions !== 'object') return json({ error: 'state and questions are needed' }, 400);
    if (body.state.length + JSON.stringify(body.questions).length > limit.prompt) return json({ error: 'too long for the pool' }, 413);
    const id = crypto.randomUUID();
    if (request.signal?.aborted) return json({ error: LEFT }, 499);
    const free = this.take(model, id);
    if (!free) return json({ error: 'no worker online for this model' }, 503);
    const answer = await this.one(request, free, { id, kind: 'decide', model, state: body.state, questions: body.questions }, limit.out, DECIDE_MS);
    return answer.error
      ? json({ error: answer.error }, 502)
      : json({ answers: answer.answers, usage: answer.usage, served_by: free.a.person, kind: free.a.kind ?? 'node' });
  }

  async upscale(request) {
    const body = await request.json().catch(() => null);
    const model = String(body?.model ?? '');
    if (!UPSCALE.has(model)) return json({ error: 'not a pool upscaler' }, 400);
    const image = typeof body.image === 'string' ? body.image : '';
    if (!image || !/^[A-Za-z0-9+/=]+$/.test(image)) return json({ error: 'image (base64) is needed' }, 400);
    if (image.length > UPSCALE_IN) return json({ error: 'image too big for the pool' }, 413);
    const id = crypto.randomUUID();
    // Tabs offer only the fast one (join.html); the detailed one is 20x slower there.
    if (request.signal?.aborted) return json({ error: LEFT }, 499);
    const free = this.take(model, id, model === 'upscale-fast');
    if (!free) return json({ error: 'no worker online for this model' }, 503);
    const answer = await this.one(request, free, { id, kind: 'upscale', model, image }, UPSCALE_OUT, UPSCALE_MS);
    return answer.error
      ? json({ error: answer.error }, 502)
      : json({ ...answer, served_by: free.a.person, kind: free.a.kind ?? 'node' });
  }

  // { model, image }: a background remover, nodes only (tabs have none yet).
  cutout(request) {
    return this.picture(request, { kind: 'cutout', models: CUTOUT, tabOk: false, out: CUTOUT_OUT, ms: CUTOUT_MS, what: 'background remover' });
  }

  // { model, image }: a depth map, tabs and nodes.
  depth(request) {
    return this.picture(request, { kind: 'depth', models: DEPTH, tabOk: true, out: DEPTH_OUT, ms: DEPTH_MS, what: 'depth model' });
  }

  // A picture in, a picture back: one worker, one reply.
  async picture(request, { kind, models, tabOk, out, ms, what }) {
    const body = await request.json().catch(() => null);
    const model = String(body?.model ?? '');
    if (!models.has(model)) return json({ error: `not a pool ${what}` }, 400);
    const image = typeof body.image === 'string' ? body.image : '';
    if (!image || !/^[A-Za-z0-9+/=]+$/.test(image)) return json({ error: 'image (base64) is needed' }, 400);
    if (image.length > UPSCALE_IN) return json({ error: 'image too big for the pool' }, 413);
    const id = crypto.randomUUID();
    if (request.signal?.aborted) return json({ error: LEFT }, 499);
    const free = this.take(model, id, tabOk);
    if (!free) return json({ error: 'no worker online for this model' }, 503);
    const answer = await this.one(request, free, { id, kind, model, image }, out, ms);
    return answer.error
      ? json({ error: answer.error }, 502)
      : json({ ...answer, served_by: free.a.person, kind: free.a.kind ?? 'node' });
  }

  // { model, prompt, width?, height?, seed?, negative? }: sides in multiples of 64,
  // from 256 to the model's side (default side x side). Plain text only.
  // `negative` replaces the list's negative prompt (a school's own, studio
  // /prompts); apps before 0.5.0 ignore it.
  async image(request) {
    const body = await request.json().catch(() => null);
    const model = String(body?.model ?? '');
    const settings = IMAGE.get(model);
    if (!settings) return json({ error: 'not a pool image model' }, 400);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return json({ error: 'a prompt is needed' }, 400);
    if (prompt.length > IMAGE_PROMPT) return json({ error: 'prompt too long for the pool' }, 413);
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(prompt)) return json({ error: 'only plain text goes to the pool' }, 422);
    const max = Math.min(1024, settings.side);
    const side = (v) => Math.min(max, Math.max(256, Math.round((Number(v) || max) / 64) * 64));
    const [width, height] = [side(body.width), side(body.height)];
    const seed = Number.isInteger(body.seed) && body.seed >= 0 && body.seed < 2 ** 32 ? body.seed : undefined;
    const negative = typeof body.negative === 'string' ? body.negative.trim() : null;
    if (negative != null && (negative.length > 200 || /[\u0000-\u001f\u007f]/.test(negative))) return json({ error: 'negative: one line, at most 200 characters' }, 422);
    const id = crypto.randomUUID();
    if (request.signal?.aborted) return json({ error: LEFT }, 499);
    const free = this.take(model, id, false); // tabs draw nothing
    if (!free) return json({ error: 'no worker online for this model' }, 503);
    const answer = await this.one(request, free, { id, kind: 'image', model, prompt, width, height, ...(seed == null ? {} : { seed }), ...(negative == null ? {} : { negative }) }, IMAGE_OUT, IMAGE_MS);
    return answer.error
      ? json({ error: answer.error }, 502)
      : json({ ...answer, served_by: free.a.person, kind: free.a.kind ?? 'node' });
  }

  workers() {
    return this.ctx.getWebSockets().map((ws) => ({ ws, a: ws.deserializeAttachment() ?? {} }));
  }

  // A job the pool did not serve: no free worker had the model, or the worker
  // failed. The gateway then sends chat and decisions to a paid model and
  // answers the picture jobs with an error. Counted, nothing else kept. null.
  miss(kind, model, reason) {
    const key = `${kind} ${model} ${reason}`;
    this.missed.set(key, (this.missed.get(key) ?? 0) + 1);
    return null;
  }

  // GET /status (README "Status"): the computers that said hello, what each
  // offers and whether it is busy, the jobs running by kind and model, and the
  // jobs not served since `since`. Never a person, a prompt or an answer.
  // There is no queue: a job with no free worker is refused at once.
  status() {
    const count = (list) => [...list.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())]
      .map(([k, n]) => { const [kind, model] = k.split(' '); return { kind, model, n }; });
    const computers = this.workers().filter(({ a }) => a.kind).map(({ a }, i) => {
      const job = a.job ? this.jobs.get(a.job) : null;
      return { tag: a.tag ?? `w${i + 1}`, kind: a.kind, models: a.models ?? [], busy: !!a.job, job: job ? { kind: job.kind ?? 'chat', model: job.model } : null };
    });
    return {
      at: new Date().toISOString(),
      since: new Date(this.since).toISOString(),
      computers,
      online: computers.length,
      busy: computers.filter((c) => c.busy).length,
      running: count([...this.jobs.values()].map((j) => `${j.kind ?? 'chat'} ${j.model}`)),
      queued: 0,
      not_served: [...this.missed].map(([k, n]) => { const [kind, model, ...reason] = k.split(' '); return { kind, model, reason: reason.join(' '), n }; }),
    };
  }

  async job(request) {
    const body = await request.json().catch(() => null);
    const model = String(body?.model ?? '');
    const limit = LIMITS[model];
    if (!limit) return json({ error: 'not a pool model' }, 400);
    const input = body.input ?? {};
    const tools = cleanTools(input.tools);
    if (tools === false) return json({ error: 'these tools are not for the pool' }, 422);
    const choice = toolChoice(input.tool_choice);
    if (choice === false) return json({ error: 'this tool_choice is not for the pool' }, 422);
    const messages = cleanMessages(input.messages);
    if (!messages) return json({ error: 'only plain text messages and tool calls go to the pool' }, 422);
    // An agent's turn: tools, or a conversation that has tool calls in it.
    const agent = !!tools || messages.some((m) => m.role === 'tool' || m.tool_calls);
    if (agent && !limit.tools) return json({ error: 'this pool model takes no tools' }, 422);
    const chars = messages.reduce((n, m) => n + m.content.length + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0)
      + (tools ? JSON.stringify(tools).length : 0);
    if (chars > (agent ? limit.tools : limit.prompt)) return json({ error: 'prompt too long for the pool' }, 413);
    const format = jsonFormat(input.response_format);
    if (format === false) return json({ error: 'this response_format is not for the pool' }, 422);
    if (format && agent) return json({ error: 'tools with a response_format are not for the pool' }, 422);

    const wanted = Number(input.max_tokens ?? input.max_completion_tokens) || 1024;
    const id = crypto.randomUUID();
    // Never a tab with tools: its context is 4,096 tokens.
    const free = this.take(model, id, !agent && chars <= TAB.prompt && wanted <= TAB.tokens, agent);
    if (!free) return json({ error: agent ? 'no worker online for this model with tools' : 'no worker online for this model' }, 503);
    const { ws, a } = free;

    const { readable, writable } = new TransformStream();
    const job = { id, ws, model, maxOut: limit.out, writer: writable.getWriter(), chars: 0, deltas: 0, timer: null, over: false, until: Date.now() + WORKING_MS };
    this.jobs.set(id, job);
    // The asker left (the gateway cancelled the stream): stop the worker.
    job.writer.closed.catch(() => this.end(job, null, LEFT));
    // The stream notices only at the next word; the signal also tells while the worker is still reading the prompt.
    request.signal?.addEventListener('abort', () => this.end(job, null, LEFT));

    ws.send(JSON.stringify({
      type: 'job', id, model, messages,
      max_tokens: Math.min(wanted, limit.tokens),
      ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
      ...(typeof input.top_p === 'number' ? { top_p: input.top_p } : {}),
      ...(input.stop ? { stop: input.stop } : {}),
      ...(Number.isInteger(input.seed) ? { seed: input.seed } : {}),
      ...(format ? { response_format: format } : {}),
      ...(tools ? { tools } : {}),
      ...(tools && choice ? { tool_choice: choice } : {}),
    }));
    this.arm(job, FIRST_MS);
    return new Response(readable, {
      headers: { 'content-type': 'text/event-stream; charset=utf-8', 'x-pool-served-by': a.person, 'x-pool-kind': a.kind ?? 'tab', 'x-pool-job': id },
    });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string') return;
    let m;
    try { m = JSON.parse(data); } catch { return; }
    const a = ws.deserializeAttachment() ?? {};

    if (m.type === 'hello') {
      a.models = (Array.isArray(m.models) ? m.models : [])
        .filter((x) => typeof x === 'string' && /^[a-z0-9.\-]{1,40}$/.test(x)).slice(0, 8);
      a.kind = m.kind === 'node' ? 'node' : 'tab'; // for the audit trail
      a.tools = a.kind === 'node' && m.tools === true; // takes tools and tool calls (apps from 0.5.0)
      ws.serializeAttachment(a);
      // Computers in the pool: every one that has said hello, also one cooling
      // down (it announces no models for a while but is still in).
      const workers = this.workers().filter((w) => w.a.kind).length;
      ws.send(JSON.stringify({ type: 'welcome', person: a.person, workers }));
      return;
    }

    // Everything else belongs to this worker's current job, or is ignored.
    const job = m.id && a.job === m.id ? this.jobs.get(m.id) : null;
    if (!job) return;
    if (job.reply) {
      if (m.type === 'error') return this.end(job, `worker error: ${String(m.message ?? '').slice(0, 200)}`);
      if (m.type !== 'done') return;
      if (['upscale', 'image', 'cutout', 'depth'].includes(job.kind)) {
        const ok = typeof m.image === 'string' && m.image.length <= job.maxOut && /^[A-Za-z0-9+/=]+$/.test(m.image.slice(0, 64));
        if (!ok) return this.end(job, 'worker sent no usable image');
        job.result = { image: m.image, width: num(m.width), height: num(m.height), usage: energy(m.usage ?? {}) };
        return this.end(job, null);
      }
      const answers = m.answers && typeof m.answers === 'object' && !Array.isArray(m.answers) ? m.answers : null;
      if (!answers || JSON.stringify(answers).length > job.maxOut) return this.end(job, 'worker sent no usable answers');
      const u = m.usage ?? {};
      job.result = { answers, usage: { prompt_tokens: num(u.prompt_tokens), ...energy(u) } };
      return this.end(job, null);
    }
    if (m.type === 'delta' && typeof m.content === 'string') {
      job.chars += m.content.length;
      if (job.chars > job.maxOut) return this.end(job, 'worker sent too much');
      job.deltas++;
      this.write(job, { choices: [{ index: 0, delta: { content: m.content }, finish_reason: null }] });
      this.arm(job, IDLE_MS);
    } else if (m.type === 'working') {
      // Busy without words (a long prompt, a tool call being written): keep the
      // job, and the asker's connection, alive, up to WORKING_MS in all.
      if (Date.now() < job.until) this.arm(job, IDLE_MS);
      if (!job.over) job.writer.write(enc(': working\n\n')).catch(() => {});
    } else if (m.type === 'done') {
      const u = m.usage ?? {};
      const usage = {
        prompt_tokens: num(u.prompt_tokens),
        completion_tokens: num(u.completion_tokens) ?? job.deltas,
        ...energy(u),
      };
      // Tool calls come whole, once, with done (Ollama sends each call complete).
      const calls = m.tool_calls == null ? null : cleanCalls(m.tool_calls);
      if (calls === false) return this.end(job, 'worker sent unusable tool calls');
      if (calls) {
        job.chars += JSON.stringify(calls).length;
        if (job.chars > job.maxOut) return this.end(job, 'worker sent too much');
        this.write(job, { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((c, index) => ({ index, ...c })) }, finish_reason: null }] });
      }
      const finish = calls ? 'tool_calls' : m.finish_reason === 'length' ? 'length' : 'stop';
      this.write(job, { choices: [{ index: 0, delta: {}, finish_reason: finish }] });
      this.write(job, { choices: [], usage });
      this.end(job, null);
    } else if (m.type === 'error') {
      this.end(job, `worker error: ${String(m.message ?? '').slice(0, 200)}`);
    }
  }

  async webSocketClose(ws) { this.left(ws); }
  async webSocketError(ws) { this.left(ws); }

  left(ws) {
    const a = ws.deserializeAttachment() ?? {};
    const job = a.job ? this.jobs.get(a.job) : null;
    if (job) this.end(job, 'worker left');
    try { ws.close(1000, 'bye'); } catch {}
  }

  arm(job, ms) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => this.end(job, 'worker too slow'), ms);
  }

  write(job, chunk) {
    if (job.over) return;
    const event = { object: 'chat.completion.chunk', model: `pool/${job.model}`, ...chunk };
    job.writer.write(enc(`data: ${JSON.stringify(event)}\n\n`)).catch(() => {});
  }

  // Ends a job once: done (error null), failed (error: the stream ends with
  // pool_error, and the worker is told to stop), or the caller left (the worker
  // is told to stop, and nothing is counted as failed).
  end(job, error, callerLeft = null) {
    if (job.over) return;
    if (error) this.miss(job.kind ?? 'chat', job.model, 'failed');
    clearTimeout(job.timer);
    if (job.reply) {
      job.over = true;
      this.jobs.delete(job.id);
      job.reply(error || callerLeft ? { error: error ?? callerLeft } : job.result);
      try {
        const a = job.ws.deserializeAttachment() ?? {};
        if (a.job === job.id) { a.job = null; job.ws.serializeAttachment(a); }
        if (error || callerLeft) job.ws.send(JSON.stringify({ type: 'cancel', id: job.id }));
      } catch {}
      return;
    }
    if (error) job.writer.write(enc(`data: ${JSON.stringify({ pool_error: error, deltas: job.deltas })}\n\n`)).catch(() => {});
    else if (!callerLeft) job.writer.write(enc('data: [DONE]\n\n')).catch(() => {});
    job.over = true;
    job.writer.close().catch(() => {});
    this.jobs.delete(job.id);
    try {
      const a = job.ws.deserializeAttachment() ?? {};
      if (a.job === job.id) { a.job = null; job.ws.serializeAttachment(a); }
      if (error || callerLeft) job.ws.send(JSON.stringify({ type: 'cancel', id: job.id }));
    } catch {} // the socket is gone already
  }
}

// Plain text chat, and tool calls with their results: images and other parts
// stay with the cloud. Text parts ([{ type: 'text', text }]) become one string.
// An assistant message may carry tool_calls (OpenAI's shape, arguments as a
// JSON string) and then no content; a tool message answers one by its id.
function cleanMessages(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const out = [];
  for (const m of list) {
    const content = plainText(m?.content);
    if (m?.role === 'assistant' && m.tool_calls != null) {
      const calls = cleanCalls(m.tool_calls);
      if (!calls || (content == null && m.content != null)) return null;
      out.push({ role: 'assistant', content: content ?? '', tool_calls: calls });
    } else if (m?.role === 'tool') {
      if (content == null || typeof m.tool_call_id !== 'string' || m.tool_call_id.length > 200) return null;
      out.push({ role: 'tool', content, tool_call_id: m.tool_call_id });
    } else {
      if (!['system', 'user', 'assistant'].includes(m?.role) || content == null) return null;
      out.push({ role: m.role, content });
    }
  }
  return out;
}

function plainText(c) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || !c.every((p) => p?.type === 'text' && typeof p.text === 'string')) return null;
  return c.map((p) => p.text).join('');
}

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

// Tool calls in OpenAI's shape: [{ id, type: 'function', function: { name,
// arguments: '<JSON>' } }]. null: none; false: not that shape.
function cleanCalls(list) {
  if (!Array.isArray(list)) return false;
  if (!list.length) return null;
  if (list.length > MAX_CALLS) return false;
  const out = [];
  for (const c of list) {
    const f = c?.function;
    if (!f || !TOOL_NAME.test(f.name ?? '') || typeof f.arguments !== 'string') return false;
    if (c.id != null && (typeof c.id !== 'string' || c.id.length > 200)) return false;
    out.push({ id: c.id ?? `call_${crypto.randomUUID().slice(0, 8)}`, type: 'function', function: { name: f.name, arguments: f.arguments } });
  }
  return out;
}

// Tool definitions in OpenAI's shape: [{ type: 'function', function: { name,
// description?, parameters? } }]. null: none; false: something else.
function cleanTools(list) {
  if (list == null || (Array.isArray(list) && !list.length)) return null;
  if (!Array.isArray(list) || list.length > MAX_TOOLS) return false;
  const out = [];
  for (const t of list) {
    const f = t?.function;
    if (t?.type !== 'function' || !f || !TOOL_NAME.test(f.name ?? '')) return false;
    if (f.description != null && typeof f.description !== 'string') return false;
    if (f.parameters != null && (typeof f.parameters !== 'object' || Array.isArray(f.parameters))) return false;
    out.push({ type: 'function', function: { name: f.name, ...(f.description ? { description: f.description } : {}), ...(f.parameters ? { parameters: f.parameters } : {}) } });
  }
  return out;
}

// 'auto', 'none', 'required' or { type: 'function', function: { name } }.
// null: none given; false: something else.
function toolChoice(c) {
  if (c == null) return null;
  if (['auto', 'none', 'required'].includes(c)) return c;
  if (c?.type === 'function' && TOOL_NAME.test(c.function?.name ?? '')) return { type: 'function', function: { name: c.function.name } };
  return false;
}

// JSON output, as WebLLM takes it: { type: 'json_object', schema: '<string>' }.
// Accepts our shape ({ type: 'json_object', schema }) and OpenAI's
// ({ type: 'json_schema', json_schema: { schema } }). null: none or plain text;
// false: something the tab can't do (the cloud takes it).
function jsonFormat(rf) {
  if (rf == null || rf.type === 'text') return null;
  const schema = rf.type === 'json_object' ? rf.schema : rf.type === 'json_schema' ? rf.json_schema?.schema : undefined;
  if (rf.type === 'json_object' && schema == null) return { type: 'json_object' };
  const s = typeof schema === 'string' ? schema : schema && typeof schema === 'object' ? JSON.stringify(schema) : null;
  return s && s.length <= MAX_SCHEMA ? { type: 'json_object', schema: s } : false;
}

// ---- helpers ----------------------------------------------------------------------

// The job kind a pool model takes (frames.md "Other job kinds"); chat otherwise.
function kindOf(model) {
  if (DECIDE[model]) return 'decide';
  if (UPSCALE.has(model)) return 'upscale';
  if (IMAGE.has(model)) return 'image';
  if (CUTOUT.has(model)) return 'cutout';
  if (DEPTH.has(model)) return 'depth';
  return 'chat';
}

// The pool's own address. ORIGIN is for local tests only (wrangler dev on
// plain http; wrangler dev rewrites the Origin to the route: ORIGIN=
// http://pool.visualia.space in .dev.vars); production has none.
const origin = (env) => env.ORIGIN ?? `https://${env.HOST}`;

const encoder = new TextEncoder();
const enc = (s) => encoder.encode(s);
const num = (v) => (Number.isFinite(v) ? v : null);

// Energy a worker measured for one job: joules, 0 to 1 MJ (a job is at most a
// few minutes), and where it came from. Anything else is dropped.
function energy(u) {
  const j = (v) => (Number.isFinite(v) && v >= 0 && v < 1e6 ? Math.round(v * 100) / 100 : null);
  if (j(u.energy_j) == null) return {};
  return {
    energy_j: j(u.energy_j), energy_net_j: j(u.energy_net_j), sys_energy_j: j(u.sys_energy_j),
    energy_source: /^[a-z-]{1,20}$/.test(u.energy_source) ? u.energy_source : 'worker',
  };
}

async function sign(env, value) {
  const k = await crypto.subtle.importKey('raw', enc(env.SESSION_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', k, enc(value));
  return btoa(String.fromCharCode(...new Uint8Array(mac))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}


function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

function text(t, status = 200) {
  return new Response(t, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}
