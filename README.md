# SillyTavern

LLM Frontend for Power Users

## Local dev quick start: fully headless MongoDB + OpenRouter

Cross-platform local setup with **MongoDB chat storage**, **OpenRouter** from `.env.local`, and **no UI required** for the basic flow. Full details: [docs/local-dev-mongo-openrouter.md](docs/local-dev-mongo-openrouter.md).

### Requirements

- **Node.js** >= 20 and **npm** (`package.json` `engines.node`)
- **Git**
- **Docker Desktop** (Windows, macOS) or **Docker Engine** (Linux) — daemon must be running
- **OpenRouter API key** from [openrouter.ai](https://openrouter.ai/)
- **MongoDB Compass** (optional, for inspecting chat data)

Platform notes:

| Platform | Terminal | Docker |
|----------|----------|--------|
| **Windows** | PowerShell or Windows Terminal | Docker Desktop must be started |
| **macOS** | Terminal | Docker Desktop must be started |
| **Linux** | any shell | Docker Engine installed and available to your user (`docker ps` works) |

All bootstrap commands below use **Node/npm** and are identical on Windows, macOS, and Linux. `scripts/dev/*.ps1` are optional Windows wrappers only — use `npm run dev:*` as the canonical interface.

### Clone and install

```bash
git clone <repo-url>
cd SillyTavern
npm install
```

### Create local env

```bash
npm run dev:init
```

Creates `.env.local` from `.env.example` if the file does not exist yet (never overwrites an existing file).

Edit `.env.local` on your platform:

**Windows (PowerShell):**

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

or:

```bash
xdg-open .env.local
```

### Configure `.env.local`

Minimal example (placeholders only — use your real key):

```dotenv
SILLYTAVERN_CHATSTORAGE_DRIVER=mongo
MONGODB_URL=mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME=sillytavern_dev
SILLYTAVERN_BASE_URL=http://127.0.0.1:8000

SILLYTAVERN_LLM_PROVIDER=openrouter
OPENROUTER_API_KEY=sk-or-v1-your-real-key-here
OPENROUTER_MODEL=google/gemma-4-26b-a4b-it
```

- **`OPENROUTER_API_KEY`** — your real developer key (never commit).
- **`OPENROUTER_MODEL`** — OpenRouter **model id** from [openrouter.ai/models](https://openrouter.ai/models) (example: `google/gemma-4-26b-a4b-it`), not a display name.
- **`.env.local`** is gitignored — **never commit** it.

The basic local setup is **fully headless**. OpenRouter provider and model are configured from `.env.local`. The UI is optional for manual debugging only.

### Start local fully headless stack

```bash
npm run dev:local
```

This command:

1. Validates `.env.local` (provider, key, model — rejects placeholders)
2. Starts or reuses Docker container **`sillytavern-mongo-test`** (`mongo:7`, port **27018**)
3. Initializes replica set **`rs0`** and waits for **PRIMARY**
4. Verifies Mongo ping and transactions
5. Runs provider configuration — writes OpenRouter key to `data/default-user/secrets.json`, patches `data/default-user/settings.json` for Chat Completion + OpenRouter model
6. Starts Tavern with Mongo env vars and **`HEADLESS_PROVIDER_*`** (`node server.js --disableCsrf`, local dev only)

Expected output (model id matches your `.env.local`):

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

Leave this terminal open. Press **Ctrl+C** to stop Tavern (Mongo container keeps running).

### Run headless console

In a **second terminal** (same repo directory):

```bash
npm run dev:console
```

Expected startup:

```text
Headless: ok
Provider: configured true
  model: google/gemma-4-26b-a4b-it
  baseUrl: https://openrouter.ai/api/v1

Generation: streaming
```

Then: pick a character → create or open a chat → type a message. The assistant reply **streams token-by-token** in the terminal. **No UI** is required for this flow.

Streaming debug (optional):

```bash
# macOS / Linux
HEADLESS_CONSOLE_DEBUG_STREAM=1 npm run dev:console
```

```powershell
# Windows PowerShell
$env:HEADLESS_CONSOLE_DEBUG_STREAM="1"; npm run dev:console
```

### Check provider status

Cross-platform (Node 18+ `fetch`, no PowerShell required):

```bash
node -e "fetch('http://127.0.0.1:8000/api/headless/provider/status').then(r=>r.json()).then(j=>console.log(JSON.stringify(j,null,2))).catch(e=>{console.error(e.message);process.exit(1)})"
```

Expected when Tavern is running and `.env.local` is configured:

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

### Inspect MongoDB

**MongoDB Compass** connection string:

```text
mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
```

**Database:** `sillytavern_dev`

**Collections:** `chat_sessions`, `chat_messages`, `chat_write_requests`

**mongosh** (via Docker, all platforms):

```bash
docker exec sillytavern-mongo-test mongosh --quiet sillytavern_dev --eval "db.chat_messages.find({},{message_text:1,sequence:1,role:1,created_at:1}).sort({created_at:-1}).limit(5).toArray()"
```

### Diagnostics

Before Tavern is running:

```bash
npm run dev:check
```

Port 8000 and Headless API checks show **`[WARN]`** (exit code **0**).

After `npm run dev:local` is running:

```bash
npm run dev:check -- --require-server
```

Should show all checks **`[OK]`**, including provider `configured=true`.

Manual provider re-configuration (diagnostics):

```bash
npm run dev:configure-provider
npm run dev:write-openrouter-secret
```

### Platform differences

- **Commands** — identical everywhere (`npm run dev:*` → `scripts/dev/*.mjs`).
- **`.ps1` wrappers** — optional on Windows; not required.
- **Port troubleshooting** — see below.

**Windows — port 8000 busy:**

```powershell
Get-NetTCPConnection -LocalPort 8000 -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess
Get-Process -Id <PID>
Stop-Process -Id <PID> -Force
```

Fallback:

```cmd
netstat -ano | findstr :8000
tasklist /FI "PID eq <PID>"
taskkill /PID <PID> /F
```

**macOS / Linux — port 8000 busy:**

```bash
lsof -iTCP:8000 -sTCP:LISTEN -n -P
kill <PID>
```

Linux fallback:

```bash
ss -ltnp | grep ':8000'
kill <PID>
```

### Security

- **Never commit** `.env.local`
- **Never commit** `data/default-user/secrets.json`
- **Never commit** `data/default-user/settings.json`
- **Never commit** real OpenRouter keys (README, issues, PRs, logs, or `runs/**`)
- **`runs/**`** — local verification artifacts; gitignored; do not commit
- Do not expose local Tavern (**port 8000**) on untrusted networks
- **Headless API key authentication** is not implemented yet — for public/backend deployment, add Headless API key auth later
- External backends should call the **Headless API** (`/api/headless/...`), not write directly to MongoDB

### What is stored where

| Location | Purpose |
|----------|---------|
| `.env.example` | Committed template, no secrets |
| `.env.local` | Local developer config (real OpenRouter key + model), **never commit** |
| `data/default-user/secrets.json` | OpenRouter API key (`api_key_openrouter`), generated from `.env.local`, **never commit** |
| `data/default-user/settings.json` | Chat Completion source + OpenRouter model, patched by bootstrap, **never commit** |
| MongoDB (`sillytavern_dev`) | Chat sessions, messages, write-idempotency records |
| Server process env (`HEADLESS_PROVIDER_*`) | Headless API default LLM provider (set by `npm run dev:local`) |
| `scripts/dev/*` | Cross-platform bootstrap and diagnostics |

### Troubleshooting

| Problem | What to try |
|---------|-------------|
| Docker daemon not running | Start Docker Desktop / Engine, wait until `docker ps` works, re-run `npm run dev:local` |
| Port **8000** busy | Free the port (see Platform differences), re-run `npm run dev:local` |
| Port **27018** busy | Stop conflicting container/process; bootstrap expects host port 27018 |
| `.env.local` missing | `npm run dev:init`, then edit key + model |
| `OPENROUTER_API_KEY` placeholder | Set a real key in `.env.local` |
| `OPENROUTER_MODEL` missing/invalid | Set a valid model id (e.g. `google/gemma-4-26b-a4b-it`) |
| Provider `configured false` | Fix `.env.local`, `npm run dev:configure-provider`, restart `npm run dev:local` |
| OpenRouter **502** / upstream error | Bootstrap can still be OK; check key, model, billing at openrouter.ai |
| MongoDB Compass cannot connect | Use replica-set URL with `directConnection=true` exactly as shown |
| Log: `Instantiated the tokenizer for llama` | Normal tokenizer init unless followed by an error |
| Stream appears all at once | `HEADLESS_CONSOLE_DEBUG_STREAM=1 npm run dev:console`; do not use `--no-stream` |

## Resources

- GitHub: <https://github.com/SillyTavern/SillyTavern>
- Docs: <https://docs.sillytavern.app/>
- Discord: <https://discord.gg/sillytavern>
- Reddit: <https://reddit.com/r/SillyTavernAI>

## License

AGPL-3.0
