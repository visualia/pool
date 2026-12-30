# The pool server

`pool.visualia.space`: the join page, sign-in, and one `Pool` Durable Object per school, in `src/index.js`
(`plans/pool.md`). It keeps no data: sign-in asks the gateway (`ForPool`), and the gateway reaches the pool only
through the `ForGateway` service binding. The frames are in [`../protocol/frames.md`](../protocol/frames.md).

## Routes

| Route | What |
|---|---|
| `GET /join` | the join page (`public/join.html`): sign in, pick a model, join from the browser tab |
| `POST /login`, `POST /logout`, `GET /me` | the course key in, a signed cookie out |
| `GET /connect` | the WebSocket a worker (tab, app or program) joins with |
| `GET /status` | what the signed-in person's school pool is doing now, as JSON (see Status below) |
| `GET /app/models` | the model list (`src/models.json`); the app checks it against its own limits |
| `GET /app/update/<target>/<arch>/<version>` | the update manifest when a newer app exists, else 204 |
| `GET /app/files/<name>` | updates and model files, from the R2 bucket `visualia-pool-app` |
| `GET /app/download/<target>-<arch>` | a redirect to the newest app for that platform (`darwin-aarch64`), else 404 |

The `/app/` routes need no sign-in: the app checks each update's signature and each file's SHA-256. Changing
`src/models.json` needs a deploy here, not an app update.

## Status

`GET /status` with the sign-in cookie (any course key of the school, student or teacher), and the same object
through `ForGateway.status(school)`, which the gateway serves as `GET /v1/pool/status` to a course key of that
school. Written by `Pool.status()` in `src/index.js`:

| Field | What |
|---|---|
| `at`, `since` | now, and when the school's Pool last woke; `not_served` counts from `since` |
| `computers` | each worker that said hello: `tag`, `kind` (`tab` or `node`), `models` it offers, `busy`, and `job` (`kind`, `model`) while busy |
| `online`, `busy` | how many computers, how many of them busy |
| `running` | jobs running now, `{ kind, model, n }` |
| `queued` | always 0: the pool keeps no queue, a job with no free worker is refused at once |
| `not_served` | `{ kind, model, reason, n }`, `reason` `none free` or `failed`; the gateway then sends chat and decisions to a paid model, and answers picture jobs with an error |

Kinds are the frames' `kind`s (`chat` for chat, `image` for pictures). What it never holds: who lent a computer,
who asked, a prompt or an answer. `tag` is 8 random hex characters made when the worker connects, new at each
connection, and says nothing about the person; a class with one lent computer can still tell whose it is. The counts
live in the Pool's memory only and start again when it sleeps: nothing is stored.

## Run and deploy

| What | How |
|---|---|
| Locally, with the rest of Visualia | `npm run dev` in visualia/visualia: the pool at http://127.0.0.1:8788/join |
| Locally, alone | `npm run dev -w worker` (sign-in then fails: it needs the gateway) |
| Deploy | `npm run deploy -w worker` |

Locally it needs `worker/.dev.vars` with `SESSION_SECRET=<any long random text>` and
`ORIGIN=http://pool.visualia.space` (wrangler dev rewrites the Origin header to the route's host), and
`app/upscale/build-web.sh` run once for the tab's upscaler.

## Tests and measurements

- `npm test -w worker`: status (`test/status-test.mjs`, no network), then depth jobs, in Node and in the page. Needs the research checkout beside this one, or
  `DEPTH_DATA`.
- `node meter.mjs [model] [runs]`: a model's energy on a fixed prompt, on a Mac. It waits a minute, and for the GPU to
  be under 60 °C, before each run.

## Models

Every model is in `src/models.json`: its name and line on screen, what it is for, its size, where the app and the
browser get it. The server, the app and the Join page read that one file.

To add or change one: edit `src/models.json`, run `node built-in.mjs` (the app's own copy, for when the pool can't be
reached), `npm test`, `npm run check-models` (every file on the list is on the server), then deploy.

`node publish-model.mjs <name>` copies a model's file from its `source` to our storage, checked against its SHA-256.
For chat models it can also copy everything Ollama or the browser needs, but that is off: they still come from
ollama.com and Hugging Face (`"ours": false`), and `models.visualia.space` is not set up (`wrangler.jsonc`).
