# What the MIT licence does not cover

`LICENSE` is MIT, held by "The Visualia authors". Copyright stays with each
author, and the git history shows who wrote what. The licence covers the code
and docs written for this repository: the pool Worker (`worker/`), the app
(`app/`) and `protocol/frames.md`. It does not cover everything the pool
handles, and this file lists what it does not.

## Copied from visualia

`vendor/` holds files copied from the `visualia/visualia` repository (the
revision is in `vendor/SOURCE`): the style sheets and the text helpers. They
are written by the same authors under the same MIT licence, and are copied so
that this repository builds on its own.

## Models

No model weights are in this repository. The app and the join tab download
models when the person sharing their computer chooses to (Ollama tags,
Hugging Face files, ONNX files for upscaling, cutout and depth). Each model
stays under its own licence and terms, as given on its model card, and that
licence applies to whoever downloads and runs it. The list of models the pool
offers is `worker/src/models.json`. Folders where downloaded models are kept
locally (for example `app/upscale/models/`) are not tracked in git.

One of them we pass on ourselves under terms that differ from the usual open licences: **ChilloutMix**
(https://civitai.com/models/6424), a merge that includes Dreamlike Diffusion 1.0
(https://huggingface.co/dreamlike-art/dreamlike-diffusion-1.0), under a modified CreativeML OpenRAIL-M licence.
Neither the model nor its images may be used commercially, published images must say that ChilloutMix made them,
it must not be used to imitate real people, and whoever passes it on must keep these terms.

## Third-party code

Libraries come from npm and crates.io and keep their own licences. They are
not copied into the repository: `node_modules/` and `app/target/` are
ignored.

## What people send through the pool

A job's prompt, picture and answer belong to the person who sent them. The
pool passes them to one computer and keeps none of them (`plans/pool.md` in
visualia, and `protocol/frames.md`).

## What was checked

On 2026-11-28 the tracked files were checked for fonts, model weights
(`.onnx`, `.gguf`), WebAssembly and vendored third-party code. None were
found. The app icons are this project's own. If something third-party is
added later, give it a `LICENSE-*` file beside it and a line here.
