// Model files, from R2, to anyone: they are public models, each checked by its SHA-256 where it arrives.
//
//   pool.visualia.space/models/blobs/sha256-<hex>       one file of an Ollama model
//   pool.visualia.space/models/browser/<id>/…           a browser model, laid out as WebLLM asks for it
//   models.visualia.space/v2/…                          the part of a registry Ollama pulls from (`ollama pull
//                                                       models.visualia.space/pool/<model>:<tag>`)
//
// Ollama asks the registry for a file and must be sent to another host name for it (0.40.26 refuses a redirect
// to the same one), so the registry has its own name and the files stay on the pool's.
const FOREVER = 'public, max-age=31536000, immutable';
const LIST = 'application/vnd.ollama.manifest.list.v2+json';
const MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const none = () => new Response('{"errors":[{"code":"NOT_FOUND","message":"not found"}]}', { status: 404, headers: { 'content-type': 'application/json' } });

// One file from R2. Ollama downloads in parts, so ranges matter.
export async function file(request, bucket, key, headers = {}) {
  const all = { 'content-type': 'application/octet-stream', 'cache-control': FOREVER, 'accept-ranges': 'bytes', ...headers };
  if (request.method === 'HEAD') {
    const head = await bucket.head(key);
    return head ? new Response(null, { headers: { ...all, 'content-length': String(head.size) } }) : new Response(null, { status: 404 });
  }
  const asked = request.headers.get('range')?.match(/^bytes=(\d+)-(\d*)$/);
  if (!asked) {
    const obj = await bucket.get(key);
    return obj ? new Response(obj.body, { headers: { ...all, 'content-length': String(obj.size) } }) : none();
  }
  const head = await bucket.head(key);
  if (!head) return none();
  const from = Number(asked[1]), to = Math.min(asked[2] ? Number(asked[2]) : head.size - 1, head.size - 1);
  if (from > to) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${head.size}` } });
  const obj = await bucket.get(key, { range: { offset: from, length: to - from + 1 } });
  return obj ? new Response(obj.body, { status: 206, headers: { ...all, 'content-length': String(to - from + 1), 'content-range': `bytes ${from}-${to}/${head.size}` } }) : none();
}

// GET or HEAD /models/<key>
export function modelFile(request, url, bucket) {
  const key = url.pathname.slice(1);
  if (!/^models\/(blobs|browser)\/[\w./-]+$/.test(key) || key.includes('..')) return none();
  return file(request, bucket, key);
}

// The registry, read only. A model for more than one engine has a list (llama.cpp's and MLX's version);
// Ollama says in `accept` whether it knows lists, and older ones get the llama.cpp version, as from ollama.com.
export async function registry(request, url, bucket, filesOrigin) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
  if (url.pathname === '/v2/' || url.pathname === '/v2') return new Response('{}', { headers: { 'content-type': 'application/json' } });
  const m = url.pathname.match(/^\/v2\/pool\/([\w.-]+)\/(manifests|blobs)\/([\w.:-]+)$/);
  if (!m) return none();
  const [, model, kind, ref] = m;
  if (kind === 'blobs') {
    if (!DIGEST.test(ref)) return none();
    const key = `models/blobs/${ref.replace(':', '-')}`;
    if (request.method === 'HEAD') return file(request, bucket, key);
    return new Response(null, { status: 307, headers: { location: `${filesOrigin}/${key}` } });
  }
  if (DIGEST.test(ref)) return file(request, bucket, `models/blobs/${ref.replace(':', '-')}`, { 'content-type': MANIFEST });
  const at = `models/ollama/${model}/${ref}`, fresh = { 'cache-control': 'public, max-age=300' };
  if ((request.headers.get('accept') ?? '').includes(LIST) && await bucket.head(`${at}/list.json`)) {
    return file(request, bucket, `${at}/list.json`, { 'content-type': LIST, ...fresh });
  }
  return file(request, bucket, `${at}/manifest.json`, { 'content-type': MANIFEST, ...fresh });
}
