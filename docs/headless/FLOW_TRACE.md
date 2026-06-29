# Flow trace: UI send -> saved assistant message

This document traces the **exact path** from a normal "send message" action in the SillyTavern UI through prompt assembly, backend generation, streaming, and chat persistence. It is intended for headless API design; see also [HEADLESS_PLAN.md](../../HEADLESS_PLAN.md) and [STORAGE_TRACE.md](./STORAGE_TRACE.md).

**Scope:** Single-character chat, `main_api === 'openai'` (Chat Completions / OpenRouter / Claude / etc.), normal send (not group, not quiet/impersonate). Text-completion APIs (Kobold, TextGen, Novel) are summarized where they diverge.

---

## 1. Frontend entrypoint

### User actions that start generation

| Action | Handler | File |
|--------|---------|------|
| Click Send (`#send_but`) | `$('#send_but').on('click')` -> `SimpleMutex(sendTextareaMessage)` | `public/script.js` ~11099-11102 |
| Enter in chat box (when "send on enter" enabled) | `processHotkeys()` -> `sendTextareaMessage()` | `public/scripts/RossAscends-mods.js` ~998-1004 |
| Programmatic / Quick Reply | `document.querySelector('#send_but').click()` or direct `sendTextareaMessage()` | extensions, `QuickReplySet.js` |

### `sendTextareaMessage()` - gate before `Generate()`

**File:** `public/script.js` - `sendTextareaMessage()` (~1705-1739)

1. Blocks if swipe-edit in progress, mid-swipe, `is_send_press`, or slash commands running from chat input.
2. Hides swipe buttons.
3. Sets `generateType`:
   - `'normal'` - default.
   - `'continue'` - empty textarea + `power_user.continue_on_send` + last message is character (not user/system).
4. May call `newAssistantChat()` if no character selected but user typed text.
5. Calls **`Generate(generateType)`** and restores swipe buttons when done.

### `Generate()` - orchestrator

**File:** `public/script.js` - `export async function Generate(type, options, dryRun)` (~4231-5543)

High-level order for a **normal** send:

1. **Events / guards:** `GENERATION_STARTED`, abort controller, slash `processCommands()` on textarea (unless dry run / regenerate / swipe / quiet).
2. **`GENERATION_AFTER_COMMANDS`**, connectivity checks (`pingServer()`), Horde/Kobold streaming guards.
3. **User message (in-memory + disk):** If textarea has text (or attachment), **`sendMessageAsUser(textareaText, messageBias)`** (~4389-4394). This runs **before** prompt assembly.
4. **Character + context:** `getCharacterCardFields()` - description, personality, scenario, mesExamples, system/jailbreak overrides, depth prompt, etc.
5. **World Info, extensions, story string** - see sections 2-3.
6. **Build API payload** - `prepareOpenAIMessages()` for OpenAI path (~5226-5244).
7. **`finishGenerating()`** - stream or non-stream API call, then **`saveReply()`** + **`saveChatConditional()`**.

### Adding the user message to in-memory chat

**Function:** `sendMessageAsUser()` - `public/script.js` ~5815-5864

1. Applies regex (`getRegexedString`), builds message object:
   - `name`, `is_user: true`, `send_date`, `mes` (after `substituteParams`), `extra` (bias, attachments, token count).
2. **`chat.push(message)`** (or splice if `insertAt`).
3. **`await saveChatConditional()`** - persists to server **immediately** (user turn saved before LLM call).
4. **`addOneMessage(message)`** - renders DOM.
5. Emits `MESSAGE_SENT`, `USER_MESSAGE_RENDERED`.

**Important:** The latest user text is already in the global **`chat[]`** array and on disk in the `.jsonl` file **before** the generation request is sent.

---

## 2. Prompt assembly

Prompt building is **almost entirely client-side**. The server receives a finished `messages[]` (OpenAI) or `prompt` string (other APIs).

### OpenAI-style path (`main_api === 'openai'`)

#### Step A - History -> OAI message objects

| Function | File | Role |
|----------|------|------|
| `setOpenAIMessages(coreChat)` | `public/scripts/openai.js` ~561-640 | Maps `chat[]` -> `{ role, content, name, media, reasoning, ... }[]` (newest-first index walk). |
| `setOpenAIMessageExamples(mesExamplesArray)` | `public/scripts/openai.js` | Example dialogue blocks for Chat Completion. |

`coreChat` is filtered/processed in `Generate()`: regex on messages, file attachments, reasoning merged via `PromptReasoning`, tool messages kept when tools enabled (~4434-4498).

#### Step B - System / character / extension prompts

| Function | File | Role |
|----------|------|------|
| **`preparePromptsForChatCompletion()`** | `public/scripts/openai.js` ~1358-1507 | Builds prompt collection: WI before/after, char description/personality, scenario, impersonate, quiet, bias, extension prompts (memory, Author's Note, vectors, ChromaDB, persona), merges **Prompt Manager** presets (`main`, `jailbreak`, custom), applies character **system** / **jailbreak** card overrides. |
| **`populateChatCompletion()`** | `public/scripts/openai.js` ~1176-1338 | Fills `ChatCompletion` class: token budget, ordered injections, dialogue examples, chat history, control prompts (continue prefill, jailbreak position), in-chat injections. |
| **`prepareOpenAIMessages()`** | `public/scripts/openai.js` ~1533-1615 | Calls B + C; optional `squashSystemMessages()`; returns **`[chat, tokenCounts]`** where `chat` is final `messages[]`. |

**Where card fields enter (OpenAI path):**

| Content | Source in `Generate()` | Prompt identifier / placement |
|---------|------------------------|------------------------------|
| Character description | `getCharacterCardFields().description` | `charDescription` |
| Personality | `.personality` | `charPersonality` |
| Scenario | `.scenario` | `scenario` |
| System prompt | `.system` -> overrides `main` in Prompt Manager | `main` |
| Jailbreak / post-history | `.jailbreak` -> overrides `jailbreak` | `jailbreak` (control / end) |
| Example messages | `mesExamples` -> `parseMesExamples` / WI examples | `populateDialogueExamples` |
| Chat history | `coreChat` via `setOpenAIMessages` | `populateChatHistory` |
| Author's Note | `setFloatingPrompt()` + extension `2_floating_prompt` | `authorsNote` |
| Memory summary | extension `1_memory` | `summary` |
| Persona | `power_user.persona_description` | `personaDescription` |
| First message | Already in `chat[0]` as normal assistant message | part of history (not re-injected as "first_mes" on each turn) |

**First message:** On empty chat load, `getChatResult()` pushes `getFirstMessage()` (~7651+) and saves once; thereafter it is ordinary history in `chat[]`.

#### Step C - Package for API

| Function | File | Role |
|----------|------|------|
| **`createGenerationParameters(settings, model, type, messages)`** | `public/scripts/openai.js` ~2645-3033 | Builds POST body: `messages`, `model`, sampling, `stream`, `chat_completion_source`, provider-specific fields, tools, etc. |
| Assign to `generate_data` | `public/script.js` ~5225-5244 | `generate_data = { prompt: messages }` (field name is `prompt` but value is **`messages[]`**). |

#### Text-completion path (`kobold`, `textgenerationwebui`, `novel`)

| Function | File | Role |
|----------|------|------|
| **`getCombinedPrompt()`** (inner in `Generate`) | `public/script.js` ~5073-5178 | Concatenates `combinedStoryString`, examples, chat lines, jailbreak; **skipped for OpenAI** (returns `''`). |
| **`renderStoryString()`** | `public/script.js` / templates | Character + WI + scenario block for non-OAI. |
| **`formatInstructMode*`** | `public/scripts/instruct-mode.js` | Instruct formatting for history and story. |
| **`getTextGenGenerationData()` / `getKoboldGenerationData()` / `getNovelGenerationData()`** | respective settings modules | Builds `{ prompt: string, ... }` for backend. |

### Browser-only dependencies (prompt assembly)

| Dependency | Examples |
|------------|----------|
| **Global state** | `chat`, `characters`, `this_chid`, `name1`, `name2`, `main_api`, `oai_settings`, `power_user`, `extension_prompts`, `selected_group` |
| **jQuery / DOM** | `$('#send_textarea')`, `toastr`, `promptManager.render()` |
| **`eventSource`** | `GENERATE_*`, `CHAT_COMPLETION_PROMPT_READY`, extension hooks |
| **`PromptManager`** | Active character prompts, token UI - `public/scripts/PromptManager.js` |
| **Token counting** | `getTokenCountAsync()` -> HTTP **`/api/tokenizers/...`** |
| **`substituteParams` / macros** | `public/scripts/macros.js`, `macro-system.js` |

---

## 3. World Info / Lorebook insertion

### Activation

| Function | File | Role |
|----------|------|------|
| **`getWorldInfoPrompt(chat, maxContext, isDryRun, globalScanData)`** | `public/scripts/world-info.js` ~892-915 | Public entry: calls `checkWorldInfo()`, returns strings + depth/example/outlet structures. |
| **`checkWorldInfo()`** | `public/scripts/world-info.js` ~4597+ | Scans chat buffer against lorebook entries (keys, budget, recursion, timed effects). |

Called from **`Generate()`** ~4565-4576 with:

- `chatForWI` - recent messages (optionally `"Name: text"`), reversed.
- `globalScanData` - persona, char description/personality, scenario, creator notes, generation trigger type.

### Insertion into prompt

**OpenAI:**

- `worldInfoBefore` / `worldInfoAfter` -> `preparePromptsForChatCompletion()` as `worldInfoBefore` / `worldInfoAfter` identifiers -> `populateChatCompletion()` early in stack (~1203-1205).
- `worldInfoExamples` -> merged into `mesExamplesArray` (~4579-4596).
- `worldInfoDepth` -> `setExtensionPrompt(... IN_CHAT ...)` via `flushWIInjections()` (~4605-4614).
- `outletEntries` -> custom extension prompts (~4615-4618).

**Text-completion:**

- WI strings included in `storyStringParams` / `renderStoryString()` (~4644-4663).

**Server-side lore files:**

- `readWorldInfoFile()` in `src/endpoints/worldinfo.js` reads `{user}/worlds/*.json` - **storage only**.
- **Scanning/activation logic is browser-only** (`checkWorldInfo`, `WorldInfoBuffer`, etc.).

### Reuse assessment

| Component | Server reuse |
|-----------|--------------|
| `readWorldInfoFile` | **Directly reusable** |
| `checkWorldInfo` / `getWorldInfoPrompt` | **Browser-only** - large, uses `getContext()`, extension prompts, UI settings |
| Headless MVP | Skip WI or port incrementally; optional "client supplies WI strings" |

---

## 4. Backend request

### Primary endpoint (OpenAI / OpenRouter / most cloud chat APIs)

**`POST /api/backends/chat-completions/generate`**

**Client:** `sendOpenAIRequest()` - `public/scripts/openai.js` ~3044-3060  
**Server:** `router.post('/generate', ...)` - `src/endpoints/backends/chat-completions.js` ~2157+

#### Request body (built by `createGenerationParameters`)

Core fields (always present for typical RP):

| Field | Source |
|-------|--------|
| `type` | Generation type: `normal`, `continue`, `swipe`, `quiet`, `impersonate`, ... |
| `messages` | Final chat completion array from `prepareOpenAIMessages` |
| `model` | `getChatCompletionModel(oai_settings)` |
| `temperature` | `oai_settings.temp_openai` |
| `top_p` | `oai_settings.top_p_openai` |
| `frequency_penalty` | `oai_settings.freq_pen_openai` |
| `presence_penalty` | `oai_settings.pres_pen_openai` |
| `max_tokens` | `oai_settings.openai_max_tokens` (may become `max_completion_tokens` for o1/gpt-5) |
| `stream` | `oai_settings.stream_openai` (false for quiet, o1, Workers JSON schema) |
| `stop` | `getCustomStoppingStrings()` |
| `logit_bias` | Optional bias preset |
| `chat_completion_source` | e.g. `openai`, `openrouter`, `claude`, `makersuite`, ... |
| `custom_prompt_post_processing` | e.g. `semi`, `strict`, `merge_tools` - applied **on server** |
| `user_name`, `char_name`, `group_names` | Used for prompt name injection / converters |
| `include_reasoning`, `reasoning_effort`, `verbosity` | Provider reasoning controls |
| `reverse_proxy`, `proxy_password` | Optional proxy |
| `n` | Multi-swipe when supported |

**OpenRouter-specific (client -> server):**

| Field | Server use |
|-------|------------|
| `middleout` | `getOpenRouterTransforms()` -> `transforms: ['middle-out']` or `[]` (~165-173, ~2223) |
| `min_p`, `top_a`, `repetition_penalty` | Passed in provider body |
| `provider`, `quantizations`, `allow_fallbacks`, `use_fallback` | OpenRouter routing |
| `enable_web_search` | `getOpenRouterPlugins()` -> web plugin |

**API keys:** Server resolves via `readSecret(request.user.directories, SECRET_KEYS.*, request.body.secret_id)`. Standard UI flow does **not** send `secret_id` in `createGenerationParameters`; secrets are read server-side from the user's `secrets.json` by source (optional `secret_id` for multi-key profiles / extensions).

**Server preprocessing on `/generate`:**

1. `postProcessPrompt(messages, custom_prompt_post_processing, getPromptNames(request))` (~2161-2167).
2. `json_schema` flattening if present.
3. **Switch** on `chat_completion_source` to provider-specific handler OR default OpenAI-compatible path (~2174+).

#### Other generate endpoints (divergence)

| API | Endpoint | Body highlight |
|-----|----------|----------------|
| TextGen / oobabooga | `POST /api/backends/text-completions/generate` | `prompt` (string), `api_server`, `api_type`, `max_tokens`, `stream`, sampler fields - proxied to local inference URL |
| Kobold | `POST /api/backends/kobold/generate` | `prompt`, `max_length`, `max_context_length`, ... |
| NovelAI | `POST /api/novelai/generate` | Novel-specific payload from `getNovelGenerationData()` |
| Horde | `POST /api/horde/generate-text` | Async job; UI polls separately |

**Client routing:** `sendGenerationRequest()` / `sendStreamingRequest()` - `public/script.js` ~6057-6105; OpenAI uses `data.prompt` as messages array.

---

## 5. Provider dispatch

### OpenRouter / OpenAI-compatible chat completions

**File:** `src/endpoints/backends/chat-completions.js`

1. **`router.post('/generate')`** receives body.
2. Early exit for dedicated sources: Claude, MakerSuite/Vertex, Mistral, Cohere, DeepSeek, xAI, etc. - each **`send*Request()`** function.
3. **OpenRouter branch** (~2216+): `apiUrl = https://openrouter.ai/api/v1`, `readSecret(OPENROUTER)`, headers `OPENROUTER_HEADERS`, `bodyParams.transforms = getOpenRouterTransforms(request)` (**middle-out** when `middleout === 'on'`).
4. **OpenAI branch** (~2196+): `api.openai.com` or `reverse_proxy`, `embedOpenRouterMedia()` for multimodal.
5. **Default path** (~2555+): Builds `requestBody` with `messages` or text `prompt`, merges `bodyParams`, **`fetch(endpointUrl, config)`** (~2590).
6. **Provider-specific transforms** live in `src/prompt-converters.js` (called from dedicated `send*Request` handlers): `convertClaudeMessages`, `convertGooglePrompt`, `convertMistralMessages`, etc.

**Middle-out:** Only OpenRouter; controlled by request `middleout` -> `transforms` array (`chat-completions.js` ~165-173, ~2223).

### Actual LLM HTTP call

- **`node-fetch`** to provider URL inside `chat-completions.js` (and sibling modules for Anthropic-only paths).
- Secrets never sent to browser; server reads from user directory.

---

## 6. Streaming

### Server-side

**Function:** `forwardFetchResponse(from, to)` - `src/util.js` ~709-756

- Copies status to Express `response`.
- On success: **`from.body.pipe(to)`** - raw byte stream (typically SSE from OpenAI/OpenRouter).
- **Server does not parse or accumulate** the full assistant text; it is a transparent proxy.
- Logs `Streaming request finished` on stream end.

Non-streaming: reads `fetchResponse.json()` and `response.send(json)` (~2597-2601).

### Browser-side

1. **`sendOpenAIRequest()`** with `stream: true` - pipes `response.body` through **`EventSourceStream`** (`public/scripts/sse-stream.js`).
2. Parses SSE `data:` lines as JSON; accumulates text in **`getStreamingReply()`** (`openai.js` ~3128+).
3. Yields `{ text, swipes, toolCalls, state }` to **`StreamingProcessor.generate()`** (`script.js` ~3800+).

### In-memory message during stream

| Phase | What updates `chat[]` |
|-------|------------------------|
| Stream start | **`saveReply({ fromStreaming: true, getMessage: '...' })`** in `onStartStreaming()` - creates placeholder assistant message (~3574) |
| Each chunk | **`onProgressStreaming()`** - sets `chat[messageId].mes = processedText` (~3624) |
| Stream end | **`finalizeIntermediaryMessage()`** - swipes, images, reasoning (~3696+) |
| After UI unlock | **`onFinishStreaming()`** -> **`saveChatConditional()`** (~3756) |

**Conclusion:** The **frontend** holds the accumulated assistant text; the **server** only streams bytes through unless using non-streaming mode (full JSON returned once, still parsed client-side).

---

## 7. Saving chat

### Who saves?

| What | Saved by | When |
|------|----------|------|
| User message | **Frontend** -> `saveChatConditional()` | Inside `sendMessageAsUser()`, before LLM |
| Assistant message content | **Frontend** updates `chat[]` during stream; **disk** on `saveChatConditional()` | After generation completes (`onSuccess` / `onFinishStreaming`) |
| Server generate handler | **Does not** write `.jsonl` | - |

### Save pipeline

```
saveChatConditional()  [script.js ~9352]
  -> saveChat()         [script.js ~7336]
  -> POST /api/chats/save
  -> trySaveChat()      [src/endpoints/chats.js ~457]
  -> {user}/chats/{characterDir}/{file_name}.jsonl
```

**Request body (`saveChat`):**

```json
{
  "ch_name": "<character name>",
  "file_name": "<chat basename without .jsonl>",
  "avatar_url": "<Character.png>",
  "chat": [ { "chat_metadata": {...}, ... }, ...messageObjects ],
  "force": false
}
```

### `.jsonl` structure

- **Line 1:** Header - `{ chat_metadata, user_name, character_name }` (legacy fields often `"unused"`).
- **Lines 2+:** One JSON object per message.

**Typical assistant message after generation:**

```json
{
  "name": "<char name>",
  "is_user": false,
  "send_date": "<timestamp>",
  "mes": "<assistant text>",
  "swipe_id": 0,
  "swipes": ["<variant0>", "..."],
  "swipe_info": [{ "send_date", "gen_started", "gen_finished", "extra" }],
  "gen_started": "<ISO or ms>",
  "gen_finished": "<ISO or ms>",
  "extra": {
    "api": "openai",
    "model": "<model id>",
    "reasoning": "",
    "token_count": 123
  }
}
```

### Swipes / regenerate

| Action | `Generate` type | `saveReply` type | Behavior |
|--------|-----------------|------------------|----------|
| New reply | `normal` | `normal` (default) | `chat.push(newMessage)` (~6684+) |
| Regenerate | `regenerate` | Reuses or replaces last assistant | May delete last message first (~4348-4351) |
| Swipe | `swipe` | `swipe` | Appends to `swipes[]`, sets `swipe_id` (~6612+) |
| Continue | `continue` | `append` / `appendFinal` | Appends to last assistant `mes` (~6638+) |

**Multi-swipe (API `n` > 1):** Stream may fill `swipes[]` array; `saveReply` merges extra swipes (~6752+).

---

## 8. Reuse assessment (by function)

| Function | Module | Classification |
|----------|--------|----------------|
| `sendTextareaMessage` | script.js | **Browser-only** |
| `Generate` | script.js | **Browser-only** - reimplement orchestration for headless |
| `sendMessageAsUser` | script.js | **Reimplement for headless MVP** (append message object + save) |
| `getCharacterCardFields` | script.js | **Reusable after small refactor** (needs character object, not DOM) |
| `getWorldInfoPrompt` / `checkWorldInfo` | world-info.js | **Browser-only** |
| `preparePromptsForChatCompletion` | openai.js | **Browser-only** - port to `src/headless` for parity |
| `populateChatCompletion` | openai.js | **Browser-only** |
| `prepareOpenAIMessages` | openai.js | **Browser-only** - primary port target |
| `setOpenAIMessages` | openai.js | **Reusable after small refactor** |
| `createGenerationParameters` | openai.js | **Reusable after small refactor** (decouple globals) |
| `sendOpenAIRequest` | openai.js | **Reimplement** - headless calls server internally |
| `StreamingProcessor` | script.js | **Browser-only** |
| `saveReply` | script.js | **Reimplement for headless MVP** (message object shape) |
| `saveChat` / `saveChatConditional` | script.js | **Replace with** `trySaveChat` / HTTP - **directly reusable server-side** |
| `trySaveChat` / `getChatData` | chats.js | **Directly reusable server-side** |
| `processCharacter` | characters.js | **Reusable after small refactor** (export from module) |
| `readWorldInfoFile` | worldinfo.js | **Directly reusable server-side** |
| `postProcessPrompt` | prompt-converters.js | **Directly reusable server-side** |
| `router.post('/generate')` | chat-completions.js | **Reusable after small refactor** (extract core from Express) |
| `forwardFetchResponse` | util.js | **Directly reusable server-side** |
| `readSecret` | secrets.js | **Directly reusable server-side** |
| `getOpenRouterTransforms` | chat-completions.js | **Directly reusable server-side** |

---

## 9. Sequence diagram

```
User (Enter / Send click)
    │
    ▼
sendTextareaMessage()                    [script.js]
    │
    ▼
Generate('normal')                       [script.js]
    │
    ├─► sendMessageAsUser()              [script.js]
    │       chat.push(userMsg)
    │       saveChatConditional()
    │           saveChat() ──POST──► /api/chats/save ──► trySaveChat() ──► *.jsonl
    │
    ├─► getCharacterCardFields()         [script.js]
    ├─► getWorldInfoPrompt()             [world-info.js]
    │       checkWorldInfo() -> worldInfoBefore/After, depth, examples
    ├─► setOpenAIMessages(coreChat)      [openai.js]
    ├─► prepareOpenAIMessages()          [openai.js]
    │       preparePromptsForChatCompletion()
    │       populateChatCompletion() -> messages[]
    ├─► createGenerationParameters()     [openai.js] -> generate_data
    │
    ▼
finishGenerating()                       [script.js]
    │
    ├─► sendStreamingRequest() OR sendGenerationRequest()
    │       sendOpenAIRequest()          [openai.js]
    │           POST /api/backends/chat-completions/generate
    │
    ▼
chat-completions.js /generate            [server]
    │ postProcessPrompt(messages)
    │ switch(chat_completion_source)
    │ getOpenRouterTransforms (middle-out)  [if OpenRouter]
    │ convert*Messages (provider-specific)  [prompt-converters.js]
    │ fetch(LLM provider URL)
    │
    ├─ stream: forwardFetchResponse() ──SSE──► browser
    └─ non-stream: JSON body ───────────────► browser
    │
    ▼
sendOpenAIRequest stream parser            [openai.js]
    getStreamingReply() accumulates text
    │
    ▼
StreamingProcessor.generate()            [script.js]
    onStartStreaming -> saveReply('...')  -> chat[] assistant placeholder
    onProgressStreaming -> chat[id].mes = text
    onFinishStreaming -> finalizeIntermediaryMessage
    saveChatConditional()
        saveChat() ──POST──► /api/chats/save ──► *.jsonl
```

---

## 10. Implications for Headless API

### Can we implement headless generate by only wrapping existing backend endpoints?

**Partially.**

- **Yes** for: load/save chat, list characters, **proxying LLM calls** if the client sends a ready-made `messages[]` body to `/api/backends/chat-completions/generate` (same as the UI today).
- **No** for full RP parity without also solving prompt assembly and user-message orchestration on the server.

The backend **never** builds the SillyTavern prompt or appends the assistant message to disk today.

### What is missing for true server-side prompt building?

1. Server-side equivalent of **`Generate()`** + **`prepareOpenAIMessages()`** + **`getWorldInfoPrompt()`**.
2. Loaded **`settings.json`** + OpenAI preset + **`oai_settings`** snapshot per user.
3. **`substituteParams` / macros / regex** parity.
4. **Extension prompts** (memory, Author's Note, vectors) if required.
5. **Streaming accumulation + save** on the server (or require non-streaming and parse JSON once).

### Smallest safe first implementation

1. **`src/endpoints/headless/`** router with session or API-key auth.
2. **CRUD:** characters list/get, chat get/create, **append user message** via `trySaveChat`.
3. **`POST /api/headless/generate`** that:
   - Loads chat from `getChatData`.
   - **Phase A:** Accepts optional `messages` override; otherwise document that WI/prompt parity is not yet available.
   - Calls extracted **`generateChatCompletion()`** from `chat-completions.js` (same as `/api/backends/chat-completions/generate`).
   - **Non-streaming first** (simpler): parse assistant text server-side, append message object, `trySaveChat`.
4. Later: port `prepareOpenAIMessages` + minimal WI; add SSE proxy with server-side accumulation.

### Files to touch first (implementation order)

| Order | File | Why |
|-------|------|-----|
| 1 | `src/server-startup.js` | Register `/api/headless` router |
| 2 | `src/endpoints/headless/router.js` (new) | Route definitions |
| 3 | `src/endpoints/headless/chats.js` (new) | Wrap `getChatData` / `trySaveChat` |
| 4 | `src/endpoints/headless/characters.js` (new) | Wrap `processCharacter` / list |
| 5 | `src/endpoints/backends/chat-completions.js` | Extract `generateChatCompletion(reqBody, user)` from Express handler |
| 6 | `src/endpoints/headless/generate.js` (new) | Orchestrate load -> generate -> save |
| 7 | `src/endpoints/chats.js` | Export helpers if needed |
| 8 | `HEADLESS.md` (new) | Public API docs |

**Do not modify** `public/script.js` or UI flows in the first pass; keep the browser path unchanged.

---

## Appendix: `finishGenerating` call chain (OpenAI, streaming)

```
finishGenerating()
  isStreamingEnabled() && type !== 'quiet'
    streamingProcessor = new StreamingProcessor(...)
    streamingProcessor.generator = await sendStreamingRequest(type, generate_data)
      sendOpenAIRequest(type, generate_data.prompt, signal)
        createGenerationParameters() -> POST /api/backends/chat-completions/generate
    getMessage = await streamingProcessor.generate()
    onFinishStreaming -> saveChatConditional()
  else
    sendGenerationRequest() -> onSuccess -> saveReply() -> saveChatConditional()
```
