# Headless API (Phase 1)

Minimal REST endpoints for character and chat storage without LLM generation, prompt building, or streaming.

Related design docs:

- [HEADLESS_PLAN.md](HEADLESS_PLAN.md)
- [docs/headless/FLOW_TRACE.md](docs/headless/FLOW_TRACE.md)
- [docs/headless/STORAGE_TRACE.md](docs/headless/STORAGE_TRACE.md)
- [docs/headless/TODO.md](docs/headless/TODO.md)
- For a local documentation index, see [docs/headless/README.md](docs/headless/README.md).

## Authentication

Headless routes use the same session middleware as the rest of SillyTavern (`/api/*` after login).

- **Single-user mode** (`enableUserAccounts: false`): no login required; requests run as `default-user`.
- **Multi-user mode**: authenticate first (browser login or session cookie).
- **CSRF**: GET requests work without a token. POST requests require a CSRF token unless the server was started with `--disableCsrf` or `npm run start:no-csrf`.

Default server URL: `http://127.0.0.1:8000`

## Default provider env config

For local development, `POST .../generate-dry-run`, `POST .../generate`, and `POST .../generate-stream` can omit `provider` in the request body when these environment variables are set on the server process. `body.provider` always overrides env when present.

| Variable | Required | Description |
|----------|----------|-------------|
| `HEADLESS_PROVIDER_BASE_URL` | Yes (with model) | OpenAI-compatible API root, e.g. `http://127.0.0.1:1234/v1` or `https://openrouter.ai/api/v1` |
| `HEADLESS_PROVIDER_MODEL` | Yes (with base URL) | Model id passed to `chat/completions` |
| `HEADLESS_PROVIDER_TYPE` | No | Defaults to `openai-compatible` when base URL and model are set |
| `HEADLESS_PROVIDER_API_KEY` | No | Bearer token; may be empty for local LM Studio |

`HEADLESS_PROVIDER_API_KEY` is never logged or returned in API responses. Provider config is not stored in chat files.

**LM Studio example**

```bash
export HEADLESS_PROVIDER_TYPE=openai-compatible
export HEADLESS_PROVIDER_BASE_URL=http://127.0.0.1:1234/v1
export HEADLESS_PROVIDER_MODEL=local-model
export HEADLESS_PROVIDER_API_KEY=
npm run start:no-csrf
```

**OpenRouter example**

```bash
export HEADLESS_PROVIDER_TYPE=openai-compatible
export HEADLESS_PROVIDER_BASE_URL=https://openrouter.ai/api/v1
export HEADLESS_PROVIDER_MODEL=google/gemma-2-27b-it
export HEADLESS_PROVIDER_API_KEY=sk-or-...
npm run start:no-csrf
```

**Manual checks**

1. With env configured, `generate-dry-run` works with a body containing only `message` and/or `settings` (no `provider`).
2. With `body.provider` present, the request provider overrides env.
3. Response `provider` object never includes `apiKey`.
4. `GET /api/headless/provider/status` reports `configured: true` when env defaults are valid.

## Character IDs

- `characterId` is the avatar **PNG filename** (e.g. `Seraphina.png`).
- It may contain dots and should be URL-encoded in path segments when needed.
- Path traversal (`..`, `/`, `\`) is rejected.

## External chat IDs

**Phase 1.4:** URL-safe base64 (`base64url`) of JSON `{ "characterId": "<png>", "chatFile": "<name>.jsonl" }`.

Example payload before encoding:

```json
{ "characterId": "Seraphina.png", "chatFile": "Seraphina - 2026-05-20@19h59m05s790ms.jsonl" }
```

Helpers: `encodeChatId`, `decodeChatId` in `src/endpoints/headless/chats.js`.

Filesystem paths are never returned in API responses.

---

## Endpoints

### GET `/api/headless/health`

**Response**

```json
{
  "ok": true,
  "mode": "headless",
  "version": "1.18.0"
}
```

`version` is included when readable from `package.json`.

---

### GET `/api/headless/provider/status`

Read-only check of [default provider env config](#default-provider-env-config). Does **not** call the LLM or provider network APIs. Does **not** expose `HEADLESS_PROVIDER_API_KEY` (only `hasApiKey`).

**Response** `200` - configured

```json
{
  "ok": true,
  "configured": true,
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "local-model",
    "hasApiKey": false
  }
}
```

**Response** `200` - not configured

```json
{
  "ok": true,
  "configured": false,
  "provider": null,
  "missing": [
    "HEADLESS_PROVIDER_BASE_URL",
    "HEADLESS_PROVIDER_MODEL"
  ]
}
```

`missing` lists required env vars that are unset or empty. If vars are set but invalid (bad URL, unsupported `type`), `configured` is `false` and `missing` may be empty.

**curl**

```bash
curl -s http://127.0.0.1:8000/api/headless/provider/status | jq
```

---

### GET `/api/headless/characters`

List normalized characters for the current user. **Read-only**; uses the same PNG processing as `POST /api/characters/all`.

**Response**

```json
{
  "ok": true,
  "characters": [
    {
      "id": "Seraphina.png",
      "name": "Seraphina",
      "avatar": "Seraphina.png",
      "description": "...",
      "personality": "...",
      "scenario": "...",
      "first_mes": "...",
      "mes_example": "...",
      "tags": ["tag1"]
    }
  ]
}
```

Missing text fields are `""`. Missing `tags` are `[]`. `id` and `avatar` are the PNG filename (stable SillyTavern avatar id). No filesystem paths or raw card blobs are returned.

**curl**

```bash
curl -s http://127.0.0.1:8000/api/headless/characters | jq
```

---

### GET `/api/headless/characters/:characterId`

Return one normalized character by PNG filename (`characterId`). URL-encode the path segment when the filename contains spaces or special characters.

**Response**

```json
{
  "ok": true,
  "character": {
    "id": "Seraphina.png",
    "name": "Seraphina",
    "avatar": "Seraphina.png",
    "description": "...",
    "personality": "...",
    "scenario": "...",
    "first_mes": "...",
    "mes_example": "...",
    "tags": []
  }
}
```

**404** (missing PNG or unreadable card):

```json
{
  "ok": false,
  "error": "Character not found"
}
```

**400** (invalid id - not a `.png` filename, path traversal, or slashes):

```json
{
  "ok": false,
  "error": "Invalid character id"
}
```

**curl**

```bash
# Simple filename
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png' | jq

# URL-encoded filename (e.g. "My Character.png")
curl -s 'http://127.0.0.1:8000/api/headless/characters/My%20Character.png' | jq
```

---

### GET `/api/headless/characters/:characterId/chats`

List existing JSONL chats for a character. **Read-only.** Chat folder is `{handle}/chats/{pngBasename}/` (PNG filename without `.png`).

**Response**

```json
{
  "ok": true,
  "characterId": "Seraphina.png",
  "chats": [
    {
      "id": "eyJjaGFyYWN0ZXJJZCI6...",
      "fileName": "Seraphina - 2026-05-20@19h59m05s790ms.jsonl",
      "title": "Seraphina - 2026-05-20@19h59m05s790ms",
      "messageCount": 12,
      "lastModified": "2026-05-20T19:59:05.790Z"
    }
  ]
}
```

`id` is `encodeChatId({ characterId, chatFile })`. `messageCount` excludes the JSONL header line (line 0). Chats are sorted by `lastModified` descending.

**Empty chat folder** (character exists, no chats yet):

```json
{
  "ok": true,
  "characterId": "Seraphina.png",
  "chats": []
}
```

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**400** - invalid `characterId`: `{ "ok": false, "error": "Invalid character id" }`

**curl**

```bash
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq
```

---

### POST `/api/headless/characters/:characterId/chats`

Create a new JSONL chat compatible with the SillyTavern UI. Returns the normalized chat (same shape as `GET /chats/:chatId`).

**Body**

```json
{
  "title": "Headless test"
}
```

If `title` is omitted or empty, the basename prefix is the character `name`, or the PNG basename without `.png`.

Chat file basename: `{title} - {humanizedDateTime()}.jsonl` (e.g. `Headless test - 2026-05-25@15h00m00s000ms.jsonl`).

The server:

1. Creates `{DATA_ROOT}/{handle}/chats/{characterBasename}/` if missing
2. Writes a JSONL file (line 0 = header with `chat_metadata.integrity`, optional `first_mes` as first assistant message)
3. Does **not** update the character card `chat` field or PNG (see limitations)

**Response** `201`

```json
{
  "ok": true,
  "chat": {
    "id": "eyJjaGFyYWN0ZXJJZCI6...",
    "characterId": "Seraphina.png",
    "fileName": "Headless test - 2026-05-25@15h00m00s000ms.jsonl",
    "title": "Headless test - 2026-05-25@15h00m00s000ms",
    "metadata": {
      "chat_metadata": { "integrity": "...", "tainted": true },
      "user_name": "unused",
      "character_name": "unused"
    },
    "messages": [
      {
        "role": "assistant",
        "name": "Seraphina",
        "content": "...",
        "sendDate": "2026-05-25T15:00:00.000Z",
        "raw": { }
      }
    ]
  }
}
```

**400** - invalid `characterId`: `{ "ok": false, "error": "Invalid character id" }`

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**curl** (with CSRF disabled, e.g. `npm run start:no-csrf`):

```bash
curl -s -X POST 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' \
  -H 'Content-Type: application/json' \
  -d '{"title":"Headless test"}' | jq
```

---

### GET `/api/headless/chats/:chatId`

Load one JSONL chat by external `chatId` from `GET /characters/:characterId/chats`. **Read-only.**

**Response**

```json
{
  "ok": true,
  "chat": {
    "id": "eyJjaGFyYWN0ZXJJZCI6...",
    "characterId": "Seraphina.png",
    "fileName": "Seraphina - 2026-05-20@19h59m05s790ms.jsonl",
    "title": "Seraphina - 2026-05-20@19h59m05s790ms",
    "metadata": { "chat_metadata": {}, "user_name": "User", "character_name": "Seraphina" },
    "messages": [
      {
        "role": "assistant",
        "name": "Seraphina",
        "content": "...",
        "sendDate": 1716556200000,
        "raw": { }
      }
    ]
  }
}
```

Line 0 of the JSONL file is `metadata`; following lines are messages. Malformed message lines are skipped. Each message includes `raw` for swipes/extra fields in later phases.

**400** - invalid `chatId`: `{ "ok": false, "error": "Invalid chat id" }`

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**404** - chat file missing: `{ "ok": false, "error": "Chat not found" }`

**curl**

```bash
# Take id from chat list, then load
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}" | jq
```

---

### POST `/api/headless/chats/:chatId/messages`

Append a user message to an existing JSONL chat. **No LLM call**, prompt building, or assistant reply in this phase.

**Body**

```json
{
  "message": "Yes, I can follow orders."
}
```

`message` must be a non-empty string (whitespace-only is rejected). The stored text is the request body value as sent (not trimmed).

User `name` on the message line: chat header `user_name` when set and not `unused`, else `req.user.profile.name`, else `"User"`.

**Response** `200`

```json
{
  "ok": true,
  "message": {
    "role": "user",
    "name": "Jojo",
    "content": "Yes, I can follow orders.",
    "sendDate": "2026-05-25T15:30:00.000Z"
  },
  "chat": {
    "id": "eyJjaGFyYWN0ZXJJZCI6...",
    "characterId": "Seraphina.png",
    "fileName": "Seraphina - 2026-05-20@19h59m05s790ms.jsonl",
    "title": "Seraphina - 2026-05-20@19h59m05s790ms",
    "metadata": { "chat_metadata": {}, "user_name": "Jojo", "character_name": "Seraphina" },
    "messages": []
  }
}
```

`chat` is the full normalized chat after append (same shape as `GET /chats/:chatId`).

**400** - invalid `chatId`: `{ "ok": false, "error": "Invalid chat id" }`

**400** - missing/empty `message`: `{ "ok": false, "error": "Message is required" }`

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**404** - chat file missing: `{ "ok": false, "error": "Chat not found" }`

**500** - save failure: `{ "ok": false, "error": "Failed to append message" }`

**curl** (with CSRF disabled, e.g. `npm run start:no-csrf`):

```bash
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/messages" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Yes, I can follow orders."}' | jq
```

Until headless API key auth is implemented, POST requests need a CSRF token or `npm run start:no-csrf` for curl (see [Authentication](#authentication)).

---

### POST `/api/headless/chats/:chatId/debug-prompt`

Build a **read-only** simple RP prompt (`simple-headless-v1`) from the saved chat and character card. **Does not** call an LLM, save messages, or match the full SillyTavern UI PromptManager.

**Body** (optional)

```json
{
  "message": "Yes, I can follow orders."
}
```

If `message` is a non-empty string, it is appended as the latest user turn in the returned prompt only (not written to disk). If omitted, the prompt uses saved chat history only.

**Response** `200`

```json
{
  "ok": true,
  "prompt": {
    "mode": "simple-headless-v1",
    "messages": [
      {
        "role": "system",
        "content": "Write Seraphina's next reply in a fictional chat between Seraphina and User."
      },
      {
        "role": "system",
        "content": "Character: Seraphina\n\nDescription:\n..."
      },
      {
        "role": "assistant",
        "content": "first message..."
      },
      {
        "role": "user",
        "content": "Yes, I can follow orders."
      }
    ]
  },
  "debug": {
    "characterId": "Seraphina.png",
    "chatId": "eyJjaGFyYWN0ZXJJZCI6...",
    "messageCount": 2,
    "hasUnsavedLatestMessage": false,
    "limitations": [
      "simple server-side prompt builder",
      "does not match full SillyTavern UI PromptManager yet",
      "world info not applied",
      "memory not applied",
      "regex/macros not applied"
    ]
  }
}
```

**400** - invalid `chatId`: `{ "ok": false, "error": "Invalid chat id" }`

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**404** - chat file missing: `{ "ok": false, "error": "Chat not found" }`

**500** - build failure: `{ "ok": false, "error": "Failed to build prompt" }`

**curl** (with CSRF disabled, e.g. `npm run start:no-csrf`):

```bash
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/debug-prompt" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Yes, I can follow orders."}' | jq
```

Until headless API key auth is implemented, POST requests need a CSRF token or `npm run start:no-csrf` for curl (see [Authentication](#authentication)).

---

### POST `/api/headless/chats/:chatId/generate-dry-run`

Generate one assistant reply via an **OpenAI-compatible** `POST /v1/chat/completions` endpoint. Supports **OpenRouter**, **LM Studio**, and other local or hosted `/v1` servers. **Does not** save user or assistant messages to disk.

Provider config may be sent per request or supplied via [default provider env config](#default-provider-env-config) when `provider` is omitted. Config is not stored server-side or in chat files. `apiKey` is never returned in responses.

**Body**

```json
{
  "message": "What is my next order?",
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "https://openrouter.ai/api/v1",
    "apiKey": "sk-or-...",
    "model": "google/gemma-2-27b-it"
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  }
}
```

**LM Studio** (local, empty `apiKey` is allowed):

```json
{
  "message": "What is my next order?",
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "apiKey": "",
    "model": "local-model"
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  }
}
```

- `provider` - optional when env defaults are configured; otherwise required.
- `provider.type` must be `"openai-compatible"`.
- `provider.baseUrl` - API root including `/v1` if required (trailing slash trimmed). Request URL: `{baseUrl}/chat/completions`.
- `provider.model` - model id for the provider.
- `provider.apiKey` - optional for local servers; sent as `Authorization: Bearer` only when non-empty.
- `message` - optional unsaved latest user turn (same as debug-prompt).
- `settings.stream` is ignored; always `false` in this phase.

Defaults when settings are omitted: `temperature` 0.9, `top_p` 0.9, `max_tokens` 512.

**Response** `200`

```json
{
  "ok": true,
  "reply": {
    "role": "assistant",
    "content": "..."
  },
  "prompt": {
    "mode": "simple-headless-v1",
    "messageCount": 5
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  },
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "local-model"
  },
  "debug": {
    "dryRun": true,
    "saved": false,
    "stream": false,
    "limitations": [
      "simple server-side prompt builder",
      "does not match full SillyTavern UI PromptManager yet",
      "world info not applied",
      "memory not applied",
      "regex/macros not applied"
    ]
  }
}
```

**400** - invalid `chatId`: `{ "ok": false, "error": "Invalid chat id" }`

**400** - invalid provider: `{ "ok": false, "error": "Invalid provider config" }`

**404** - character PNG missing: `{ "ok": false, "error": "Character not found" }`

**404** - chat file missing: `{ "ok": false, "error": "Chat not found" }`

**502** - provider HTTP/parse failure: `{ "ok": false, "error": "LLM provider request failed" }`

**500** - other failure: `{ "ok": false, "error": "Generation failed" }`

**curl** (with CSRF disabled and env defaults configured; LM Studio on port 1234):

```bash
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-dry-run" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}' | jq
```

With explicit `provider` in body (overrides env):

```bash
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-dry-run" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","provider":{"type":"openai-compatible","baseUrl":"http://127.0.0.1:1234/v1","apiKey":"","model":"local-model"}}' | jq
```

Until headless API key auth is implemented, POST requests need a CSRF token or `npm run start:no-csrf` for curl (see [Authentication](#authentication)).

---

### POST `/api/headless/chats/:chatId/generate-stream`

Persistent **streaming** generation over **Server-Sent Events (SSE)**. Same optional user-message save, prompt build, and OpenAI-compatible provider model as [generate](#post-apiheadlesschatschatidgenerate). `provider` may be omitted when [env defaults](#default-provider-env-config) are set.

**Flow**

1. Optionally save a user message (same rules as `generate`: include `message` only when you want it persisted).
2. Build prompt from the updated chat.
3. Call `{baseUrl}/chat/completions` with `stream: true`.
4. Stream token deltas to the client as SSE `token` events.
5. After the provider stream completes, append the full assistant reply to the JSONL chat.
6. Send a final SSE `done` event with `assistantMessage` and `chat`.

The assistant line is saved **only after** the provider stream finishes successfully. If the client disconnects or the stream is interrupted, no partial assistant reply is written (see [docs/headless/TODO.md](docs/headless/TODO.md) for future cancel/partial-save work).

If a user message is saved but the provider fails, the user line **remains saved**.

**Body** — same shape as [generate](#post-apiheadlesschatschatidgenerate) (`message`, `provider`, `settings`).

**Response** — `Content-Type: text/event-stream`

| Event | Data |
|-------|------|
| `meta` | `{"ok":true,"stream":true,"saved":false}` |
| `token` | `{"content":"..."}` per delta |
| `done` | `{"ok":true,"saved":true,"assistantMessage":{...},"chat":{...}}` |
| `error` | `{"ok":false,"error":"..."}` |

**Before SSE headers** — JSON errors (same as `generate`): `400` invalid chat/provider/message, `404` not found, `500` other failure.

**After SSE started** — provider or server failure sends `event: error` then ends the stream (no assistant save on provider/stream failure).

**curl** (with CSRF disabled, env defaults, and `-N` to disable buffering):

```bash
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -N -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-stream" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}'
```

With explicit `provider`:

```bash
curl -N -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-stream" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Hello","provider":{"type":"openai-compatible","baseUrl":"http://127.0.0.1:1234/v1","apiKey":"","model":"local-model"}}'
```

Until headless API key auth is implemented, POST requests need a CSRF token or `npm run start:no-csrf` for curl (see [Authentication](#authentication)).

---

### POST `/api/headless/chats/:chatId/generate`

Persistent generation: optionally save a user message, call an OpenAI-compatible provider, **save the assistant reply** to the JSONL chat, and return the updated chat. Same provider model as [generate-dry-run](#post-apiheadlesschatschatidgenerate-dry-run) (OpenRouter, LM Studio, other `/v1` endpoints). `provider` may be omitted when [env defaults](#default-provider-env-config) are set.

**Body**

```json
{
  "message": "What is my next order?",
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "apiKey": "",
    "model": "local-model"
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  }
}
```

**OpenRouter** example:

```json
{
  "message": "What is my next order?",
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "https://openrouter.ai/api/v1",
    "apiKey": "sk-or-...",
    "model": "google/gemma-2-27b-it"
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  }
}
```

**Flow**

1. If `message` is present in the body (non-empty string), append it as a saved user line, then build the prompt from the reloaded chat.
2. If `message` is omitted, build the prompt from the current saved chat only.
3. Call `{baseUrl}/chat/completions` with `stream: false`.
4. Append the assistant reply to the same JSONL file.

If the user message is saved but the LLM call fails (502), the user line **remains saved**. If generation succeeds but assistant save fails, the response is 500.

Omit `message` from the body to generate from existing history only. If `message` is present but whitespace-only, returns 400.

**Response** `200`

```json
{
  "ok": true,
  "userMessage": {
    "role": "user",
    "name": "User",
    "content": "What is my next order?",
    "sendDate": "2026-05-25T16:00:00.000Z"
  },
  "assistantMessage": {
    "role": "assistant",
    "name": "Seraphina",
    "content": "...",
    "sendDate": "2026-05-25T16:00:05.000Z"
  },
  "chat": {
    "id": "eyJjaGFyYWN0ZXJJZCI6...",
    "characterId": "Seraphina.png",
    "fileName": "...",
    "title": "...",
    "metadata": {},
    "messages": []
  },
  "provider": {
    "type": "openai-compatible",
    "baseUrl": "http://127.0.0.1:1234/v1",
    "model": "local-model"
  },
  "settings": {
    "temperature": 0.9,
    "top_p": 0.9,
    "max_tokens": 512
  },
  "debug": {
    "saved": true,
    "stream": false,
    "promptMode": "simple-headless-v1",
    "limitations": []
  }
}
```

`userMessage` is `null` when no `message` was sent in the request.

**400** - invalid `chatId`: `{ "ok": false, "error": "Invalid chat id" }`

**400** - invalid provider: `{ "ok": false, "error": "Invalid provider config" }`

**400** - `message` key present but empty/whitespace: `{ "ok": false, "error": "Message is required" }`

**404** - character or chat missing: `{ "ok": false, "error": "Character not found" }` / `{ "ok": false, "error": "Chat not found" }`

**502** - provider failure: `{ "ok": false, "error": "LLM provider request failed" }`

**500** - save or other failure: `{ "ok": false, "error": "Generation failed" }`

**curl** (with CSRF disabled and env defaults configured):

```bash
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}' | jq
```

Until headless API key auth is implemented, POST requests need a CSRF token or `npm run start:no-csrf` for curl (see [Authentication](#authentication)).

---

## curl examples

Replace host/port and character names for your install.

```bash
# Health
curl -s http://127.0.0.1:8000/api/headless/health | jq

# Default provider env status (no LLM call)
curl -s http://127.0.0.1:8000/api/headless/provider/status | jq

# List characters
curl -s http://127.0.0.1:8000/api/headless/characters | jq

# Get one character (URL-encode if needed)
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png' | jq

# List chats for a character
curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq

# Create chat (CSRF disabled example)
curl -s -X POST 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' \
  -H 'Content-Type: application/json' \
  -d '{"title":"Headless test chat"}' | jq

# Load chat (id from chat list)
CHAT_ID=$(curl -s 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' | jq -r '.chats[0].id')
curl -s "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}" | jq

# Append user message (CSRF disabled example)
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/messages" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Yes, I can follow orders."}' | jq

# Debug prompt (optional unsaved latest user message)
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/debug-prompt" \
  -H 'Content-Type: application/json' \
  -d '{"message":"Yes, I can follow orders."}' | jq

# Dry-run generation (requires HEADLESS_PROVIDER_* env or provider in body)
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate-dry-run" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}' | jq

# Persistent generation (env defaults or provider in body)
curl -s -X POST "http://127.0.0.1:8000/api/headless/chats/${CHAT_ID}/generate" \
  -H 'Content-Type: application/json' \
  -d '{"message":"What is my next order?","settings":{"temperature":0.9,"top_p":0.9,"max_tokens":512}}' | jq
```

With CSRF enabled, obtain a token from the browser session:

```bash
TOKEN=$(curl -s -c cookies.txt http://127.0.0.1:8000/csrf-token | jq -r .token)
curl -s -X POST 'http://127.0.0.1:8000/api/headless/characters/Seraphina.png/chats' \
  -b cookies.txt \
  -H "X-CSRF-Token: $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Headless test chat"}' | jq
```

---

## Running the server

```bash
npm run start
```

For local automation without CSRF:

```bash
npm run start:no-csrf
```

---

## Current limitations

| Area | Status |
|------|--------|
| Character list (`GET /characters`) | Implemented (read-only) |
| Single character (`GET /characters/:id`) | Implemented (read-only) |
| Character chat list (`GET /characters/:id/chats`) | Implemented (read-only) |
| Chat load (`GET /chats/:chatId`) | Implemented (read-only) |
| Chat create (`POST /characters/:id/chats`) | Implemented |
| Append/save user messages (`POST /chats/:chatId/messages`) | Implemented (user only; no LLM) |
| Debug prompt (`POST /chats/:chatId/debug-prompt`) | Implemented (`simple-headless-v1`; read-only) |
| Dry-run generation (`POST /chats/:chatId/generate-dry-run`) | Implemented (OpenAI-compatible; no save) |
| Persistent generation (`POST /chats/:chatId/generate`) | Implemented (saves assistant; optional user message) |
| Provider env status (`GET /provider/status`) | Implemented (read-only; no network) |
| Character card active `chat` field | Not updated on create |
| Prompt building | Simple headless only; full UI PromptManager parity not implemented |
| Streaming (`POST /chats/:chatId/generate-stream`) | Implemented (SSE; saves assistant on complete) |
| `first_mes` regex / macros | Raw card text only (UI applies regex via `getRegexedString`) |
| World info / extensions | Not applied |
| Group chats | Not supported |
| API key auth | Not implemented (session/default user only) |
| Per-chat write lock | Implemented (in-memory per chat/character) |

Headless write endpoints use in-memory per-chat locks. This protects one Node process only; multi-process deployments need external locking.

---

## Tests

Unit tests for chat/character id helpers:

```bash
cd tests && npm run test:unit -- headless-ids.test.js
```

**Console demo client** (interactive terminal chat, Node.js, no dependencies): see [docs/headless/DEMO_CLIENT.md](docs/headless/DEMO_CLIENT.md). Requires the server running with `HEADLESS_PROVIDER_*` env set. Supports streaming by default.

**Local end-to-end smoke test** (PowerShell, no `jq`): see [docs/headless/LOCAL_TESTS.md](docs/headless/LOCAL_TESTS.md). Requires `npm run start:no-csrf`, `HEADLESS_PROVIDER_*` on the server, and a running LLM for generation steps.

---

## Manual verification checklist

1. `GET /api/headless/health` returns `{ ok: true, mode: "headless" }`.
2. `GET /api/headless/provider/status` returns `configured: true` when env is set; never includes `apiKey`.
3. `GET /api/headless/characters` lists PNG characters under your data directory.
4. `GET /api/headless/characters/:id` returns 404 for unknown PNGs.
5. `POST .../chats` creates a `.jsonl` file under `data/default-user/chats/{basename}/`.
6. Open SillyTavern UI - the new chat appears in the character's chat list.
7. `GET /api/headless/chats/:chatId` returns header metadata and normalized messages.
8. `POST /api/headless/chats/:chatId/messages` appends a user line; reload the chat in the UI to confirm.
9. `POST /api/headless/chats/:chatId/debug-prompt` returns prompt messages; with `message` in body, `hasUnsavedLatestMessage` is true and the chat file is unchanged.
10. `POST /api/headless/chats/:chatId/generate-dry-run` returns `reply.content`; chat file unchanged; test with env defaults (no `provider` in body) and with explicit `body.provider` override.
11. `POST /api/headless/chats/:chatId/generate` saves assistant reply; reload chat in UI; user line persists if provider fails after user append.
12. `POST /api/headless/chats/:chatId/generate-stream` streams `token` events then `done`; chat file unchanged until stream completes; disconnect mid-stream leaves no partial assistant line.
13. Generation responses never include `apiKey` in the `provider` object.
