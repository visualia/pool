// The worker's decisions, with no network, files or clock: reading the pool's
// frames, writing ours, which models to offer, the JSON check, when to cool
// down. The native part (native.rs) does all input and output; a browser tab could use
// this same code as WebAssembly later (plans/worker-app.md).
use serde_json::{json, Value};

pub const PING_SECONDS: u64 = 25;
pub const TOO_HOT_C: f64 = 85.0; // refuse jobs above this: the cloud takes them
pub const COOL_ABOVE_C: f64 = 75.0; // after a job, rest if hotter than this…
pub const COOL_TO_C: f64 = 65.0; // …until this cool,
pub const COOL_MAX_SECONDS: u64 = 60; // or at most this long
pub const WORKING_SECONDS: u64 = 5; // a chat job says { working } this often (the pool waits 15 s between frames)
pub const TOOL_CTX: u64 = 65_536; // the context of a turn with tools: the prompt, the files and 16,000 tokens out

// A job from the pool. Chat jobs carry messages and options; decision jobs
// (kind 'decide', for /v1/decide) carry state and questions; upscale jobs
// (kind 'upscale', for /v1/upscale) carry a picture, base64; picture jobs
// (kind 'image', for /v1/images with a pool/ model) carry a prompt and a size.
pub struct Job {
    pub id: String,
    pub model: String,
    pub decide: bool,
    pub upscale: bool,
    pub draw: bool, // kind 'image'
    pub cutout: bool, // kind 'cutout': a picture in, the same with its background removed
    pub image: String,
    pub prompt: String,
    pub width: u32,
    pub height: u32,
    pub messages: Value,
    pub max_tokens: Option<u64>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub stop: Option<Value>,
    pub seed: Option<i64>,
    pub negative: Option<String>, // kind 'image': replaces the list's negative prompt (a school's own)
    pub response_format: Option<Value>,
    pub tools: Option<Value>,       // OpenAI's tool definitions; the pool sends them to nodes that said `tools`
    pub tool_choice: Option<Value>, // 'auto', 'none', 'required' or { type: 'function', function: { name } }
    pub state: Value,
    pub questions: Value,
}

pub enum Frame {
    Welcome { person: String, workers: u64 },
    Job(Job),
    Cancel(String),
}

// What the pool sent; None for "pong" and anything we don't know.
pub fn parse_frame(text: &str) -> Option<Frame> {
    if text == "pong" {
        return None;
    }
    let m: Value = serde_json::from_str(text).ok()?;
    let s = |k: &str| m[k].as_str().unwrap_or("").to_string();
    match m["type"].as_str()? {
        "welcome" => Some(Frame::Welcome { person: s("person"), workers: m["workers"].as_u64().unwrap_or(0) }),
        "cancel" => Some(Frame::Cancel(s("id"))),
        "job" => Some(Frame::Job(Job {
            id: s("id"),
            model: s("model"),
            decide: m["kind"] == "decide",
            upscale: m["kind"] == "upscale",
            draw: m["kind"] == "image",
            cutout: m["kind"] == "cutout",
            image: s("image"),
            prompt: s("prompt"),
            width: m["width"].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(0),
            height: m["height"].as_u64().and_then(|n| u32::try_from(n).ok()).unwrap_or(0),
            messages: m["messages"].clone(),
            max_tokens: m["max_tokens"].as_u64(),
            temperature: m["temperature"].as_f64(),
            top_p: m["top_p"].as_f64(),
            stop: m.get("stop").filter(|v| !v.is_null()).cloned(),
            seed: m["seed"].as_i64(),
            // The same limits as the list's (check_list); anything else: the list's own.
            negative: m["negative"].as_str().filter(|n| n.chars().count() <= 200 && !n.chars().any(char::is_control)).map(str::to_string),
            response_format: m.get("response_format").filter(|v| !v.is_null()).cloned(),
            tools: m.get("tools").filter(|v| v.as_array().is_some_and(|a| !a.is_empty())).cloned(),
            tool_choice: m.get("tool_choice").filter(|v| !v.is_null()).cloned(),
            state: m["state"].clone(),
            questions: m["questions"].clone(),
        })),
        _ => None,
    }
}

// Our frames.
// `tools`: this worker takes tools and tool calls (the pool sends tab-free
// agent turns only to workers that say so).
pub fn hello(models: &[String]) -> String {
    json!({ "type": "hello", "kind": "node", "tools": true, "models": models }).to_string()
}
pub fn working(id: &str) -> String {
    json!({ "type": "working", "id": id }).to_string()
}
pub fn delta(id: &str, content: &str) -> String {
    json!({ "type": "delta", "content": content, "id": id }).to_string()
}
pub fn done(id: &str, finish_reason: &str, usage: Value) -> String {
    json!({ "type": "done", "finish_reason": finish_reason, "usage": usage, "id": id }).to_string()
}
// A turn that ends in tool calls: OpenAI's shape, each call whole.
pub fn done_tools(id: &str, tool_calls: Value, usage: Value) -> String {
    json!({ "type": "done", "finish_reason": "tool_calls", "tool_calls": tool_calls, "usage": usage, "id": id }).to_string()
}
pub fn done_decide(id: &str, answers: Value, usage: Value) -> String {
    json!({ "type": "done", "answers": answers, "usage": usage, "id": id }).to_string()
}
pub fn done_upscale(id: &str, image: &str, width: u32, height: u32, usage: Value) -> String {
    json!({ "type": "done", "image": image, "width": width, "height": height, "usage": usage, "id": id }).to_string()
}
pub fn done_cutout(id: &str, image: &str, width: u32, height: u32, usage: Value) -> String {
    done_upscale(id, image, width, height, usage) // the same shape
}

pub fn done_image(id: &str, image: &str, width: u32, height: u32, usage: Value) -> String {
    done_upscale(id, image, width, height, usage) // the same shape
}
pub fn error(id: &str, message: &str) -> String {
    json!({ "type": "error", "message": cut(message, 200), "id": id }).to_string()
}

// ---- tools: OpenAI's shape on the wire, Ollama's native one on /api/chat ----------------

// The messages as Ollama's /api/chat takes them: an assistant's tool calls with
// their arguments as an object (OpenAI sends a JSON string), and a tool's
// answer with the name of the tool it answers (found by the call's id).
pub fn ollama_messages(messages: &Value) -> Value {
    let mut names = std::collections::HashMap::new();
    let out: Vec<Value> = messages.as_array().cloned().unwrap_or_default().into_iter().map(|mut m| {
        if let Some(calls) = m.get("tool_calls").and_then(Value::as_array).cloned() {
            let calls: Vec<Value> = calls.iter().map(|c| {
                let f = &c["function"];
                let args = match &f["arguments"] {
                    Value::String(s) => serde_json::from_str(s).unwrap_or_else(|_| json!({})),
                    v if v.is_object() => v.clone(),
                    _ => json!({}),
                };
                if let Some(id) = c["id"].as_str() {
                    names.insert(id.to_string(), f["name"].clone());
                }
                json!({ "function": { "name": f["name"], "arguments": args } })
            }).collect();
            m["tool_calls"] = json!(calls);
        }
        if m["role"] == "tool" {
            if let Some(name) = m["tool_call_id"].as_str().and_then(|id| names.get(id)) {
                m["tool_name"] = name.clone();
            }
        }
        m
    }).collect();
    json!(out)
}

// The tools to offer Ollama, which has no tool_choice: 'none' offers none, a
// named function only that one; 'auto' and 'required' all of them.
pub fn ollama_tools(tools: Option<&Value>, choice: Option<&Value>) -> Option<Value> {
    let list = tools?.as_array()?;
    match choice {
        Some(c) if c == "none" => None,
        Some(c) if c["type"] == "function" => {
            let one: Vec<Value> = list.iter().filter(|t| t["function"]["name"] == c["function"]["name"]).cloned().collect();
            if one.is_empty() { None } else { Some(json!(one)) }
        }
        _ => Some(json!(list)),
    }
}

// Ollama's tool calls in OpenAI's shape: an id each, the arguments as a JSON string.
pub fn openai_calls(calls: &[Value], job_id: &str) -> Value {
    let short: String = job_id.chars().filter(char::is_ascii_alphanumeric).take(8).collect();
    json!(calls.iter().enumerate().map(|(i, c)| {
        let f = &c["function"];
        let args = match &f["arguments"] {
            Value::String(s) => s.clone(),
            Value::Null => "{}".to_string(),
            v => v.to_string(),
        };
        let id = c["id"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(format!("call_{short}_{i}"));
        json!({ "id": id, "type": "function", "function": { "name": f["name"], "arguments": args } })
    }).collect::<Vec<_>>())
}

// The first n characters (not bytes).
pub fn cut(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

// Seconds to wait before connecting again: 1, 2, 4… up to a minute.
pub fn backoff(retry: u32) -> u64 {
    2u64.saturating_pow(retry).min(60)
}

// "qwen3.5-9b=qwen3.5:9b,clef-flash=clef-flash-8k" -> [(pool name, Ollama tag)].
pub fn parse_models(spec: &str) -> Vec<(String, String)> {
    spec.split(',')
        .filter_map(|p| p.split_once('=').map(|(n, t)| (n.trim().to_string(), t.trim().to_string())))
        .collect()
}

// The pool models whose Ollama tag is installed here.
pub fn offered(models: &[(String, String)], installed: &[String]) -> Vec<String> {
    models
        .iter()
        .filter(|(_, tag)| installed.iter().any(|i| i == tag || *i == format!("{tag}:latest")))
        .map(|(n, _)| n.clone())
        .collect()
}

// The JSON a job wants back: Ok(None) for plain text, else the schema (if
// any) and the `format` to ask Ollama for (the schema, or "json").
pub fn wanted_json(job: &Job) -> Result<Option<(Option<Value>, Value)>, String> {
    let Some(rf) = &job.response_format else { return Ok(None) };
    if let Some(s) = rf["schema"].as_str() {
        let schema: Value = serde_json::from_str(s).map_err(|e| e.to_string())?;
        return Ok(Some((Some(schema.clone()), schema)));
    }
    if rf["type"] == "json_object" {
        return Ok(Some((None, json!("json"))));
    }
    Ok(None)
}

// When the engine can't enforce a schema: ask for it in the prompt instead.
pub fn json_prompt(messages: &Value, schema: Option<&Value>) -> Value {
    let rule = match schema {
        Some(s) => format!("Answer only with one JSON value, no other text, matching this JSON schema: {s}."),
        None => "Answer only with one JSON value, no other text.".to_string(),
    };
    let mut out = vec![json!({ "role": "system", "content": rule })];
    out.extend(messages.as_array().cloned().unwrap_or_default());
    Value::Array(out)
}

// Takes off the ``` or ```json fence a model may put around its JSON.
pub fn unfence(text: &str) -> String {
    let mut t = text.trim();
    if let Some(rest) = t.strip_prefix("```") {
        t = rest.strip_prefix("json").unwrap_or(rest).trim_start();
    }
    if let Some(rest) = t.strip_suffix("```") {
        t = rest.trim_end();
    }
    t.to_string()
}

// Parses, and checks the top level: required keys present, enums kept, types right.
pub fn fits(text: &str, schema: Option<&Value>) -> bool {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return false };
    let Some(schema) = schema else { return true };
    if schema["type"] != "object" {
        return true;
    }
    let Some(obj) = v.as_object() else { return false };
    let required = schema["required"].as_array().cloned().unwrap_or_default();
    if required.iter().any(|k| k.as_str().is_some_and(|k| !obj.contains_key(k))) {
        return false;
    }
    for (k, p) in schema["properties"].as_object().into_iter().flatten() {
        let Some(x) = obj.get(k) else { continue };
        if let Some(choices) = p["enum"].as_array() {
            if !choices.contains(x) {
                return false;
            }
        }
        if let Some(want) = p["type"].as_str() {
            let whole = x.as_f64().is_some_and(|f| f.fract() == 0.0);
            let got = match x {
                Value::Array(_) => "array",
                Value::Null => "null",
                Value::Number(_) if whole && want == "integer" => "integer",
                Value::Number(_) => "number",
                Value::String(_) => "string",
                Value::Bool(_) => "boolean",
                Value::Object(_) => "object",
            };
            if got != want {
                return false;
            }
        }
    }
    true
}

// A job's energy, as measured on this computer (macmon on a Mac).
pub struct Energy {
    pub energy_j: f64,     // chip: CPU, GPU, Neural Engine, memory
    pub energy_net_j: f64, // the same minus the chip's idle baseline
    pub sys_energy_j: f64, // the whole computer
    pub source: String,
}

// The `usage` of a done frame: tokens, and energy when it was measured.
pub fn usage(prompt_tokens: Option<u64>, completion_tokens: Option<u64>, energy: Option<&Energy>) -> Value {
    let mut u = json!({ "prompt_tokens": prompt_tokens });
    if let Some(c) = completion_tokens {
        u["completion_tokens"] = json!(c);
    }
    if let Some(e) = energy {
        u["energy_j"] = json!(e.energy_j);
        u["energy_net_j"] = json!(e.energy_net_j);
        u["sys_energy_j"] = json!(e.sys_energy_j);
        u["energy_source"] = json!(e.source);
    }
    u
}

// ---- the model list -----------------------------------------------------------------
// One list says what the app can download and what it serves to the pool. The
// pool sends it (GET /app/models, worker/src/models.json), so models can change
// without an app update; the copy below is used when the pool can't be reached.
// Whatever the pool sends must pass the hard limits here, which only an app
// update can change. Nothing is ever downloaded or removed without a click.

// A model on the list.
#[derive(Clone, Debug, PartialEq)]
pub struct Model {
    pub name: String,         // the pool's name, e.g. "qwen3.5-9b"
    pub label: String,        // what people read, e.g. "Qwen 3.5 (9B)"
    pub tag: String,          // the Ollama tag served, e.g. "qwen3.5:9b"
    pub work: String,         // what it is for: "chat", "upscale"… (the window groups by it)
    pub line: String,         // one line about it, may be empty
    pub pull: Option<String>, // where Ollama downloads it from: our address (REGISTRY); None: `from` or `tag`
    pub from: Option<String>, // made from this download (with `ctx`), else `tag` is downloaded
    pub ctx: Option<u64>,     // the context length it is made with
    pub gb: f64,              // download size
    pub need_gb: u64,         // memory the computer needs
    // A file from the pool instead of an Ollama model (the upscalers' weights):
    // its name under /app/files/ and SHA-256. `tag` is then "file:<name>".
    pub file: Option<(String, String)>,
    // A picture model: `file` holds its Stable Diffusion weights, run with sd-cli.
    pub image: Option<ImageSettings>,
    // A background remover: `file` holds its ONNX model, run in the app (cutout.rs).
    pub cutout: bool,
}

// Decisions use Ollama's /v1/systemone, which needs this version or newer.
pub const OLLAMA_MIN: &str = "0.35.1";

// "0.36.0" >= "0.35.1"; a suffix such as "-rc1" is ignored, a missing part counts as 0.
pub fn version_at_least(version: &str, min: &str) -> bool {
    let parts = |s: &str| -> Vec<u64> {
        let core = s.trim().trim_start_matches('v').split(|c| c == '-' || c == '+').next().unwrap_or("");
        core.split('.').map(|p| p.parse().unwrap_or(0)).collect()
    };
    let (a, b) = (parts(version), parts(min));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    true
}

// How a picture model is run (sd-cli's options), from the pool's list.
#[derive(Clone, Debug, PartialEq)]
pub struct ImageSettings {
    pub steps: u32,       // --steps, 1-50
    pub cfg: f64,         // --cfg-scale, 0-20
    pub sampler: String,  // --sampling-method, one of SAMPLERS
    pub negative: String, // -n, at most 200 characters
    pub side: u32,        // the largest side it draws, 256-1024
}

// sd-cli's sampling methods the list may name.
pub const SAMPLERS: [&str; 8] = ["euler", "euler_a", "heun", "dpm2", "dpm++2s_a", "dpm++2m", "dpm++2mv2", "lcm"];
pub const IMAGE_SECONDS: u64 = 170; // a picture job is stopped after this (the pool waits 180 s)
pub const IMAGE_PROMPT: usize = 1000; // characters, as the pool
pub const CUTOUT_SECONDS: u64 = 50; // a cutout job is stopped after this (the pool waits 60 s)
pub const CUTOUT_FREE_GB: f64 = 10.0; // free memory a cutout needs: the mask model peaks at 8-9 GB (plans/pool-3d.md)

// Hard limits, whatever the list says.
pub const MAX_MODELS: usize = 8;
pub const MAX_MODEL_GB: f64 = 24.0;
pub const KEEP_FREE_GB: f64 = 10.0; // disk left free after a download
const SIZE_SLACK: f64 = 1.1; // a download may be at most 10% bigger than listed

// The built-in copy of the pool's list, for when the pool can't be reached (made by worker/built-in.mjs).
pub fn built_in_models() -> Vec<Model> {
    check_list(&serde_json::from_str(include_str!("models.json")).unwrap_or_default()).0
}

// A model on our own address, the only registry the list may name: "models.visualia.space/pool/qwen3.5:9b".
pub const REGISTRY: &str = "models.visualia.space/pool/";
fn good_pull(p: &str) -> bool {
    p.strip_prefix(REGISTRY).is_some_and(|rest| !rest.contains('/') && good_tag(rest))
}

// An Ollama library tag ("qwen3.5:9b") or a Hugging Face GGUF ("hf.co/owner/repo:Q4_K_M").
fn good_tag(t: &str) -> bool {
    let plain = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
    let (path, version) = t.split_once(':').unwrap_or((t, "latest"));
    let path_ok = match path.strip_prefix("hf.co/") {
        Some(rest) => rest.split('/').count() == 2 && rest.split('/').all(plain),
        None => plain(path),
    };
    t.len() <= 120 && path_ok && plain(version)
}

// Keeps the entries that pass the limits; says why each other one was dropped.
pub fn check_list(v: &Value) -> (Vec<Model>, Vec<String>) {
    let (mut kept, mut dropped) = (Vec::<Model>::new(), Vec::new());
    let Some(items) = v["models"].as_array() else { return (kept, vec!["no models array".into()]) };
    for (i, m) in items.iter().enumerate() {
        let s = |k: &str| m[k].as_str().map(str::to_string);
        let why = (|| {
            if kept.len() >= MAX_MODELS { return Err(format!("more than {MAX_MODELS} models")); }
            let name = s("name").filter(|n| n.len() <= 40 && !n.is_empty() && n.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || ".-".contains(c))).ok_or("bad name")?;
            if kept.iter().any(|k| k.name == name) { return Err(format!("{name}: twice")); }
            let label = s("label").filter(|l| !l.trim().is_empty() && l.chars().count() <= 40 && !l.chars().any(char::is_control)).ok_or(format!("{name}: bad label"))?;
            let short = |k: &str, max: usize| s(k).filter(|l| l.chars().count() <= max && !l.chars().any(char::is_control)).unwrap_or_default();
            let (work, line) = (short("work", 20), short("line", 120));
            if let Some(f) = m.get("file").filter(|f| !f.is_null()) {
                let file = f.as_str().filter(|f| good_file(f)).ok_or(format!("{name}: bad file"))?.to_string();
                let sha = s("sha256").filter(|h| h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())).ok_or(format!("{name}: bad sha256"))?;
                let gb = m["gb"].as_f64().filter(|g| *g > 0.0 && *g <= MAX_MODEL_GB).ok_or(format!("{name}: size missing or over {MAX_MODEL_GB} GB"))?;
                let need_gb = m["need_gb"].as_u64().filter(|n| *n <= 512).ok_or(format!("{name}: bad need_gb"))?;
                let image = match m.get("image") { None | Some(Value::Null) => None, Some(i) => Some(image_settings(i).ok_or(format!("{name}: bad image"))?) };
                let cutout = m["cutout"].as_bool() == Some(true);
                if cutout && image.is_some() { return Err(format!("{name}: a picture model or a background remover, not both")); }
                if cutout != file.ends_with(".onnx") { return Err(format!("{name}: a background remover is an .onnx file, and only it")); }
                return Ok(Model { name, label, work, line, pull: None, tag: format!("file:{file}"), from: None, ctx: None, gb, need_gb, file: Some((file, sha)), image, cutout });
            }
            if m.get("image").is_some_and(|i| !i.is_null()) { return Err(format!("{name}: a picture model needs a file")); }
            if m["cutout"].as_bool() == Some(true) { return Err(format!("{name}: a background remover needs a file")); }
            let tag = s("tag").filter(|t| good_tag(t)).ok_or(format!("{name}: bad tag"))?;
            let pull = match m.get("pull") { None | Some(Value::Null) => None, Some(p) => Some(p.as_str().filter(|p| good_pull(p)).ok_or(format!("{name}: bad pull"))?.to_string()) };
            let from = match m.get("from") { None | Some(Value::Null) => None, Some(f) => Some(f.as_str().filter(|f| good_tag(f)).ok_or(format!("{name}: bad from"))?.to_string()) };
            let ctx = match m.get("ctx") { None | Some(Value::Null) => None, Some(c) => Some(c.as_u64().filter(|c| (2048..=32768).contains(c)).ok_or(format!("{name}: bad ctx"))?) };
            if from.is_some() != ctx.is_some() { return Err(format!("{name}: from and ctx go together")); }
            if from.is_some() && tag.contains('/') { return Err(format!("{name}: a made model needs a plain tag")); }
            let gb = m["gb"].as_f64().filter(|g| *g > 0.0 && *g <= MAX_MODEL_GB).ok_or(format!("{name}: size missing or over {MAX_MODEL_GB} GB"))?;
            let need_gb = m["need_gb"].as_u64().filter(|n| *n <= 512).ok_or(format!("{name}: bad need_gb"))?;
            Ok(Model { name, label, work, line, pull, tag, from, ctx, gb, need_gb, file: None, image: None, cutout: false })
        })();
        match why { Ok(m) => kept.push(m), Err(e) => dropped.push(format!("model {i}: {e}")) }
    }
    (kept, dropped)
}

// (pool name, Ollama tag) for what the worker serves through Ollama.
pub fn served(list: &[Model]) -> Vec<(String, String)> {
    list.iter().filter(|m| m.file.is_none()).map(|m| (m.name.clone(), m.tag.clone())).collect()
}

// A file name the pool may list: plain, short, a Burnpack (.bpk) or an ONNX
// model (.onnx), both lower case, or Stable Diffusion weights (.safetensors or
// .gguf, any case).
fn good_file(f: &str) -> bool {
    let plain = |lower: bool| f.chars().all(|c| (if lower { c.is_ascii_lowercase() } else { c.is_ascii_alphabetic() }) || c.is_ascii_digit() || "._-".contains(c));
    let kind = if f.ends_with(".bpk") || f.ends_with(".onnx") { plain(true) } else { (f.ends_with(".safetensors") || f.ends_with(".gguf")) && plain(false) };
    f.len() <= 64 && kind && !f.starts_with('.')
}

// A picture model's `image` settings, or None when any is missing or out of bounds.
fn image_settings(i: &Value) -> Option<ImageSettings> {
    let steps = i["steps"].as_u64().filter(|n| (1..=50).contains(n))? as u32;
    let cfg = i["cfg"].as_f64().filter(|c| (0.0..=20.0).contains(c))?;
    let sampler = i["sampler"].as_str().filter(|s| SAMPLERS.contains(s))?.to_string();
    let negative = match i.get("negative") { None | Some(Value::Null) => String::new(), Some(n) => n.as_str()?.to_string() };
    if negative.chars().count() > 200 || negative.chars().any(char::is_control) { return None; }
    let side = i["side"].as_u64().filter(|n| (256..=1024).contains(n))? as u32;
    Some(ImageSettings { steps, cfg, sampler, negative, side })
}

// A side the model draws: a multiple of 64, from 256 to its own side (0: its side).
pub fn image_side(asked: u32, side: u32) -> u32 {
    let max = side.min(1024);
    if asked == 0 { return max; }
    ((asked + 32) / 64 * 64).clamp(256, max)
}

// sd-cli's arguments for one picture, the prompt as one argument (never a
// shell). No LoRA tags: sd-cli would read them as file names.
pub fn sd_args(s: &ImageSettings, weights: &str, prompt: &str, width: u32, height: u32, seed: Option<i64>, out: &str) -> Result<Vec<String>, String> {
    let prompt = prompt.trim();
    if prompt.is_empty() { return Err("no prompt".into()); }
    if prompt.chars().count() > IMAGE_PROMPT { return Err("prompt too long".into()); }
    if prompt.to_ascii_lowercase().contains("<lora:") { return Err("LoRA tags are not taken".into()); }
    let (w, h) = (image_side(width, s.side), image_side(height, s.side));
    let mut a: Vec<String> = vec!["-m".into(), weights.into(), "-p".into(), prompt.into()];
    if !s.negative.is_empty() { a.extend(["-n".into(), s.negative.clone()]); }
    a.extend([
        "-W".into(), w.to_string(), "-H".into(), h.to_string(),
        "-s".into(), seed.unwrap_or(-1).to_string(), // below 0: sd-cli picks one
        "--steps".into(), s.steps.to_string(), "--cfg-scale".into(), s.cfg.to_string(),
        "--sampling-method".into(), s.sampler.clone(), "-o".into(), out.into(),
    ]);
    Ok(a)
}

// A PNG's width and height from its header, else None.
pub fn png_size(b: &[u8]) -> Option<(u32, u32)> {
    if b.len() < 24 || &b[..8] != b"\x89PNG\r\n\x1a\n" { return None; }
    let n = |i: usize| u32::from_be_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]);
    Some((n(16), n(20)))
}

// The picture models on a list, for the worker (it keeps what the pool sent).
pub fn image_models(list: &[Model]) -> Vec<Model> {
    list.iter().filter(|m| m.image.is_some() && m.file.is_some()).cloned().collect()
}

// The background removers on the pool's list.
pub fn cutout_models(list: &[Model]) -> Vec<Model> {
    list.iter().filter(|m| m.cutout && m.file.is_some()).cloned().collect()
}


// Enough disk for a download of `gb`, keeping KEEP_FREE_GB free (None: unknown, allowed).
pub fn fits_disk(free_gb: Option<f64>, gb: f64) -> bool {
    free_gb.map_or(true, |f| f - gb * SIZE_SLACK >= KEEP_FREE_GB)
}

// The most a download listed at `gb` may really be, in bytes.
pub fn byte_limit(gb: f64) -> u64 {
    (gb.min(MAX_MODEL_GB) * SIZE_SLACK * 1e9) as u64
}

// Whether a computer with this much memory can run a model that needs `need`.
pub fn fits_memory(memory_gb: Option<u64>, need: u64) -> bool {
    memory_gb.map_or(true, |m| m >= need)
}

// A download's progress over all its parts, as a whole percent (None: not known yet).
pub fn percent(completed: u64, total: u64) -> Option<u64> {
    (total > 0).then(|| completed.min(total) * 100 / total)
}

// Temperatures of the graphics chip, °C (None: not measured).
pub fn too_hot(gpu_c: Option<f64>) -> bool {
    gpu_c.is_some_and(|c| c > TOO_HOT_C)
}
pub fn should_cool(gpu_c: Option<f64>) -> bool {
    gpu_c.is_some_and(|c| c > COOL_ABOVE_C)
}
pub fn cooled(gpu_c: Option<f64>, seconds: u64) -> bool {
    !gpu_c.is_some_and(|c| c > COOL_TO_C) || seconds >= COOL_MAX_SECONDS
}

// "12.34" or "?" for the log.
pub fn joules(j: Option<f64>) -> String {
    j.map_or("?".to_string(), |j| format!("{j}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ollama_versions() {
        assert!(version_at_least("0.35.1", OLLAMA_MIN));
        assert!(version_at_least("0.36.0", OLLAMA_MIN));
        assert!(version_at_least("1.0", OLLAMA_MIN));
        assert!(version_at_least("0.35.2-rc0", OLLAMA_MIN));
        assert!(!version_at_least("0.35.0", OLLAMA_MIN));
        assert!(!version_at_least("0.9.9", OLLAMA_MIN));
        assert!(!version_at_least("0.34.10", OLLAMA_MIN));
    }

    #[test]
    fn cutouts() {
        let f = "f".repeat(64);
        let (kept, dropped) = check_list(&json!({ "models": [
            { "name": "birefnet-lite", "label": "Remove background", "file": "birefnet_lite.onnx", "sha256": f, "gb": 0.224, "need_gb": 16, "cutout": true },
            { "name": "no-flag", "label": "x", "file": "a.onnx", "sha256": f, "gb": 0.1, "need_gb": 8 },
            { "name": "not-onnx", "label": "x", "file": "a.bpk", "sha256": f, "gb": 0.1, "need_gb": 8, "cutout": true },
            { "name": "no-file", "label": "x", "tag": "a:b", "gb": 0.1, "need_gb": 8, "cutout": true },
            { "name": "upper", "label": "x", "file": "A.onnx", "sha256": f, "gb": 0.1, "need_gb": 8, "cutout": true },
        ] }));
        assert_eq!(kept.len(), 1, "{dropped:?}");
        assert!(kept[0].cutout && kept[0].image.is_none());
        assert_eq!(cutout_models(&kept).len(), 1);
        assert_eq!(dropped.len(), 4);
        let Some(Frame::Job(j)) = parse_frame(r#"{"type":"job","id":"1","kind":"cutout","model":"birefnet-lite","image":"aGk="}"#) else { panic!() };
        assert!(j.cutout && !j.upscale && !j.draw && !j.decide);
    }

    #[test]
    fn lists_files() {
        let (kept, dropped) = check_list(&json!({ "models": [
            { "name": "upscale-fast", "label": "Upscaler", "file": "a_b.bpk", "sha256": "f".repeat(64), "gb": 0.005, "need_gb": 8 },
            { "name": "bad-file", "label": "x", "file": "../a.bpk", "sha256": "f".repeat(64), "gb": 0.1, "need_gb": 8 },
            { "name": "bad-hash", "label": "x", "file": "a.bpk", "sha256": "F".repeat(64), "gb": 0.1, "need_gb": 8 },
        ] }));
        assert_eq!(kept.len(), 1);
        assert_eq!(dropped.len(), 2);
        assert_eq!(kept[0].tag, "file:a_b.bpk");
        assert!(served(&kept).is_empty());
        assert_eq!(built_in_models().len(), 7);
        assert!(built_in_models().iter().all(|m| !m.work.is_empty() && !m.line.is_empty()));
    }

    #[test]
    fn lists_pictures() {
        let ok = json!({ "name": "chilloutmix", "label": "ChilloutMix", "file": "chilloutmix_NiPrunedFp16Fix.safetensors",
            "sha256": "f".repeat(64), "gb": 2.1, "need_gb": 16,
            "image": { "steps": 20, "cfg": 7, "sampler": "dpm++2m", "negative": "nsfw, nude, naked", "side": 512 } });
        let one = |m: Value| check_list(&json!({ "models": [m] }));
        let (kept, _) = one(ok.clone());
        assert_eq!(kept.len(), 1);
        let s = kept[0].image.clone().unwrap();
        assert_eq!((s.steps, s.sampler.as_str(), s.side), (20, "dpm++2m", 512));
        assert_eq!(image_models(&kept).len(), 1);
        assert!(served(&kept).is_empty());
        let bad = |k: &str, v: Value| { let mut m = ok.clone(); m["image"][k] = v; one(m).0.is_empty() };
        assert!(bad("steps", json!(0)) && bad("steps", json!(51)));
        assert!(bad("cfg", json!(21)) && bad("sampler", json!("rm -rf")));
        assert!(bad("negative", json!("x".repeat(201))) && bad("side", json!(2048)));
        let mut todo = ok.clone();
        todo["sha256"] = json!("TODO-sha256");
        assert!(one(todo).0.is_empty(), "a placeholder hash is dropped");
        let mut chat = json!({ "name": "x", "label": "X", "tag": "x:1b", "gb": 1.0, "need_gb": 8 });
        chat["image"] = ok["image"].clone();
        assert!(one(chat).0.is_empty(), "a picture model needs a file");
        assert!(!good_file("a.exe") && !good_file("A.bpk") && good_file("A_b-1.safetensors") && good_file("x.gguf"));
    }

    #[test]
    fn picture_jobs() {
        let Some(Frame::Job(j)) = parse_frame(r#"{"type":"job","id":"1","kind":"image","model":"chilloutmix","prompt":"a cat","width":512,"height":384}"#) else { panic!() };
        assert!(j.draw && !j.upscale && !j.decide);
        assert_eq!((j.prompt.as_str(), j.width, j.height, j.seed, j.negative), ("a cat", 512, 384, None, None));
        let neg = |n: &str| match parse_frame(&json!({ "type": "job", "id": "1", "kind": "image", "model": "m", "prompt": "a", "negative": n }).to_string()) { Some(Frame::Job(j)) => j.negative, _ => panic!() };
        assert_eq!(neg("blurry"), Some("blurry".into()));
        assert_eq!((neg(&"x".repeat(201)), neg("a\nb")), (None, None));
        let s = ImageSettings { steps: 20, cfg: 7.0, sampler: "dpm++2m".into(), negative: "nsfw".into(), side: 512 };
        let a = sd_args(&s, "/w.safetensors", " a \"cat\"; ls ", 1024, 700, Some(3), "/tmp/o.png").unwrap();
        let at = |k: &str| a[a.iter().position(|x| x == k).unwrap() + 1].clone();
        assert_eq!((at("-p"), at("-W"), at("-H"), at("-s"), at("--cfg-scale")), ("a \"cat\"; ls".into(), "512".into(), "512".into(), "3".into(), "7".into()));
        assert_eq!(sd_args(&s, "/w", "x", 0, 300, None, "/o").unwrap().iter().filter(|x| *x == "512" || *x == "320" || *x == "-1").count(), 3);
        assert!(sd_args(&s, "/w", "a <LoRA:x:1>", 512, 512, None, "/o").is_err());
        assert!(sd_args(&s, "/w", "  ", 512, 512, None, "/o").is_err());
        assert_eq!(png_size(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\x02\0\0\0\x01\x80"), Some((512, 384)));
        assert_eq!(png_size(b"nope"), None);
    }

    #[test]
    fn reads_upscale_jobs() {
        let Some(Frame::Job(j)) = parse_frame(r#"{"type":"job","id":"1","kind":"upscale","model":"upscale-fast","image":"aGk="}"#) else { panic!() };
        assert!(j.upscale && !j.decide);
        assert_eq!((j.model.as_str(), j.image.as_str()), ("upscale-fast", "aGk="));
        let done: Value = serde_json::from_str(&done_upscale("1", "aGk=", 8, 4, json!({}))).unwrap();
        assert_eq!((done["type"].as_str(), done["width"].as_u64(), done["image"].as_str()), (Some("done"), Some(8), Some("aGk=")));
    }

    #[test]
    fn tool_jobs() {
        let frame = r#"{"type":"job","id":"j-1","model":"gemma4-26b","max_tokens":16000,
            "messages":[{"role":"user","content":"Weather in Tartu?"},
              {"role":"assistant","content":"","tool_calls":[{"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tartu\"}"}}]},
              {"role":"tool","tool_call_id":"call_a","content":"-3 C, snow"}],
            "tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object"}}},
                     {"type":"function","function":{"name":"get_time"}}],
            "tool_choice":"auto"}"#;
        let Some(Frame::Job(j)) = parse_frame(frame) else { panic!() };
        let m = ollama_messages(&j.messages);
        assert_eq!(m[1]["tool_calls"][0]["function"]["arguments"]["city"], "Tartu", "arguments become an object");
        assert_eq!(m[2]["tool_name"], "get_weather", "a tool's answer names its tool");
        assert_eq!(ollama_tools(j.tools.as_ref(), j.tool_choice.as_ref()).unwrap().as_array().unwrap().len(), 2);
        assert_eq!(ollama_tools(j.tools.as_ref(), Some(&json!("none"))), None);
        let named = json!({ "type": "function", "function": { "name": "get_time" } });
        assert_eq!(ollama_tools(j.tools.as_ref(), Some(&named)).unwrap()[0]["function"]["name"], "get_time");
        let Some(Frame::Job(plain)) = parse_frame(r#"{"type":"job","id":"2","model":"x","messages":[],"tools":[]}"#) else { panic!() };
        assert!(plain.tools.is_none(), "no tools: a plain chat");

        // Ollama's answer back in OpenAI's shape, then the done frame.
        let calls = openai_calls(&[json!({ "function": { "name": "get_weather", "arguments": { "city": "Tartu" } } })], "j-1");
        assert_eq!(calls[0]["function"]["arguments"], r#"{"city":"Tartu"}"#);
        assert_eq!(calls[0]["id"], "call_j1_0");
        assert_eq!(calls[0]["type"], "function");
        let done: Value = serde_json::from_str(&done_tools("j-1", calls, usage(Some(40), Some(12), None))).unwrap();
        assert_eq!((done["finish_reason"].as_str(), done["usage"]["completion_tokens"].as_u64()), (Some("tool_calls"), Some(12)));
        let hi: Value = serde_json::from_str(&hello(&["gemma4-26b".into()])).unwrap();
        assert_eq!((hi["kind"].as_str(), hi["tools"].as_bool()), (Some("node"), Some(true)));
        assert_eq!(serde_json::from_str::<Value>(&working("j-1")).unwrap()["type"], "working");
    }

    #[test]
    fn checks_json() {
        let s = json!({ "type": "object", "required": ["a"], "properties": { "a": { "type": "integer" }, "b": { "enum": ["x", "y"] } } });
        assert!(fits(r#"{"a": 2}"#, Some(&s)));
        assert!(fits(r#"{"a": 2.0, "b": "x"}"#, Some(&s)));
        assert!(!fits(r#"{"a": 2.5}"#, Some(&s)));
        assert!(!fits(r#"{"b": "x"}"#, Some(&s)));
        assert!(!fits(r#"{"a": 1, "b": "z"}"#, Some(&s)));
        assert!(!fits("not json", None));
        assert_eq!(unfence("```json\n{\"a\":1}\n```"), "{\"a\":1}");
        assert_eq!(unfence(" {\"a\":1} "), "{\"a\":1}");
    }

    #[test]
    fn downloads() {
        assert_eq!(percent(0, 0), None);
        assert_eq!(percent(50, 200), Some(25));
        assert_eq!(percent(300, 200), Some(100));
        assert!(fits_memory(Some(16), 16) && !fits_memory(Some(16), 32) && fits_memory(None, 32));
    }

    #[test]
    fn model_list() {
        let b = built_in_models();
        assert_eq!(b.len(), 5, "the built-in list passes its own checks");
        assert_eq!(served(&b)[2], ("clef-flash".to_string(), "clef-flash-8k".to_string()));
        let one = |m: Value| check_list(&json!({ "models": [m] }));
        let ok = json!({ "name": "x", "label": "X", "tag": "x:1b", "gb": 1.0, "need_gb": 8 });
        assert_eq!(one(ok.clone()).0.len(), 1);
        let bad = |k: &str, v: Value| { let mut m = ok.clone(); m[k] = v; one(m).0.is_empty() };
        assert!(bad("gb", json!(25.0)), "over the size cap");
        assert!(bad("gb", json!(0)), "no size");
        assert!(bad("tag", json!("https://evil.example/x")), "not a tag");
        assert!(bad("tag", json!("hf.co/a/b/c:q")), "hf path too deep");
        assert!(bad("tag", json!("x; rm -rf /")), "odd characters");
        assert!(bad("name", json!("Qwen 9B")), "name not a pool name");
        assert!(bad("label", json!("a\nb")), "control characters");
        assert!(bad("from", json!("hf.co/a/b:q")), "from without ctx");
        assert!(!bad("pull", json!("models.visualia.space/pool/a:b")));
        for p in ["example.com/pool/a:b", "models.visualia.space/pool/../a:b", "models.visualia.space/pool/a/b:c", "http://models.visualia.space/pool/a:b", "a:b"] {
            assert!(bad("pull", json!(p)), "{p}");
        }
        assert!(!bad("tag", json!("hf.co/bartowski/Some_Model-GGUF:Q4_K_M")));
        let many: Vec<Value> = (0..12).map(|i| json!({ "name": format!("m{i}"), "label": "M", "tag": format!("m{i}:1b"), "gb": 1.0, "need_gb": 8 })).collect();
        let (kept, dropped) = check_list(&json!({ "models": many }));
        assert_eq!((kept.len(), dropped.len()), (MAX_MODELS, 4));
        assert!(check_list(&json!({ "nope": 1 })).0.is_empty());
        assert!(fits_disk(Some(30.0), 16.1) && !fits_disk(Some(25.0), 16.1) && fits_disk(None, 16.1));
        assert_eq!(byte_limit(10.0), 11_000_000_000);
        assert_eq!(byte_limit(100.0), byte_limit(MAX_MODEL_GB));
    }

    #[test]
    fn models_and_waits() {
        let m = parse_models("qwen3.5-9b=qwen3.5:9b,clef-flash=clef-flash-8k");
        assert_eq!(offered(&m, &["clef-flash-8k:latest".into()]), vec!["clef-flash".to_string()]);
        assert_eq!((backoff(0), backoff(3), backoff(9)), (1, 8, 60));
        assert!(cooled(Some(64.0), 0) && !cooled(Some(70.0), 10) && cooled(Some(70.0), 60) && cooled(None, 0));
    }
}
