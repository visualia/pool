// Is every file on the list on our address? Run before a deploy and by CI on every push.
//   node check-models.mjs [https://pool.visualia.space]
import { MODELS, REGISTRY } from './src/lists.js';
import { filesOf } from './model-files.mjs';

const at = process.argv[2] ?? 'https://pool.visualia.space';
const missing = []; let n = 0;
const size = async (path) => {
  const res = await fetch(`${at}/${path}`, { headers: { range: 'bytes=0-0' } });
  await res.body?.cancel();
  return !res.ok ? null : Number(res.headers.get('content-range')?.split('/')[1] ?? res.headers.get('content-length'));
};
for (const m of MODELS) {
  const files = [];
  if (m.file) files.push({ key: `app/files/${m.file}` });
  if (m.app?.ours || m.browser?.ours) files.push(...(await filesOf(m)).filter((f) => m[f.part].ours && !f.key.startsWith('models/ollama/')));
  await Promise.all(Array.from({ length: 16 }, async () => {
    for (let f; (f = files.pop());) { n++; const got = await size(f.key); if (got === null || (f.size && got !== f.size)) missing.push(`${m.name}: ${f.key}`); }
  }));
  if (m.app?.ours) {
    const [name, tag = 'latest'] = m.app.tag.split(':'); n++;
    if (!(await fetch(`https://${REGISTRY}/v2/pool/${name}/manifests/${tag}`)).ok) missing.push(`${m.name}: ${REGISTRY} does not know it`);
  }
}
if (missing.length) { console.error(`missing:\n  ${missing.slice(0, 20).join('\n  ')}`); process.exit(1); }
console.log(`${MODELS.length} models, ${n} files, all there`);
