# Local dev: MongoDB + OpenRouter

Get SillyTavern running with **MongoDB chat persistence** and an **OpenRouter API key** in about 5–10 minutes on Windows (PowerShell).

## Requirements

- **Node.js** >= 20 (`package.json` `engines.node`)
- **npm**
- **Docker Desktop** (for local MongoDB replica set)
- **MongoDB Compass** (optional, for inspecting data)
- **OpenRouter API key** from [openrouter.ai](https://openrouter.ai/)

## Quick start

```powershell
git clone <your-repo-url>
cd SillyTavern
npm install
Copy-Item .env.example .env.local
notepad .env.local
.\scripts\dev\write-openrouter-secret.ps1
.\scripts\dev\start-local-mongo-openrouter.ps1
```

The bootstrap script will:

1. Start or reuse Docker container `sillytavern-mongo-test` (MongoDB 7, replica set `rs0`, port `27018`)
2. Write your OpenRouter key into `data/default-user/secrets.json` (also runnable separately via `write-openrouter-secret.ps1` — no Mongo required)
3. Set chat-storage env vars and run `npm start`

Open the UI at [http://127.0.0.1:8000](http://127.0.0.1:8000).

## What to put into `.env.local`

Copy from `.env.example` and replace the placeholder key:

```dotenv
SILLYTAVERN_CHATSTORAGE_DRIVER=mongo
MONGODB_URL=mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true
SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME=sillytavern_dev
OPENROUTER_API_KEY=sk-or-v1-your-real-key-here
SILLYTAVERN_BASE_URL=http://127.0.0.1:8000
```

Never commit `.env.local`.

## How to open UI

```
http://127.0.0.1:8000
```

After first launch, select **Text Generation → API: OpenRouter** and pick a model in the UI. The bootstrap script only stores the API key; model/profile selection is still done in SillyTavern settings.

## How to run console client

With Tavern already running:

```powershell
node .\scripts\headless-demo-chat.mjs --base-url http://127.0.0.1:8000
```

## How to inspect MongoDB Compass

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

**Example filters:**

Active sessions:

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

## What is stored where

| Location | Contents |
|----------|----------|
| MongoDB (`sillytavern_dev`) | Chat sessions, messages, write-idempotency records |
| `data/default-user/secrets.json` | OpenRouter API key (`api_key_openrouter`) |
| `.env.local` | Local startup configuration (never commit) |

## Diagnostics

```powershell
.\scripts\dev\check-local-stack.ps1
```

Checks Docker, Mongo replica set, transactions, `.env.local`, secrets file, port 8000, and headless API when Tavern is up.

## Troubleshooting

| Symptom | What to try |
|---------|-------------|
| Docker daemon not running | Start Docker Desktop, wait until ready, re-run bootstrap |
| Replica set not PRIMARY | `docker logs sillytavern-mongo-test`; wait a few seconds and run `check-local-stack.ps1` |
| Port 27018 busy | Stop the conflicting process or change host port manually (not supported by bootstrap) |
| OpenRouter key missing | Copy `.env.example` → `.env.local`, set `OPENROUTER_API_KEY`, run `write-openrouter-secret.ps1` |
| PowerShell execution policy blocks script | `powershell -ExecutionPolicy Bypass -File .\scripts\dev\<script>.ps1` |
| Model not selected in UI | Open Text Generation settings, choose OpenRouter API and a model |
| Console client shows `configured=false` | Ensure Tavern is running and OpenRouter key is in `secrets.json` |
| MongoDB Compass cannot connect | Use replica-set URL with `directConnection=true` as shown above |
| Tavern starts but no model response | Verify key at openrouter.ai; pick a model in UI; check server logs |

## Security

- Never commit `.env.local`
- Never commit `data/default-user/secrets.json` (entire `data/` is gitignored)
- Do not expose port 8000 publicly on untrusted networks
- Headless API authentication (`HEADLESS_API_KEY`) is **not** implemented yet
- OpenRouter key stays server-side in `secrets.json`; bootstrap scripts only print masked values

## Backend integration note

If you integrate an external backend with this Tavern instance:

- The backend should call the **Headless API** (`/api/headless/...`), not write directly to MongoDB
- MongoDB is **persistence**; SillyTavern is the **business/API layer** for chats and generation
- Current owner handle is **`default-user`**; multi-user owner mapping is a later task
- See also `docs/headless/` and `docs/chat-storage-mongo.md`

## Related docs

- [MongoDB chat storage](chat-storage-mongo.md)
- [Headless API](../public/openapi/headless-api.yaml) (OpenAPI)
