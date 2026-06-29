# Headless RP API - Analysis & Implementation Plan

This document analyzes the SillyTavern codebase to support a **headless RP API mode**: server-side endpoints for external clients while keeping the existing UI intact. No code changes are proposed here-only architecture and a minimal rollout plan.

For detailed traces, see [docs/headless/FLOW_TRACE.md](docs/headless/FLOW_TRACE.md) (generation path) and [docs/headless/STORAGE_TRACE.md](docs/headless/STORAGE_TRACE.md) (character/chat persistence).

---

## 1. Server entrypoints

| File | Role |
|------|------|
| [`server.js`](server.js) | Node entry: parses CLI via `CommandLineParser`, sets `globalThis.DATA_ROOT` and `globalThis.COMMAND_LINE_ARGS`, `chdir`s to server directory, dynamically imports `server-main.js`. |
| [`src/server-main.js`](src/server-main.js) | Builds the Express `app`: helmet, compression, body parsers, CORS, optional basic auth / IP whitelist, cookie session, CSRF, static UI + webpack dev middleware, `requireLoginMiddleware`, mounts routers, runs `preSetupTasks` -> `ServerStartup.start()` -> `postSetupTasks`. |
| [`src/server-startup.js`](src/server-startup.js) | `redirectDeprecatedEndpoints()`, `setupPrivateEndpoints()` (all `/api/*` routers), `ServerStartup` HTTP/HTTPS listen logic. |
| [`src/electron/index.js`](src/electron/index.js) | Electron wrapper that starts the same server (secondary entry for desktop builds). |

**Startup sequence (relevant to headless):**

1. `initUserStorage(DATA_ROOT)` - user dirs under data root  
2. `setupPrivateEndpoints(app)` - register API routers (where headless router will plug in)  
3. `preSetupTasks()` - migrations, `settingsInit()`, `statsInit()`, optional `loadPlugins(app, plugins/)`, webpack compile  
4. `ServerStartup.start()` - bind ports  

**Auth boundary:** Everything after `app.use(requireLoginMiddleware)` in `server-main.js` requires `request.user` (session cookie or default user when accounts are disabled). Headless clients must authenticate the same way unless a new mechanism is added.

---

## 2. Existing routes related to chat generation

Generation is **not** a single monolithic route. The browser builds the prompt, then calls a **backend proxy** that talks to the LLM provider.

### Character & chat persistence (prerequisites for RP)

| Method | Path | Module | Purpose |
|--------|------|--------|---------|
| POST | `/api/characters/all` | `characters.js` | List characters (shallow metadata). |
| POST | `/api/characters/get` | `characters.js` | Full character card from PNG. |
| POST | `/api/characters/chats` | `characters.js` | List chat files for a character. |
| POST | `/api/characters/edit` | `characters.js` | Save character (including `chat` field = active chat filename). |
| POST | `/api/chats/get` | `chats.js` | Load chat JSONL -> array of messages. |
| POST | `/api/chats/save` | `chats.js` | Save chat array (header + messages). |
| POST | `/api/chats/rename` | `chats.js` | Rename chat file. |
| POST | `/api/chats/delete` | `chats.js` | Delete chat file. |
| POST | `/api/settings/get` | `settings.js` | Load `settings.json` + preset file contents (OpenAI, TextGen, Kobold, NovelAI, etc.). |
| POST | `/api/settings/save` | `settings.js` | Persist `settings.json`. |

Deprecated aliases (308 redirects) live in `redirectDeprecatedEndpoints()` - e.g. `/getcharacters` -> `/api/characters/all`, `/savechat` -> `/api/chats/save`.

### LLM generation proxies (called after prompt is built)

| Method | Path | Module | When used (`main_api`) |
|--------|------|--------|-------------------------|
| POST | `/api/backends/chat-completions/generate` | `backends/chat-completions.js` | `openai` (Chat Completions / most cloud APIs) |
| POST | `/api/backends/chat-completions/process` | same | Post-process message arrays only (no LLM call) |
| POST | `/api/backends/text-completions/generate` | `backends/text-completions.js` | `textgenerationwebui` |
| POST | `/api/backends/kobold/generate` | `backends/kobold.js` | `kobold` |
| POST | `/api/novelai/generate` | `novelai.js` | `novel` |
| POST | `/api/horde/generate-text` | `horde.js` | `koboldhorde` (async job; UI polls separately) |

Supporting routes used during generation setup:

| Method | Path | Purpose |
|--------|------|---------|
| POST | `/api/backends/chat-completions/status` | API connectivity check |
| POST | `/api/backends/text-completions/status` | TextGen status |
| POST | `/api/tokenizers/*` | Token encode/count (used by UI for budgeting) |
| POST | `/api/secrets/*` | API keys (referenced by generate bodies via `secret_id`) |

Provider-specific routers (`/api/openai`, `/api/google`, `/api/anthropic`, etc.) are mostly **non-chat** features (images, TTS, embeddings, transcription)-not the main RP text loop.

### What does *not* exist today

- No server route that runs `Generate()` or `prepareOpenAIMessages()`.
- No "send user message + return assistant reply" one-shot API.
- New chats are created **in the browser** (filename + `saveChat`), not via a dedicated "create chat" endpoint.

---

## 3. Existing provider / model gateway files

| File | Responsibility |
|------|----------------|
| [`src/endpoints/backends/chat-completions.js`](src/endpoints/backends/chat-completions.js) | Central gateway: switches on `chat_completion_source`, builds provider requests, streams via `forwardFetchResponse()`. |
| [`src/prompt-converters.js`](src/prompt-converters.js) | Provider-specific message shaping (`convertClaudeMessages`, `convertGooglePrompt`, `postProcessPrompt`, etc.). |
| [`src/endpoints/secrets.js`](src/endpoints/secrets.js) | `readSecret()`, `SECRET_KEYS` - keys on disk per user. |
| [`src/endpoints/tokenizers.js`](src/endpoints/tokenizers.js) | Server-side tokenization for budgeting. |
| [`src/endpoints/backends/text-completions.js`](src/endpoints/backends/text-completions.js) | OAI-compatible text completion proxy (oobabooga, llamacpp, etc.). |
| [`src/endpoints/backends/kobold.js`](src/endpoints/backends/kobold.js) | KoboldCpp / legacy Kobold API. |
| [`src/endpoints/novelai.js`](src/endpoints/novelai.js) | NovelAI text + image. |
| [`src/endpoints/horde.js`](src/endpoints/horde.js) | AI Horde text/image. |
| [`src/endpoints/openrouter.js`](src/endpoints/openrouter.js) | OpenRouter model listing (generation still via chat-completions). |
| [`src/constants.js`](src/constants.js) | `CHAT_COMPLETION_SOURCES`, model lists, shared constants. |
| [`src/util.js`](src/util.js) | `forwardFetchResponse()` - pipes upstream SSE/stream to Express response. |

Frontend mirrors the gateway choice in [`public/script.js`](public/script.js) `getGenerateUrl()` and [`public/scripts/openai.js`](public/scripts/openai.js) `createGenerationParameters()` + `sendOpenAIRequest()`.

---

## 4. Existing character storage

| Concern | Location |
|---------|----------|
| On-disk files | `{DATA_ROOT}/{userHandle}/characters/*.png` |
| Metadata | Embedded in PNG tEXt chunks (`chara` / `ccv3`) via [`src/character-card-parser.js`](src/character-card-parser.js) |
| HTTP API | [`src/endpoints/characters.js`](src/endpoints/characters.js) |
| Parsing | Internal `processCharacter()` -> `readCharacterData()` -> `getCharaCardV2()` |
| List cache | `DiskCache` / `memoryCache` in `characters.js` (performance; optional shallow list) |
| Active chat name | Stored on character object as `chat` (basename without `.jsonl`), updated via `/api/characters/edit` from UI |

Headless "open chat" must align with how the UI stores `characters[].chat` and the chats directory layout.

---

## 5. Existing chat storage

| Concern | Location |
|---------|----------|
| On-disk layout | `{DATA_ROOT}/{userHandle}/chats/{characterDir}/{chatName}.jsonl` |
| `characterDir` | Avatar filename without `.png` (sanitized) |
| Format | JSONL: line 0 = header `{ chat_metadata, user_name, character_name }`; following lines = message objects |
| Write path | `trySaveChat()` in [`src/endpoints/chats.js`](src/endpoints/chats.js) - atomic write + optional integrity check + throttled backups |
| Read path | `getChatData(chatFilePath)` |
| Metadata for lists | `getChatInfo()` - last message preview, timestamps |

**Message shape (typical fields):** `name`, `is_user`, `is_system`, `mes`, `send_date`, `swipe_id`, `swipes`, `extra`, generation timing fields (`gen_started`, `gen_finished`), etc. The UI's `sendMessageAsUser()` and streaming handlers populate these.

**New chat flow (UI today):**

1. Set `characters[this_chid].chat = \`${name2} - ${humanizedDateTime()}\`` (`doNewChat()` in `script.js`).  
2. `getChat()` -> empty file -> `getFirstMessage()` pushes greeting -> `saveChatConditional()` -> POST `/api/chats/save`.  
3. `saveCharacterDebounced()` persists `chat` on the PNG via `/api/characters/edit`.

Headless should replicate this sequence or encapsulate it in one endpoint.

---

## 6. Existing prompt-building flow

Almost all prompt logic runs **in the browser**. The server only receives the finished `messages` array (OpenAI path) or a single `prompt` string (Kobold / TextGen / Novel).

```mermaid
sequenceDiagram
    participant Client as Browser (script.js)
    participant WI as world-info.js
    participant OAI as openai.js
    participant API as /api/backends/chat-completions/generate
    participant LLM as External LLM

    Client->>Client: sendMessageAsUser() append to chat[]
    Client->>WI: getWorldInfoPrompt()
  WI-->>Client: worldInfoBefore/After, extensions
    Client->>OAI: prepareOpenAIMessages()
    OAI->>OAI: preparePromptsForChatCompletion()
    OAI->>OAI: populateChatCompletion() / ChatCompletion class
    OAI-->>Client: messages[]
    Client->>OAI: createGenerationParameters()
    Client->>API: POST generate_data
    API->>LLM: provider-specific request
    LLM-->>API: stream / JSON
    API-->>Client: SSE or body
    Client->>Client: StreamingProcessor / save reply
    Client->>Client: saveChatConditional() -> /api/chats/save
```

### Key frontend modules

| Module | Role |
|--------|------|
| [`public/script.js`](public/script.js) `Generate()` | Orchestrator: slash commands, user message, WI, extension prompts, API switch, streaming, save. |
| [`public/scripts/openai.js`](public/scripts/openai.js) | `prepareOpenAIMessages`, `preparePromptsForChatCompletion`, `populateChatCompletion`, `createGenerationParameters`, `sendOpenAIRequest`. |
| [`public/scripts/PromptManager.js`](public/scripts/PromptManager.js) | Prompt presets, markers, token budget UI. |
| [`public/scripts/world-info.js`](public/scripts/world-info.js) `getWorldInfoPrompt()` | Lorebook scanning and injection. |
| [`public/scripts/instruct-mode.js`](public/scripts/instruct-mode.js) | Non-OAI prompt formatting. |
| [`public/scripts/macros/`](public/scripts/macros/) | `{{char}}`, `{{user}}`, etc. via `substituteParams()`. |
| [`public/scripts/tokenizers.js`](public/scripts/tokenizers.js) | Calls `/api/tokenizers/*` for counts. |
| [`public/scripts/custom-request.js`](public/scripts/custom-request.js) | `ChatCompletionService` / `TextCompletionService` wrappers for extensions. |

### Server-side prompt touchpoints (partial)

- `postProcessPrompt()` in [`src/prompt-converters.js`](src/prompt-converters.js) - applied inside `chat-completions/generate` based on `custom_prompt_post_processing`.
- `/api/backends/chat-completions/process` - exposes post-processing without calling an LLM.

**Implication:** Matching "the same prompt SillyTavern would build" requires either porting/extracting the frontend pipeline to Node, or running it in a controlled JS environment with DOM/globals shimmed-there is no shared library today.

---

## 7. Functions and modules reusable for headless mode

### Server - ready to import/call

| Symbol | File | Use in headless |
|--------|------|-----------------|
| `getChatData`, `trySaveChat`, `getChatInfo` | `chats.js` | Load/save chat JSONL |
| `readWorldInfoFile` | `worldinfo.js` | Load lorebooks (scan logic still UI-side) |
| `read` / `write` | `character-card-parser.js` | PNG card I/O |
| `readSecret`, `SECRET_KEYS` | `secrets.js` | Resolve API keys for generation |
| `postProcessPrompt`, `getPromptNames`, converters | `prompt-converters.js` | Same post-processing as UI |
| `forwardFetchResponse` | `util.js` | Stream LLM responses to headless clients |
| `getUserDirectories` | `users.js` | Resolve per-user paths |
| Chat-completions router handlers | `chat-completions.js` | Ideally refactor `generate` core into importable function (today tied to Express `req`/`res`) |

### Server - usable via existing HTTP (orchestration layer)

Thin headless routes can **delegate** to the same handlers by internal `fetch` or extracted service functions:

- `POST /api/characters/*`, `/api/chats/*`, `/api/settings/get`
- `POST /api/backends/chat-completions/generate` (once `messages` exist)

### Frontend - reusable only if extracted or run under Node

These are the **source of truth** for prompt parity but depend on browser globals:

- `prepareOpenAIMessages`, `createGenerationParameters` (`openai.js`)
- `getWorldInfoPrompt` (`world-info.js`)
- `Generate()` (`script.js`)
- `substituteParams`, regex, extension prompt helpers

**Pragmatic reuse strategy:** Phase 1 headless accepts pre-built `messages` for power users; Phase 2 incrementally moves `prepareOpenAIMessages` + minimal WI into `src/headless/prompt/` with tests comparing output to UI `dryRun` mode.

---

## 8. Browser / frontend-only code (not directly reusable on server)

| Area | Examples | Blockers |
|------|----------|----------|
| DOM / jQuery | `$('#send_textarea')`, `saveChat` popups, `toastr`, templates | No DOM in Node without jsdom + heavy mocking |
| Global UI state | `chat`, `characters`, `this_chid`, `main_api`, `oai_settings` | Module-level mutable state in `script.js` |
| Events | `eventSource`, `event_types.*` | Extensions hook generation; headless may skip or stub |
| Generation UX | `StreamingProcessor`, `hideSwipeButtons`, `unblockGeneration` | Coupled to UI |
| Slash commands | `processCommands()` in `Generate()` | Interactive; optional for API |
| Token UI | `PromptManager.render`, itemized prompts in IndexedDB | Optional for RP |
| Extensions | Memory, vectors, TTS, SD, tool calling | Large surface; defer in MVP |
| Horde | Async job + polling UI | Different flow than streaming chat-completions |
| CSRF | `getRequestHeaders()` includes `X-CSRF-Token` | Headless HTTP client must obtain `/csrf-token` or use config to exempt API key routes |

**`dryRun` flag:** `Generate(..., dryRun = true)` builds prompts without calling the LLM-useful for parity testing-but still requires full browser context today.

---

## 9. Minimal implementation plan

### Principles

- **Do not** modify or remove UI code paths.
- Add **`src/endpoints/headless/`** (or `src/headless/`) + register in `setupPrivateEndpoints()` as `/api/headless`.
- Document public contract in **`HEADLESS.md`** (separate from this plan).
- Prefer **orchestrating existing endpoints** and shared `chats.js` / `characters.js` helpers over duplicating storage logic.

### Phase 0 - Plumbing (low risk)

1. `src/endpoints/headless/router.js` - Express router, shared error shape.
2. `src/endpoints/headless/middleware.js` - Optional API key auth (`config.yaml`: `headless.apiKey`) checked before CSRF for `/api/headless/*` only; keep UI unchanged.
3. Register: `app.use('/api/headless', headlessRouter)` in `server-startup.js`.

### Phase 1 - Storage & session API (no prompt port yet)

| Endpoint | Behavior |
|----------|----------|
| `GET /api/headless/characters` | Wrap `characters/all` logic (reuse `processCharacter` - consider exporting it). |
| `GET /api/headless/characters/:avatar` | Full card via existing get handler. |
| `GET /api/headless/characters/:avatar/chats` | List chats (`characters/chats`). |
| `POST /api/headless/characters/:avatar/chats` | Create chat: pick filename, write header + optional first_mes, update character `chat` field via edit-attribute/edit. |
| `GET /api/headless/chats/:avatar/:file` | `getChatData`. |
| `POST /api/headless/chats/:avatar/:file/messages` | Append user message object, `trySaveChat`. |

Uses RESTful GET where existing APIs use POST-headless can use GET for ergonomics while internally calling the same functions.

### Phase 2 - Generation proxy (OpenAI / chat-completions first)

Target **`main_api === 'openai'`** first (widest provider coverage via existing gateway).

| Endpoint | Behavior |
|----------|----------|
| `POST /api/headless/.../generate` | Body: `{ avatar, chatFile, userMessage?, stream? }` **or** `{ messages, settings snapshot }`. |
| Load settings | Read `settings.json` + active OpenAI preset from disk (mirror `/api/settings/get` subset). |
| Build prompt | **MVP:** require client-supplied `messages[]` validated against chat history; **Next:** port `prepareOpenAIMessages` subset to `src/headless/prompt/openai.js`. |
| Call LLM | Invoke shared generate logic from `chat-completions.js` (refactor handler into `generateChatCompletion(params)`). |
| Stream | Pipe `forwardFetchResponse` to client (`text/event-stream`). |
| Persist | Parse stream (reuse logic from `getStreamingReply` or accumulate full text server-side), append assistant `mes`, `trySaveChat`. |

### Phase 3 - Prompt parity (incremental)

1. Port in order: `substituteParams` + character fields -> `preparePromptsForChatCompletion` -> `populateChatCompletion` / `ChatCompletion` class -> `getWorldInfoPrompt` (largest piece).
2. Add golden tests: UI `Generate('normal', {}, true)` vs headless `buildPrompt()` on fixture chats.
3. Optional: `POST /api/headless/prompt/preview` returning `{ messages, tokenCounts }` without generation.

### Phase 4 - Other APIs (optional)

- `textgenerationwebui`, `kobold`, `novel` via existing backends once string prompt builder is ported from `instruct-mode.js` / `getCombinedPrompt()`.
- Group chats (`groups.js`, `group-chats.js`) - separate scope.

### Suggested directory layout

```
src/endpoints/headless/
  index.js          # exports router
  middleware.js     # API key / request validation
  characters.js     # list, get, chats
  chats.js          # get, append message, create
  generate.js       # orchestrate prompt + LLM + save
  prompt/
    openai.js       # ported prepareOpenAIMessages (phase 3)
    world-info.js   # ported or simplified WI scan (phase 3)
  README.md         # pointer to HEADLESS.md
```

### Auth & operations notes

- **Session cookie:** Works for local scripts if client logs in via browser once or uses login API.
- **API key middleware:** Recommended for automation; must not weaken CSRF for the rest of the app.
- **User scope:** All operations use `request.user.directories` (same as UI).
- **Integrity:** Respect `trySaveChat` integrity slug behavior or pass `force` explicitly in headless API.

### Risk summary

| Risk | Mitigation |
|------|------------|
| Prompt mismatch vs UI | Phased port + dry-run golden tests |
| Duplicating generate handler | Extract service from `chat-completions.js` once |
| Extension-dependent prompts | Document MVP as "no extension hooks"; add hooks later |
| Large refactor of `script.js` | Do not refactor UI; copy/port minimal functions into `src/headless` |

---

## Summary

| Goal | Today | Headless approach |
|------|-------|-------------------|
| List characters | `/api/characters/all` | Reuse / wrap |
| Open/create chat | UI + `/api/chats/save` | New orchestration endpoint |
| Send user message | UI `sendMessageAsUser` | Append + save via `trySaveChat` |
| Build prompt | Browser only | Port incrementally or accept `messages[]` in MVP |
| Call LLM | `/api/backends/chat-completions/generate` | Reuse gateway (refactor to callable) |
| Stream reply | `forwardFetchResponse` + UI parser | Pipe stream; server-side parse for save |
| Save assistant message | `/api/chats/save` | `trySaveChat` after generation |

The existing server is already a capable **LLM proxy and file store**; the main greenfield work is a **headless orchestration layer** and, for full parity, a **server-side prompt engine** derived from `public/scripts/openai.js`, `world-info.js`, and parts of `script.js`.
