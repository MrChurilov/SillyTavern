# SillyTavern

LLM Frontend for Power Users

## Local dev quick start: MongoDB + OpenRouter

Windows/PowerShell guide for running SillyTavern with **MongoDB chat storage** and **OpenRouter**. For full details see [docs/local-dev-mongo-openrouter.md](docs/local-dev-mongo-openrouter.md).

### Requirements

- **Node.js** >= 20 and **npm** (`package.json` `engines.node`)
- **Docker Desktop** (local MongoDB replica set)
- **PowerShell** 5.1+
- **OpenRouter API key** from [openrouter.ai](https://openrouter.ai/)
- **MongoDB Compass** (optional, for inspecting chat data)

### 1. Clone and install

```powershell
git clone <repo-url>
cd SillyTavern
npm install
```

### 2. Create local env file

```powershell
Copy-Item .env.example .env.local
notepad .env.local
```

Then set your real key (replace the placeholder):

```dotenv
OPENROUTER_API_KEY=sk-or-v1-your-real-key-here
```

- **`.env.example`** is committed — template only, no real secrets.
- **`.env.local`** is local developer config — **never commit** it.
- Never paste real API keys into README, issues, logs, or git.

Other variables in `.env.example` (Mongo URL, database name) usually work as-is for local dev.

### 3. Write OpenRouter key into SillyTavern secrets

```powershell
.\scripts\dev\write-openrouter-secret.ps1
```

This step **does not require MongoDB** or Docker. It:

- reads `OPENROUTER_API_KEY` from `.env.local`;
- writes the key into `data/default-user/secrets.json` under **`api_key_openrouter`**;
- preserves other secrets already in that file;
- prints only a **masked** key (never the full value).

`data/default-user/secrets.json` is generated locally — **never commit** it.

If PowerShell blocks the script:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\dev\write-openrouter-secret.ps1
```

### 4. Start local Mongo + Tavern

```powershell
.\scripts\dev\start-local-mongo-openrouter.ps1
```

This script:

- starts or reuses Docker container **`sillytavern-mongo-test`** (`mongo:7`, port **27018**);
- initializes replica set **`rs0`** and waits for **PRIMARY**;
- uses MongoDB URL `mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true`;
- uses database **`sillytavern_dev`**;
- calls `write-openrouter-secret.ps1` again if needed;
- exports `SILLYTAVERN_CHATSTORAGE_DRIVER`, `MONGODB_URL`, `SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME`;
- runs **`npm start`**.

Leave this terminal open while Tavern is running. Press Ctrl+C to stop.

### 5. Open Tavern UI

```
http://127.0.0.1:8000
```

The bootstrap automates the OpenRouter **API key**, but you still need to pick the provider and model in the UI (first launch):

1. **Text Generation** → **API Type**: Chat Completion
2. **Source**: OpenRouter
3. **Model**: choose any OpenRouter model you want to use

Without a selected model, generation may not work even when the key is configured.

### 6. Run console client

With Tavern already running:

```powershell
node .\scripts\headless-demo-chat.mjs --base-url http://127.0.0.1:8000
```

Expected flow:

1. List or select a character
2. Create or open a chat
3. Send a message
4. Receive a generated reply (requires OpenRouter key **and** model selected in the UI)

### 7. Inspect MongoDB in Compass

**Connection string:**

```
mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
```

**Database:**

```
sillytavern_dev
```

**Collections:**

```
chat_sessions
chat_messages
chat_write_requests
```

Example filters:

Active sessions (not soft-deleted):

```json
{
  "deleted_at": null
}
```

Messages containing text:

```json
{
  "message_text": {
    "$regex": "text",
    "$options": "i"
  }
}
```

### 8. Diagnostics

```powershell
.\scripts\dev\check-local-stack.ps1
```

Checks:

- Docker available
- `sillytavern-mongo-test` container running and correctly configured
- replica set `rs0` is **PRIMARY**
- Mongo host ping and transaction support
- `.env.local` exists and `OPENROUTER_API_KEY` is set
- OpenRouter secret present in `secrets.json`
- port **8000** listening (when Tavern is up)
- `/api/headless/characters` responds (when Tavern is up)

### 9. What is stored where

| Location | Purpose |
|----------|---------|
| `.env.example` | Committed template, no secrets |
| `.env.local` | Local developer config (OpenRouter key), **never commit** |
| `data/default-user/secrets.json` | SillyTavern secrets, written from `.env.local`, **never commit** |
| MongoDB (`sillytavern_dev`) | Chat sessions, messages, write-idempotency records |
| `scripts/dev/*` | Local bootstrap and diagnostics |

### 10. Security notes

- Never commit **`.env.local`** or **`data/default-user/secrets.json`**
- Never paste real OpenRouter keys into README, issues, PRs, or logs
- Do not expose local Tavern (port **8000**) on untrusted networks
- **Headless API key authentication** is not implemented yet
- External backends should call the **Headless API** (`/api/headless/...`), not write directly to MongoDB

### 11. Troubleshooting

| Problem | What to try |
|---------|-------------|
| Docker daemon is not running | Start Docker Desktop, wait until ready, re-run bootstrap |
| Port **27018** is busy | Stop the conflicting process/container; do not change bootstrap ports without updating `.env.local` |
| Mongo replica set is not PRIMARY | Wait a few seconds; `docker logs sillytavern-mongo-test`; run `check-local-stack.ps1` |
| `.env.local` not found | `Copy-Item .env.example .env.local` and set `OPENROUTER_API_KEY` |
| `OPENROUTER_API_KEY` is placeholder or missing | Edit `.env.local` with a real key; run `write-openrouter-secret.ps1` |
| PowerShell execution policy blocks script | `powershell -ExecutionPolicy Bypass -File .\scripts\dev\<script>.ps1` |
| UI opens but model does not answer | Select OpenRouter source + model in Text Generation; verify key at openrouter.ai |
| Console client shows generation not configured | Ensure Tavern is running, secrets written, and OpenRouter + model set in UI |
| MongoDB Compass cannot connect | Use the replica-set URL with `directConnection=true` exactly as shown above |

## Resources

- GitHub: <https://github.com/SillyTavern/SillyTavern>
- Docs: <https://docs.sillytavern.app/>
- Discord: <https://discord.gg/sillytavern>
- Reddit: <https://reddit.com/r/SillyTavernAI>

## License

AGPL-3.0
