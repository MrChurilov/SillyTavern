# Headless API - console demo client

Local terminal demo for the headless RP API (`scripts/headless-demo-chat.mjs`).
Run it in a second console while the SillyTavern server is running.

The demo shows only normal chat messages (user and assistant turns).
It does not print system prompts, debug prompt output, raw metadata, or provider config.
Chats created and messages sent here are real and are saved to disk.

---

## Start the server

**Recommended** - use the helper script (sets `HEADLESS_PROVIDER_*` env and starts with CSRF disabled):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\start-headless-local.ps1
```

Defaults: `openai-compatible`, base URL `http://127.0.0.1:1234/v1`, model `local-model`, empty API key.

**Manual env setup** (fallback - set these in the same shell that runs npm, then start):

```bat
set HEADLESS_PROVIDER_TYPE=openai-compatible
set HEADLESS_PROVIDER_BASE_URL=http://127.0.0.1:1234/v1
set HEADLESS_PROVIDER_MODEL=local-model
set HEADLESS_PROVIDER_API_KEY=
npm run start:no-csrf
```

Leave the server terminal open. Default listen URL: `http://127.0.0.1:8000`.

---

## Run the demo client

In a second terminal, from the repository root:

```bash
node scripts/headless-demo-chat.mjs
```

With options:

```bash
node scripts/headless-demo-chat.mjs --max-tokens 256
node scripts/headless-demo-chat.mjs --max-tokens 256 --no-stream
node scripts/headless-demo-chat.mjs --max-tokens 256 --stream-debug
```

On startup the client prints:

```
Headless: ok
Provider: configured true
  model: local-model
  baseUrl: http://127.0.0.1:1234/v1
Generation: streaming
```

---

## CLI options

| Option | Default | Description |
|--------|---------|-------------|
| `--base-url <url>` | `http://127.0.0.1:8000` | Server root URL |
| `--max-tokens <n>` | `512` | `settings.max_tokens` passed to the provider |
| `--temperature <f>` | `0.9` | `settings.temperature` |
| `--top-p <f>` | `0.9` | `settings.top_p` |
| `--no-stream` | *(streaming on)* | Use non-streaming `POST /generate` instead of SSE |
| `--stream-debug` | *(off)* | After each streamed reply, print token event count and total char count |

---

## Session flow

1. **Character picker** - numbered list of characters; type a number or `q` to exit.
2. **Chat picker** - numbered list of existing chats, plus `0) Create new chat`.
   - Choosing `0` calls `POST /api/headless/characters/:characterId/chats` with title `Demo chat`.
3. **Chat view** - existing messages are displayed as plain conversation text.
4. **Chat loop** - type text or a command at the `You >` prompt.

---

## Commands inside the chat loop

| Command | Action |
|---------|--------|
| `/help` | Show command list and generation mode |
| `/exit` | Exit the process |
| `/reload` | Reload the current chat from the server and redisplay it |
| `/chats` | Go back to the chat picker for the current character |
| `/chars` | Go back to the character picker |

Any text that does not start with `/` is sent as a generation request.

---

## Generation behavior

### Streaming (default)

Normal text input calls `POST /api/headless/chats/:chatId/generate-stream` (SSE).

```
You > Hello
CharacterName is typing...
CharacterName:
...(tokens stream here as they arrive)...
```

With `--stream-debug` appended after the reply:

```
Stream events: 42
Stream chars: 310
```

This shows whether the provider is sending many small token events or batching them.

### Non-streaming (--no-stream)

Normal text input calls `POST /api/headless/chats/:chatId/generate`.

```
You > Hello
CharacterName is thinking...
CharacterName: (full reply printed after response arrives)
```

### Provider config

The demo client does not send provider config in its requests.
It relies on `HEADLESS_PROVIDER_*` env vars set on the server process.
Configure those before starting the server - see [Start the server](#start-the-server) above.

---

## Chat display format

Messages are rendered as:

```
--- Chat ---
You: (user message content)

CharacterName: (assistant message content)

--- End ---
```

System messages are skipped. Raw JSONL fields, metadata, and debug fields are never shown.

---

## Notes

- Chats are real JSONL files. They appear in the SillyTavern UI character chat list.
- The demo client does not delete chats.
- The client is local only. Write endpoints require `npm run start:no-csrf` or a CSRF token until `HEADLESS_API_KEY` auth is implemented (see [TODO.md](./TODO.md)).
- Provider config and API keys are never printed by the client.

---

## Related docs

- [HEADLESS.md](../../HEADLESS.md) - full API reference
- [docs/headless/LOCAL_TESTS.md](./LOCAL_TESTS.md) - PowerShell smoke test script
- [docs/headless/TODO.md](./TODO.md) - auth and follow-up work
