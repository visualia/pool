<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-dark.svg">
  <img src=".github/logo.svg" alt="Visualia" width="96">
</picture>

# Visualia Pool

A school shares its own computers for AI work. A computer joins the pool, does work for everyone in the school's pool,
and sends the result back. The pool records the model, tokens, time, energy and who served each job, never what was
asked or answered.

This repository holds everything that runs on a computer in the pool, and the one server it talks to. The rest of
Visualia (the studio, the gateway, the plans) is [visualia/visualia](https://github.com/visualia/visualia); a path
like `plans/pool.md` in a comment here means that repository.

## Download

| Where | How |
|---|---|
| Mac with Apple Silicon | [Visualia Pool for Mac](https://pool.visualia.space/app/download/darwin-aarch64), always the newest version. Unpack it and move it to Applications. It is not notarised by Apple yet, so the first start is blocked: open System Settings, Privacy & Security, and click Open Anyway |
| Windows (x64) | [Visualia Pool for Windows](https://pool.visualia.space/app/download/windows-x86_64), one program, no installer. It is not signed, so Windows may warn at the first start: More info, then Run anyway |
| Linux (x86_64) | [Visualia Pool for Linux](https://pool.visualia.space/app/download/linux-x86_64), one AppImage. Make it executable (`chmod +x`), then open it |
| Any browser | [pool.visualia.space/join](https://pool.visualia.space/join), nothing to install |

The Mac app finds new versions itself and installs one only when someone clicks Update. On Windows and Linux, download
the new version here. Those two are new: their first screen opens in our build tests, but a whole job has not been tried
on a real computer yet.

Every push also builds all three on the [`check.yml` runs page](https://github.com/visualia/pool/actions/workflows/check.yml),
kept 14 days, GitHub sign-in needed.

<img src="app/screenshot.png" alt="The Visualia Pool app in the pool: its models, the computer's memory, heat and power, and the work it has done" width="320">

## How it works

1. Someone signs in with their course key, in the app, the program or the join page, and joins. The computer opens
   one connection out to pool.visualia.space and says which models it has. It opens no port.
2. When anyone in the school uses a pool model in Visualia (chat, a decision, upscaling, a picture), the gateway
   passes the job to that school's pool. The pool gives it to a free computer that has the model, the one idle
   longest.
3. The computer runs the job itself and streams the answer back with the model, tokens, time and energy. The prompt
   passes through the pool's memory to that one computer and is never stored.
4. With no computer free, a chat goes to another model through the gateway, and upscaling or a picture says no
   computer can do it right now. A computer over 85 °C takes no jobs until it cools down.

## Where the models come from

| What | From |
|---|---|
| The list of models | the pool, at `/app/models` ([`worker/src/models.js`](worker/src/models.js)). The app checks every entry against limits built into it (at most 8 models, 24 GB each, Ollama or hf.co tags only). Changing the list needs a pool deploy, not an app update |
| Chat and decision models | Ollama downloads them, from its own library or from Hugging Face (hf.co tags), only when someone clicks Get |
| Upscalers, depth, pictures, cutouts | files from the pool, at `/app/files/`, each checked against the SHA-256 in the list |
| In a browser tab | the chat model from Hugging Face, the depth model from the pool |

Ollama itself, and the picture and cutout helpers, are separate installs on the computer.

| Folder | What |
|---|---|
| [`protocol/frames.md`](protocol/frames.md) | what goes over the wire, both directions. **Start here** |
| [`app/`](app/README.md) | the Visualia Pool app and the `visualia-pool-cli` program (Rust, macOS, Windows and Linux) |
| [`worker/`](worker/README.md) | `pool.visualia.space`: the join page (a browser tab can join too), sign-in, one pool per school |
| `vendor/` | the style sheets, text helper, model list and work button, copied from visualia's `packages/` by `node vendor/sync.mjs`. Never edited here |

## For IT

1. [`protocol/frames.md`](protocol/frames.md): every address, the sign-in, every frame.
2. [`app/README.md`](app/README.md): what a computer in the pool does, never does, and how to stop it.
3. [`app/pool-core/src/`](app/pool-core/src/): the code that runs. [`native.rs`](app/pool-core/src/native.rs) does
   all the input and output: the connection to pool.visualia.space, the calls to Ollama on this computer, and the
   model files it downloads. [`core.rs`](app/pool-core/src/core.rs) makes the decisions and does no input or output.
4. [`app/src-tauri/capabilities/default.json`](app/src-tauri/capabilities/default.json) (what the window may ask for)
   and [`app/src-tauri/tauri.conf.json`](app/src-tauri/tauri.conf.json) (its Content Security Policy and update key).

## Run

Needs Node 22 or newer. The app and the program also need Rust (`rustup`) and Ollama.

| What | How |
|---|---|
| The program, against the live pool | `cd app && cargo build --release -p pool-core`, then `VISUALIA_KEY=<course key> target/release/visualia-pool-cli` |
| The app | `npm install`, then `cd app && npm run dev` (debug window) or `npm run build` |
| The pool server, locally | `npm run dev` in visualia/visualia (it starts this one too); see [`worker/README.md`](worker/README.md) |
| Tests | `cd app && cargo test -p pool-core --no-default-features`; `npm test -w worker` |
| A fresh screenshot for this README | `cd app && node screenshot.mjs`: the real window in Chrome, with made-up models and work |

## Builds

Every push runs [`check.yml`](.github/workflows/check.yml): the core's tests, the core as WebAssembly, the text checks,
and Windows and Linux builds of the app (kept 14 days on the run's page). Releases will be built in GitHub
Actions from a tag, signed and attested, so anyone can check a binary came from the commit they read. Until then they
are built and ad-hoc signed by hand.
