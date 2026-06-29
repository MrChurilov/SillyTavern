# Headless API - local tests

Local-only smoke testing until `HEADLESS_API_KEY` and CSRF exemptions are implemented (see [TODO.md](./TODO.md)).

The smoke script calls a **running** SillyTavern server. It creates a real chat under your data directory and may invoke your configured LLM provider. It does **not** delete created chats.

## Prerequisites

1. **LLM provider** reachable from the server (e.g. LM Studio on port 1234).
2. **Start the server** with headless provider env (recommended):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-headless-local.ps1
```

Defaults: `openai-compatible`, base URL `http://127.0.0.1:1234/v1`, model `local-model`, empty API key, `npm run start:no-csrf`.

Leave this terminal open. Default listen URL: `http://127.0.0.1:8000` (adjust if your config differs).

### OpenRouter example

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-headless-local.ps1 `
  -ProviderBaseUrl "https://openrouter.ai/api/v1" `
  -ProviderModel "google/gemma-2-27b-it" `
  -ProviderApiKey "sk-or-..."
```

The start script never prints the API key value.

### Manual env setup (fallback)

If you prefer not to use the helper script, set env in the **same shell** that runs npm, then start without CSRF:

```bat
set HEADLESS_PROVIDER_TYPE=openai-compatible
set HEADLESS_PROVIDER_BASE_URL=http://127.0.0.1:1234/v1
set HEADLESS_PROVIDER_MODEL=local-model
set HEADLESS_PROVIDER_API_KEY=
npm run start:no-csrf
```

## Smoke test script

From the repository root (second terminal, while the server is running):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\headless-smoke-test.ps1
```

### Parameters

| Parameter | Default | Description |
|-----------|---------|-------------|
| `-BaseUrl` | `http://127.0.0.1:8000` | Server root URL |
| `-CharacterId` | *(first character)* | PNG filename, e.g. `Seraphina.png` |
| `-ChatTitle` | `Smoke test` | Title for the new chat |
| `-Message` | `Smoke test message.` | User message appended in step 6 |
| `-MaxTokens` | `64` | `settings.max_tokens` for generation steps |
| `-SkipLlm` | off | Skip dry-run, persistent, and streaming generation |
| `-SkipPersistent` | off | Skip `POST .../generate` |
| `-SkipStream` | off | Skip `POST .../generate-stream` |

### Examples

Pick a specific character:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\headless-smoke-test.ps1 -CharacterId "Seraphina.png"
```

Skip all LLM calls (storage + debug-prompt only):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\headless-smoke-test.ps1 -SkipLlm
```

Skip only persistent and streaming generation (dry-run still runs):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\headless-smoke-test.ps1 -SkipPersistent -SkipStream
```

Custom base URL:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\headless-smoke-test.ps1 -BaseUrl "http://127.0.0.1:3000"
```

## What the script checks

1. `GET /api/headless/health` - `ok: true`
2. `GET /api/headless/provider/status` - `configured: true` (fails with a clear message if env is missing on the **server** process)
3. `GET /api/headless/characters` - selects first character if `-CharacterId` omitted
4. `GET /api/headless/characters/:id`
5. `POST .../chats` - creates chat, prints `chat.id`
6. `POST .../messages` - appends user message
7. `POST .../debug-prompt` - `hasUnsavedLatestMessage: true`
8. `POST .../generate-dry-run` - unless `-SkipLlm`; reply preview (chat unchanged)
9. `POST .../generate` - unless `-SkipPersistent` or `-SkipLlm`; `debug.saved: true`
10. `POST .../generate-stream` - unless `-SkipStream` or `-SkipLlm`; uses `curl.exe -N`; expects `event: meta`, `event: token`, `event: done`
11. `GET /api/headless/chats/:chatId` - final message count

Output uses concise **PASS/FAIL** lines. API keys are never printed.

## Troubleshooting

| Symptom | Likely cause |
|---------|----------------|
| `HEADLESS_PROVIDER_* env is not configured` | Server not started via `start-headless-local.ps1` or manual env in the server shell |
| POST fails with CSRF / 403 | Server not started with `start:no-csrf` (helper script default) |
| `generate-dry-run` / `generate` 502 | LM Studio (or provider) not running or wrong base URL / model |
| `generate-stream` curl failed | `curl.exe` not on PATH (Windows 10+ usually includes it) |
| No characters | No `.png` files in your user `characters` folder |

## Related docs

- [HEADLESS.md](../../HEADLESS.md) - full API reference
- [TODO.md](./TODO.md) - auth and follow-up work
