// Copies files from their source into R2, for publish-model.mjs. Only keys under models/ and files/.
const json = (v, status = 200) => Response.json(v, { status });
const source = async (url, range) => {
  const res = await fetch(url, { headers: { 'user-agent': 'model-publish', ...(range ? { range } : {}) } });
  if (res.status !== (range ? 206 : 200)) throw new Error(`source answered ${res.status}`);
  return res;
};
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') return new Response('ready');
    try {
      const { do: act, key, url, size, sha256, text, uploadId, part, from, parts } = await request.json();
      if (!/^(models|files)\/[\w./-]+$/.test(key) || key.includes('..')) return json({ error: 'bad key' }, 400);
      if (act === 'head') return json({ size: (await env.APP.head(key))?.size ?? null });
      if (act === 'text') return json({ size: (await env.APP.put(key, text)).size });
      if (act === 'copy') { // R2 itself refuses the file when the SHA-256 is wrong
        const res = await source(url), { readable, writable } = new FixedLengthStream(size);
        const [, put] = await Promise.all([res.body.pipeTo(writable), env.APP.put(key, readable, sha256 ? { sha256 } : {})]);
        return json({ size: put.size });
      }
      if (act === 'start') return json({ uploadId: (await env.APP.createMultipartUpload(key)).uploadId });
      if (act === 'part') {
        const res = await source(url, `bytes=${from}-${from + size - 1}`), { readable, writable } = new FixedLengthStream(size);
        const [, done] = await Promise.all([res.body.pipeTo(writable), env.APP.resumeMultipartUpload(key, uploadId).uploadPart(part, readable)]);
        return json(done);
      }
      if (act === 'finish') { // read back once: a file sent in parts has no SHA-256 of its own in R2
        const put = await env.APP.resumeMultipartUpload(key, uploadId).complete(parts);
        const digest = new crypto.DigestStream('SHA-256');
        await (await env.APP.get(key)).body.pipeTo(digest);
        if (hex(await digest.digest) !== sha256) { await env.APP.delete(key); return json({ error: 'wrong SHA-256, removed' }, 422); }
        return json({ size: put.size });
      }
      return json({ error: 'unknown' }, 400);
    } catch (err) { return json({ error: String(err?.message ?? err) }, 502); }
  },
};
