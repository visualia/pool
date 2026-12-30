<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-dark.svg">
  <img src=".github/logo.svg" alt="Visualia" width="96">
</picture>

# Visualia Pool

Run AI models on computers you already have, and share them. A computer joins the pool with the app or in a browser.
Each piece of work goes to a free computer that has the right model: chat, upscaling an image, removing a background,
a depth map.

<img src=".github/task.png" alt="Example: one message answered by two models on two computers in the pool, with the time and energy of each" width="800">

## Download

| Mac | Windows | Linux | Browser |
|---|---|---|---|
| [Download](https://pool.visualia.space/app/download/darwin-aarch64) | [Download](https://pool.visualia.space/app/download/windows-x86_64) | [Download](https://pool.visualia.space/app/download/linux-x86_64) | [Join](https://pool.visualia.space/join) |
| Apple Silicon | x64 | x86_64, AppImage | Chrome or Edge |
| First start: System Settings, Privacy & Security, Open Anyway | First start: More info, Run anyway | First start: `chmod +x` the file | Nothing to install |

You need a key from whoever runs your pool. For chat, the app also needs [Ollama](https://ollama.com/download) 0.35.1 or
newer. The Windows and Linux apps are new: they open and update in our tests, but have not yet done work on a real
computer.

## For system administrators

| | App | Browser |
|---|---|---|
| Connects to | `pool.visualia.space` | `pool.visualia.space`, `huggingface.co`, `*.hf.co`, `raw.githubusercontent.com` |
| Open ports | none, it only connects out (HTTPS and WebSocket) | none |
| Also uses | Ollama on `127.0.0.1:11434`, which downloads chat models from `ollama.com` and `hf.co` itself | nothing |
| Installs | a normal app, on Windows for the current user only | nothing |
| Keeps on the computer | the key in the system keychain, model files | a sign-in cookie, model files |
| Starts with the computer | no | no |
| Updates | when someone clicks Update, signature checked | on reload |

- **Prompts and answers** pass through the pool's memory to one computer. The pool does not store them. The model,
  time, energy and who ran it are recorded.
- **Turn off updates.** Mac: `defaults write space.visualia.pool Updates off`. Windows: the string `Updates` = `off` in
  `HKLM\SOFTWARE\Policies\Visualia\Pool`.
- **Stop it.** Leave or quit on one computer. Block `pool.visualia.space` for a whole network.
- **Check it.** [`protocol/frames.md`](protocol/frames.md) lists every address and message.
  [`native.rs`](app/pool-core/src/native.rs) is all of the app's network and file code.

## How it is built

| Part | Written in | Runs models with |
|---|---|---|
| [App and command line](app/README.md) | Rust, Tauri | Ollama for chat, Burn and ONNX Runtime for images |
| [Browser page](worker/public/join.html) | JavaScript, no framework | WebLLM on WebGPU for chat, WebAssembly for images |
| [Server](worker/README.md) | JavaScript on Cloudflare Workers | none, it only passes work on |

The models on offer are listed in [`worker/src/models.js`](worker/src/models.js). To build, test or release, see the
[app](app/README.md) and [server](worker/README.md) READMEs. The studio that sends the work is
[visualia/visualia](https://github.com/visualia/visualia).

MIT licence. Models keep their own licences ([NOTICE.md](NOTICE.md)).
