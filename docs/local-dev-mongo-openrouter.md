# Local dev: fully headless MongoDB + OpenRouter

Get SillyTavern running with **MongoDB chat persistence** and **OpenRouter** on **Windows, macOS, or Linux** in about 5–10 minutes — **without opening the UI** for basic setup.

The basic local setup is **fully headless**. OpenRouter provider and model are configured from `.env.local`. The web UI at [http://127.0.0.1:8000](http://127.0.0.1:8000) is **optional** for manual debugging only.

## Requirements

| Requirement | Notes |
|-------------|-------|
| **Node.js** >= 20 | See `package.json` `engines.node` |
| **npm** | Bundled with Node |
| **Git** | Clone the repo |
| **Docker** | Replica-set MongoDB in container `sillytavern-mongo-test` |
| **OpenRouter API key** | [openrouter.ai](https://openrouter.ai/) |
| **OpenRouter model id** | [openrouter.ai/models](https://openrouter.ai/models) |
| **MongoDB Compass** | Optional GUI for inspecting data |

### Platform notes

| Platform | Shell | Docker |
|----------|-------|--------|
| **Windows** | PowerShell or Windows Terminal | **Docker Desktop** must be running before `npm run dev:local` |
| **macOS** | Terminal | **Docker Desktop** must be running |
| **Linux** | bash/zsh/etc. | **Docker Engine** installed; your user can run `docker` without sudo (or use sudo consistently) |

All `npm run dev:*` commands invoke `scripts/dev/*.mjs` and behave the same on every OS. `scripts/dev/*.ps1` files are thin optional wrappers for Windows — **prefer `npm run dev:*`**.

## Quick start

```bash
git clone <your-repo-url>
cd SillyTavern
npm install
npm run dev:init
# edit .env.local — set OPENROUTER_API_KEY and OPENROUTER_MODEL
npm run dev:local
```

Second terminal:

```bash
npm run dev:console
```

Verify stack:

```bash
npm run dev:check -- --require-server
```

## Environment reference (`.env.local`)

Created by `npm run dev:init` from `.env.example` (only if missing). Never committed.

| Variable | Required | Description |
|----------|----------|-------------|
| `SILLYTAVERN_CHATSTORAGE_DRIVER` | yes | Use `mongo` for local Mongo ChatStore |
| `MONGODB_URL` | yes | Default: `mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true` |
| `SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME` | yes | Default: `sillytavern_dev` |
| `SILLYTAVERN_BASE_URL` | yes | Default: `http://127.0.0.1:8000` |
| `SILLYTAVERN_LLM_PROVIDER` | yes | Must be `openrouter` |
| `OPENROUTER_API_KEY` | yes | Real `sk-or-...` key (placeholder rejected by bootstrap) |
| `OPENROUTER_MODEL` | yes | OpenRouter model id, e.g. `google/gemma-4-26b-a4b-it` |

### Example `.env.local`

```dotenv
SILLYTAVERN_CHATSTORAGE_DRIVER=mongo
MONGODB_URL=mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME=sillytavern_dev
SILLYTAVERN_BASE_URL=http://127.0.0.1:8000

SILLYTAVERN_LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=sk-or-v1-your-real-key-here
OPENROUTER_MODEL=google/gemma-4-26b-a4b-it
```

### Editing `.env.local` by platform

**Windows:**

```powershell
notepad .env.local
```

**macOS:**

```bash
open -e .env.local
```

**Linux:**

```bash
nano .env.local
```

or `xdg-open .env.local`.

## Command reference

| Command | Purpose |
|---------|---------|
| `npm run dev:init` | Copy `.env.example` → `.env.local` if missing |
| `npm run dev:local` | Mongo + replica set + provider config + start Tavern |
| `npm run dev:console` | Interactive headless API terminal client (streaming) |
| `npm run dev:check` | Prerequisites; server checks **WARN** if Tavern down |
| `npm run dev:check -- --require-server` | Full check; **FAIL** if Tavern not running |
| `npm run dev:configure-provider` | Re-apply key + settings from `.env.local` (diagnostics) |
| `npm run dev:write-openrouter-secret` | Write OpenRouter key to `secrets.json` only (no Mongo) |

## What `npm run dev:local` does

1. Validates `.env.local` (`SILLYTAVERN_LLM_PROVIDER`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`)
2. Fails early if port **8000** is already in use
3. Starts/reuses Docker container **`sillytavern-mongo-test`** (`mongo:7`, host port **27018**, volume `sillytavern-mongo-test-data`)
4. Initializes replica set **`rs0`**, waits for **PRIMARY**
5. Verifies Mongo **ping** and **transactions** from the host
6. Runs **`dev:configure-provider`**:
   - `data/default-user/secrets.json` → `api_key_openrouter` (UTF-8, no BOM)
   - `data/default-user/settings.json` → `main_api=openai`, `chat_completion_source=openrouter`, `openrouter_model=<OPENROUTER_MODEL>`
7. Spawns **`node server.js --disableCsrf`** with:
   - `SILLYTAVERN_CHATSTORAGE_DRIVER`, `MONGODB_URL`, `SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME`
   - `HEADLESS_PROVIDER_TYPE`, `HEADLESS_PROVIDER_BASE_URL`, `HEADLESS_PROVIDER_MODEL`, `HEADLESS_PROVIDER_API_KEY`

Expected console output:

```text
MongoDB: OK
Replica set: rs0 PRIMARY
Chat storage driver: mongo
Database: sillytavern_dev
LLM provider: OpenRouter
OpenRouter model: google/gemma-4-26b-a4b-it
OpenRouter key: configured
Tavern: http://127.0.0.1:8000
Console client: npm run dev:console
```

`--disableCsrf` is **local development only** so headless POST clients work without browser CSRF tokens. Do not expose this server publicly.

## Headless API provider configuration

The Headless API does **not** read UI settings or `secrets.json` for generation defaults. It uses **`HEADLESS_PROVIDER_*`** on the server process:

| Env var (set by `dev:local`) | Value |
|------------------------------|-------|
| `HEADLESS_PROVIDER_TYPE` | `openai-compatible` |
| `HEADLESS_PROVIDER_BASE_URL` | `https://openrouter.ai/api/v1` |
| `HEADLESS_PROVIDER_MODEL` | `OPENROUTER_MODEL` from `.env.local` |
| `HEADLESS_PROVIDER_API_KEY` | `OPENROUTER_API_KEY` from `.env.local` |

### Check provider status (all platforms)

```bash
node -e "fetch('http://127.0.0.1:8000/api/headless/provider/status').then(r=>r.json()).then(j=>console.log(JSON.stringify(j,null,2))).catch(e=>{console.error(e.message);process.exit(1)})"
```

Expected:

```json
{
  "ok": true,
  "configured": true,
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "https://openrouter.ai/api/v1",
    "model": "google/gemma-4-26b-a4b-it",
    "hasApiKey": true
  }
}
```

- `GET /api/headless/health` — `{ ok: true, mode: "headless" }` only
- `GET /api/headless/provider/status` — provider configuration (use this for `configured`)

## Headless console

With Tavern running:

```bash
npm run dev:console
```

Expected:

```text
Headless: ok
Provider: configured true
  model: google/gemma-4-26b-a4b-it
  baseUrl: https://openrouter.ai/api/v1

Generation: streaming
```

Flow: select character → create/open chat → send message → assistant text **streams** in the terminal (`POST /generate-stream` SSE).

If `configured=false`, the console prints steps to fix `.env.local` / `dev:configure-provider` / `dev:check` — **not** UI instructions.

### Streaming debug

```bash
HEADLESS_CONSOLE_DEBUG_STREAM=1 npm run dev:console
```

```powershell
$env:HEADLESS_CONSOLE_DEBUG_STREAM="1"; npm run dev:console
```

Prints chunk/token timing to **stderr** (never API keys).

### Tokenizer log

```text
Instantiated the tokenizer for llama
```

Normal `console.info` from `src/endpoints/tokenizers.js` when a tokenizer is lazy-loaded for token counting. **Not an error** unless followed by a stack trace or failed request.

## MongoDB inspection

### MongoDB Compass

**Connection string:**

```text
mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
```

**Database:** `sillytavern_dev`

**Collections:** `chat_sessions`, `chat_messages`, `chat_write_requests`

### Compass filters

Active sessions (not soft-deleted):

```json
{
  "deleted_at": null
}
```

Messages matching a marker:

```json
{
  "message_text": {
    "$regex": "YOUR_MARKER",
    "$options": "i"
  }
}
```

### mongosh via Docker

Recent messages:

```bash
docker exec sillytavern-mongo-test mongosh --quiet sillytavern_dev --eval "db.chat_messages.find({},{message_text:1,sequence:1,role:1,created_at:1}).sort({created_at:-1}).limit(5).toArray()"
```

Marker search:

```bash
docker exec sillytavern-mongo-test mongosh --quiet sillytavern_dev --eval "db.chat_messages.find({message_text:/YOUR_MARKER/i},{message_text:1,sequence:1,role:1,created_at:1}).sort({created_at:-1}).limit(10).toArray()"
```

### Persistence check (restart)

1. Send a distinctive message via `npm run dev:console` (note the text).
2. Stop Tavern (**Ctrl+C** in the `dev:local` terminal).
3. Run `npm run dev:local` again — message should still be in Mongo / reloadable in console.
4. `docker restart sillytavern-mongo-test` — wait for PRIMARY (`npm run dev:check`), restart Tavern — data should still be in volume `sillytavern-mongo-test-data`.

Mongo stores chats/messages; Tavern is the API layer — data survives Tavern restarts and container restarts (same Docker volume).

## What is stored where

| Location | Contents | Commit? |
|----------|----------|---------|
| `.env.example` | Template, placeholders only | yes |
| `.env.local` | Real key + model | **never** |
| `data/default-user/secrets.json` | `api_key_openrouter` | **never** |
| `data/default-user/settings.json` | Chat Completion + OpenRouter model fields | **never** |
| MongoDB `sillytavern_dev` | Sessions, messages, write requests | N/A (local DB) |
| `HEADLESS_PROVIDER_*` (process env) | Headless default provider | N/A |
| `scripts/dev/*` | Bootstrap/diagnostics | yes |
| `runs/**` | Local verification artifacts | **never** (gitignored) |

## Diagnostics

```bash
npm run dev:check
```

Checks: Node, npm, Docker, container `sillytavern-mongo-test`, replica set PRIMARY, Mongo ping/transactions, `.env.local`, `OPENROUTER_API_KEY`, `OPENROUTER_MODEL`, `secrets.json` (JSON, no BOM), `settings.json` (OpenRouter fields). Port 8000 / Headless API: **WARN** if server down.

```bash
npm run dev:check -- --require-server
```

All checks must pass, including `/api/headless/provider/status` → `configured=true`.

## Platform port troubleshooting

### Windows — port 8000

```powershell
Get-NetTCPConnection -LocalPort 8000 -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess
Get-Process -Id <PID>
Stop-Process -Id <PID> -Force
```

```cmd
netstat -ano | findstr :8000
taskkill /PID <PID> /F
```

### macOS / Linux — port 8000

```bash
lsof -iTCP:8000 -sTCP:LISTEN -n -P
kill <PID>
```

```bash
ss -ltnp | grep ':8000'
kill <PID>
```

Port **27018** conflicts: stop the other Mongo/process using that port, or adjust manually (not supported by default bootstrap).

## Troubleshooting

| Symptom | What to try |
|---------|-------------|
| Docker daemon not running | Start Docker; `docker ps`; `npm run dev:local` |
| Port 8000 busy | Free port (see above); separate from provider config errors |
| Port 27018 busy | Stop conflicting service/container |
| `.env.local` missing | `npm run dev:init` |
| `OPENROUTER_API_KEY` placeholder | Real key in `.env.local` |
| `OPENROUTER_MODEL` missing | Valid id, e.g. `google/gemma-4-26b-a4b-it` |
| `configured=false` | Fix env, `npm run dev:configure-provider`, restart `dev:local` |
| OpenRouter 502 / billing error | Bootstrap OK; check openrouter.ai account/model |
| Compass cannot connect | Replica-set URL + `directConnection=true` |
| Stream all at once | `HEADLESS_CONSOLE_DEBUG_STREAM=1`; avoid `--no-stream` |
| `Instantiated the tokenizer for llama` | Normal unless error follows |

## Security

- Never commit `.env.local`, `secrets.json`, `settings.json`, or real OpenRouter keys
- Never commit `runs/**` verification output
- Do not expose port **8000** on untrusted networks
- Headless API authentication (`HEADLESS_API_KEY`) is **not** implemented — add before public deployment
- Bootstrap scripts print **masked** keys only

## Backend integration

If an external backend integrates with this Tavern instance:

- Call the **Headless API** (`/api/headless/...`) for chats and generation
- Do **not** write chat data directly to MongoDB — Mongo is persistence; SillyTavern owns the storage contract
- Current local owner handle: **`default-user`**
- Multi-user owner mapping is future work
- See also [MongoDB chat storage](chat-storage-mongo.md), [Headless API](../HEADLESS.md), [OpenAPI](../public/openapi/headless-api.yaml)

## PowerShell wrappers (optional)

`scripts/dev/*.ps1` delegate to the Node scripts. Use `npm run dev:*` on all platforms.

## Related docs

- [MongoDB chat storage](chat-storage-mongo.md)
- [Headless provider env](../HEADLESS.md#default-provider-env-config)
- [Headless demo client](headless/DEMO_CLIENT.md)
