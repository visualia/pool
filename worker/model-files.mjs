// Every file one model on the list needs on our address: { key, size, sha256?, url } copied from its source,
// or { key, text } written by us. Used by publish-model.mjs and check-models.mjs.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const LIST = 'application/vnd.ollama.manifest.list.v2+json', MANIFEST = 'application/vnd.docker.distribution.manifest.v2+json';
const sha = (s) => createHash('sha256').update(s).digest('hex');
const blob = (digest) => `models/blobs/${digest.replace(':', '-')}`;
async function text(url, accept) {
  const res = await fetch(url, { headers: accept ? { accept } : {} });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.text();
}
const layers = (manifest, base) => [manifest.config, ...manifest.layers].map((l) => ({ key: blob(l.digest), size: l.size, sha256: l.digest.slice(7), url: `${base}/blobs/${l.digest}` }));

async function ollama(tag, source) {
  const [name, version = 'latest'] = tag.split(':'), at = `models/ollama/${name}/${version}`;
  if (source.gguf) { // someone's GGUF on Hugging Face, plus our context length
    const [, repo, quant] = source.gguf.match(/^hf\.co\/([^:]+):(.+)$/), base = `https://hf.co/v2/${repo}`;
    const m = JSON.parse(await text(`${base}/manifests/${quant}`, MANIFEST));
    const params = JSON.stringify({ num_ctx: source.ctx }), files = layers(m, base);
    const own = { mediaType: 'application/vnd.ollama.image.params', digest: `sha256:${sha(params)}`, size: params.length };
    m.layers = [...m.layers.filter((l) => l.mediaType !== own.mediaType), own];
    return [...files, { key: blob(own.digest), text: params }, { key: `${at}/manifest.json`, text: JSON.stringify(m) }];
  }
  const [from, v] = source.ollama.split(':'), base = `https://registry.ollama.ai/v2/library/${from}`;
  const list = await text(`${base}/manifests/${v}`, LIST), parsed = JSON.parse(list);
  const plain = await text(`${base}/manifests/${v}`, MANIFEST);
  const files = layers(JSON.parse(plain), base), out = [];
  for (const m of parsed.manifests ?? []) {
    const body = await text(`${base}/blobs/${m.digest}`); // ollama.com serves them as files
    if (`sha256:${sha(body)}` !== m.digest) throw new Error(`${tag}: a manifest does not match its digest`);
    files.push(...layers(JSON.parse(body), base));
    out.push({ key: blob(m.digest), text: body });
  }
  return [...files, ...out, ...(parsed.manifests ? [{ key: `${at}/list.json`, text: list }] : []), { key: `${at}/manifest.json`, text: plain }];
}

// Both versions of a browser model (16- and 32-bit graphics) and their graphics code.
async function browser(pattern) {
  const lib = readFileSync(createRequire(import.meta.url).resolve('@mlc-ai/web-llm'), 'utf8');
  const prefix = lib.match(/modelLibURLPrefix = "([^"]+)"/)[1] + lib.match(/modelVersion = "([^"]+)"/)[1];
  const out = [];
  for (const q of ['q4f16_1', 'q4f32_1']) {
    const id = pattern.replace('{q}', q);
    const at = lib.indexOf(`model_id: "${id}"`), wasm = at > 0 && lib.slice(at).match(/modelVersion \+\s*"\/([^"]+\.wasm)"/)?.[1];
    if (!wasm) throw new Error(`${id}: not in this WebLLM`);
    const code = Buffer.from(await (await fetch(`${prefix}/${wasm}`)).arrayBuffer());
    out.push({ key: `models/browser/lib/${wasm}`, size: code.length, sha256: sha(code), url: `${prefix}/${wasm}` });
    const info = JSON.parse(await text(`https://huggingface.co/api/models/mlc-ai/${id}?blobs=true`));
    for (const f of info.siblings) {
      if (/^(\.gitattributes|README\.md)$/.test(f.rfilename)) continue;
      out.push({ key: `models/browser/${id}/resolve/main/${f.rfilename}`, size: f.size, sha256: f.lfs?.sha256, url: `https://huggingface.co/mlc-ai/${id}/resolve/${info.sha}/${f.rfilename}` });
    }
  }
  return out;
}

export async function filesOf(m) {
  const all = [];
  if (m.app?.source?.url) { // one file, checked against the SHA-256 on the list
    const res = await fetch(m.app.source.url, { method: 'HEAD' });
    if (!res.ok) throw new Error(`${m.app.source.url}: ${res.status}`);
    all.push({ key: `files/${m.file}`, size: Number(res.headers.get('content-length')), sha256: m.sha256, url: m.app.source.url, part: 'app' });
  } else if (m.app?.source) all.push(...(await ollama(m.app.tag, m.app.source)).map((f) => ({ ...f, part: 'app' })));
  if (m.browser?.webllm) all.push(...(await browser(m.browser.webllm)).map((f) => ({ ...f, part: 'browser' })));
  return [...new Map(all.map((f) => [f.key, f])).values()]; // the same file once
}
