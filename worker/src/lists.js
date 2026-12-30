// What the app and the Join page get, both made from the one list (models.json).
//
// appList: GET /app/models, the shape every installed app knows. At most 8 models. `pull` is new in
// 0.5.4: the model on our own address (files.js), which older apps ignore; they use `tag`, or `from` and `ctx`.
// A model has `pull` only once `ours` is true, which publish-model.mjs sets after its files are there.
import list from './models.json' with { type: 'json' };

export const MODELS = list.models;
export const REGISTRY = 'models.visualia.space';

export function appList(models = MODELS) {
  return models.filter((m) => m.app).map(({ name, work, label, file, sha256, app }) => ({
    name, work, label, line: app.line, gb: app.gb, need_gb: app.need_gb,
    ...(file ? { file, sha256 } : { tag: app.tag }),
    ...(app.source?.gguf ? { from: app.source.gguf, ctx: app.source.ctx } : {}),
    ...(app.ours ? { pull: `${REGISTRY}/pool/${app.tag.includes(':') ? app.tag : `${app.tag}:latest`}` } : {}),
    ...(app.image ? { image: app.image } : {}),
    ...(work === 'decide' ? { decide: true } : {}),
    ...(work === 'cutout' ? { cutout: true } : {}),
  }));
}

export function browserList(models = MODELS) {
  return models.filter((m) => m.browser).map(({ name, work, label, file, sha256, browser }) => ({ name, work, label, file, sha256, ...browser }));
}

// Where a browser may fetch from: others only while a browser model is not on our address yet.
export const BROWSER_HOSTS = browserList().some((m) => m.webllm && !m.ours)
  ? ['https://huggingface.co', 'https://*.hf.co', 'https://raw.githubusercontent.com'] : [];
