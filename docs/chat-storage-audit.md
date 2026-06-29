# Chat Storage Audit

Evidence-based audit of how SillyTavern (this fork) stores, loads, modifies, and uses chat and message data. Covers standard UI flows and custom headless API. **No database persistence is implemented or recommended in this document beyond analysis.**

**Audit date:** 2026-06-15
**Repository:** SillyTavern fork at `E:/Hermes/projects/SillyTavern`

---

## 1. Executive summary

### Key findings

| Area | Finding |
|------|---------|
| **Primary persistence** | Per-user **JSONL files** on the local filesystem under `DATA_ROOT`. One file per chat; line 0 is metadata header, subsequent lines are messages. |
| **Regular chats** | `{DATA_ROOT}/{handle}/chats/{characterBasename}/{chatBasename}.jsonl` |
| **Group chats** | `{DATA_ROOT}/{handle}/group chats/{chatId}.jsonl` (flat directory) + group metadata in `{DATA_ROOT}/{handle}/groups/{groupId}.json` |
| **Headless API** | Uses **the same JSONL files and `trySaveChat()`** as the UI. No separate headless storage. External `chatId` is base64url-encoded `{ characterId, chatFile }`. |
| **Write model** | **Full-file rewrite** on every save (UI and headless). No append-only I/O at the filesystem layer; headless “append” reads entire file, adds one object, rewrites. |
| **Atomicity** | `write-file-atomic` via `tryWriteFileSync()` (`src/util.js:1491–1498`). Confirmed atomic replace; crash mid-write should leave prior file intact. |
| **Concurrency control** | Headless: in-process per-chat lock (`withHeadlessLock`). Standard `/api/chats/save`: **no server lock**. UI: `isChatSaving` mutex + debounced saves. **Not safe for multi-process / multi-container shared `DATA_ROOT`.** |
| **Optimistic concurrency** | `chat_metadata.integrity` UUID compared on save when `backups.chat.checkIntegrity` is enabled (`src/endpoints/chats.js:316–335`). Headless **always skips** integrity check (`skipIntegrityCheck: true`). |
| **Browser state** | Active chat lives in memory (`chat[]`, `chat_metadata`). Token counts and itemized prompts in **IndexedDB** (localforage). Recent/pinned chats in **account storage** (persisted in `settings.json`). |
| **Vectors / RAG** | Separate **vectra** indexes under `{DATA_ROOT}/{handle}/vectors/{source}/{collectionId}/{model}/`. Collection ID for chat messages = chat basename (`getCurrentChatId()`). Not part of JSONL. |
| **Tests** | Almost no automated coverage of chat I/O. Manual headless smoke script only. |

### Most important risks before database migration

1. **Last-writer-wins** on concurrent saves (standard API; headless mitigated only within one Node process).
2. **Full-chat rewrites** scale poorly with message count and block the event loop (`tryWriteFileSync`).
3. **Headless bypasses integrity checks**, so concurrent UI + headless edits can silently overwrite.
4. **Process-local locks** prevent headless races locally but not across replicas.
5. **No idempotency** on generate/append endpoints; retries can duplicate messages.

---

## 2. Current filesystem layout

### Data root

| Item | Location | Evidence |
|------|----------|----------|
| `DATA_ROOT` | Default `./data` or OS app-data path | `server.js` → `globalThis.DATA_ROOT`; `src/users.js` `initUserStorage()` |
| User handle | `default-user` when accounts disabled | `src/users.js` ~54–55, ~955–964 |
| Directory resolution | `getUserDirectories(handle)` | `src/users.js:683–696` |
| Directory name template | `USER_DIRECTORY_TEMPLATE` | `src/constants.js:16–48` |

### Per-user directory tree (chat-relevant)

```
{DATA_ROOT}/
  _storage/                          # node-persist (user accounts, not chat messages)
  _cache/characters/                  # PNG metadata disk cache
  {handle}/
    characters/
      {internalName}.png               # Character card; root `chat` field = active chat basename
    chats/
      {internalName}/                  # internalName = avatar filename without .png
        {chatBasename}.jsonl           # Line 0 = header, lines 1+ = messages
    groups/
      {groupId}.json                   # Group metadata: id, chat_id, chats[], members[], ...
    group chats/
      {chatId}.jsonl                   # Flat; no character subfolders
    backups/
      chat_{sanitizedName}_{timestamp}.jsonl
    vectors/
      {source}/{collectionId}/{model}/ # vectra LocalIndex (RAG extension)
    settings.json                      # Includes accountStorage blob (recent chats, etc.)
```

### Identity mapping

| Concept | Maps to | Notes |
|---------|---------|-------|
| User | `handle` (e.g. `default-user`) | `request.user.directories` from `setUserDataMiddleware` |
| Character storage key | `avatar_url` / `Seraphina.png` | Chat folder = `path.parse(avatar).name` |
| Active 1:1 chat (UI) | `characters[i].chat` | Basename **without** `.jsonl`; also in PNG metadata field `chat` |
| Chat file on disk | `{basename}.jsonl` | Server appends `.jsonl` on save/get |
| New chat naming | `{name} - {humanizedDateTime()}` | `public/script.js:10581`; timestamp format `src/util.js:539–554` |
| Group active chat | `group.chat_id` | Points to `group chats/{chat_id}.jsonl` |
| Group chat history list | `group.chats[]` | Each ID → `group chats/{id}.jsonl` |
| Headless external `chatId` | `encodeChatId({ characterId, chatFile })` | `src/endpoints/headless/chats.js:21–66` |
| Headless resolves to | `directories.chats/{cardName}/{chatFile}` | `getCharacterChatFolder()` `chats.js:119–128` |

### Headless vs UI storage

**Confirmed:** Headless uses the same paths and `trySaveChat()` (`src/endpoints/headless/chats.js:432`, `:593`). Chats created via headless appear in the UI file browser and vice versa.

**Known gap:** Headless chat create does **not** update the character card’s active `chat` field (`docs/headless/TODO.md`, `HEADLESS.md`).

### Server-side caches and singletons

| State | File | Purpose |
|-------|------|---------|
| `DIRECTORIES_CACHE` | `src/users.js:37–40, 684–695` | Cached `getUserDirectories()` per handle |
| `backupFunctions` | `src/endpoints/chats.js:66–77` | Per-handle lodash-throttled `backupChat` |
| `lockTails` | `src/endpoints/headless/locks.js:1–47` | In-process promise-chain locks |
| Character PNG cache | `src/endpoints/characters.js` | `MemoryLimitedMap` + `_cache/characters/` |

---

## 3. Standard UI write path

All message-level operations mutate in-memory `chat[]` then persist the **entire** chat array. There is **no per-message HTTP API**.

### Entry points and persistence chain

| Operation | Frontend entry | In-memory change | HTTP route | Server handler | Final I/O |
|-----------|----------------|------------------|------------|----------------|-----------|
| **Create chat** | `doNewChat()` `script.js:10558–10586` | Clears `chat[]`, sets `characters[this_chid].chat` | `POST /api/chats/get` then `POST /api/chats/save` | `chats.js:517–544`, `:470–495` | mkdir if needed; write `.jsonl` |
| **Save chat** | `saveChat()` `script.js:7336–7421` | Builds `[chatHeader, ...chat]` | `POST /api/chats/save` | `trySaveChat()` `chats.js:457–468` | Atomic full rewrite + throttled backup |
| **Debounced save** | `saveChatDebounced()` → `saveChatConditional()` `script.js:7302–7321`, `:9352–9378` | Same | Same | Same | Same |
| **Append user message** | `sendMessageAsUser()` `script.js:5815–5864` | `chat.push()` | via `saveChatConditional()` | `/api/chats/save` | Full rewrite |
| **Append assistant** | `saveReply()` `script.js:6583+` → `Generate()` finish `script.js:5513–5514` | `chat.push()` or swipe update | `/api/chats/save` | `trySaveChat()` | Full rewrite |
| **Edit message** | `updateMessage()` / `messageEditDone()` `script.js:8080–8375` | Mutates `chat[mesId].mes`, syncs swipes | `/api/chats/save` | `trySaveChat()` | Full rewrite |
| **Delete message** | `deleteMessage()` `script.js:1618–1673` | `chat.splice()` | `saveChatDebounced()` → save | `/api/chats/save` | Full rewrite |
| **Regenerate** | `#option_regenerate` → `Generate('regenerate')` `script.js:11567+`, `:4348–4353` | Removes last assistant message | After generation: `saveChatConditional()` | `/api/chats/save` | Full rewrite |
| **Swipe** | `swipe()` / `endSwipe()` `script.js:9894+`, `:10035` | Updates `swipe_id`, `swipes[]` | Debounced/conditional save | `/api/chats/save` | Full rewrite |
| **Branch / checkpoint** | `createNewBookmark()` / `branchChat()` `bookmarks.js:253+` | New file snapshot | `/api/chats/save` or `/api/chats/group/save` | `trySaveChat()` | **New** `.jsonl` file + parent save |
| **Rename chat** | `renameGroupOrCharacterChat()` `script.js:10598–10654` | Updates `characters[].chat` or `group.chats` | `POST /api/chats/rename` | `chats.js:546–577` | `copyFileSync` + `unlinkSync` |
| **Delete chat** | `delChat()` `script.js:1336–1354` | UI list update | `POST /api/chats/delete` | `chats.js:579–602` | `unlinkSync` |
| **Import chat** | `importCharacterChat()` `script.js:9388–9405` | Refreshes list | `POST /api/chats/import` | `chats.js:696–795` | `writeFileAtomicSync` or `copyFileSync` |
| **Group save** | `saveGroupChat()` `group-chats.js:623–675` | `[chatHeader, ...chat]` | `POST /api/chats/group/save` | `chats.js:847–872` | Full rewrite to `group chats/` |
| **Group metadata** | `editGroup()` `group-chats.js:1359–1371` | Updates `groups[]` in memory | `POST /api/groups/edit` | `groups.js:190–200` | `writeFileAtomicSync` on `groups/{id}.json` |
| **Character active chat pointer** | `createOrEditCharacter()` `script.js:9809+` | Sets `chat` on card | `POST /api/characters/edit` | `characters.js` | Rewrites PNG metadata |

### `POST /api/chats/save` payload

```json
{
  "ch_name": "<character display name>",
  "file_name": "<chat basename without .jsonl>",
  "chat": [
    { "chat_metadata": { "integrity": "<uuid>", "...": "..." }, "user_name": "unused", "character_name": "unused" },
    { "name": "User", "is_user": true, "mes": "...", "send_date": "...", "extra": {} }
  ],
  "avatar_url": "<Character.png>",
  "force": false
}
```

### `trySaveChat()` behavior (`chats.js:457–468`)

1. Serializes entire `chatData` array to JSONL (`map` + `join('\n')`).
2. If `backups.chat.checkIntegrity` and `skipIntegrityCheck` is false: reads **first line** of existing file (`readFirstLine`) and compares `chat_metadata.integrity` to incoming header. Mismatch → `IntegrityMismatchError` → HTTP 400 `{ error: 'integrity' }`.
3. `tryWriteFileSync(filePath, jsonlData)` — **synchronous** atomic write.
4. `getBackupFunction(handle)(...)` — **throttled** backup (default 10s interval, `backups.chat.throttleInterval`). Backup failure is logged only; save already succeeded.

**`force` / `skipIntegrityCheck`:** Route passes `request.body.force` as third argument. `force: true` skips integrity check (user confirmed OVERWRITE in UI).

### Error handling (UI)

- Integrity failure: popup requiring `OVERWRITE` or page reload (`script.js:7394–7416`).
- Other failures: toastr error; chat remains in browser memory.
- `isChatSaving` mutex: `saveChatConditional()` waits up to `DEFAULT_SAVE_EDIT_TIMEOUT` (`script.js:9354–9357`).

### Import formats (`POST /api/chats/import`)

| Format | Detector | Function | Lines |
|--------|----------|----------|-------|
| Kobold Lite | `savedsettings` | `importKoboldLiteChat` | `chats.js:215+` |
| CAI Tools | `histories` | `importCAIChat` | `chats.js:180+` |
| oobabooga | `data_visible` array | `importOobaChat` | `chats.js:110+` |
| Agnai | `messages` array | `importAgnaiChat` | `chats.js:151+` |
| RisuAI | `type === 'risuChat'` | `importRisuChat` | `chats.js:288+` |
| Native JSONL | header with `chat_metadata` | copy/flatten | `chats.js:758–789` |

---

## 4. Standard UI read path

| Operation | Frontend | HTTP route | Server function | Read pattern |
|-----------|----------|------------|-----------------|--------------|
| **Open chat** | `getChat()` `script.js:7575–7623` | `POST /api/chats/get` | `getChatData()` `chats.js:502–515` | **Entire file** `readFileSync` |
| **List chats** | `displayPastChats()` → `displayChats()` `script.js:8491+` | `POST /api/chats/search` or `POST /api/characters/chats` | `getChatInfo()` per file `chats.js:359–431` | **Stream lines** (readline); metadata optional |
| **Recent chats (welcome)** | `welcome-screen.js` | Account storage in settings (not chat files) | N/A | Browser-side list |
| **Search** | `displayChats()` with query `script.js:8523–8530` | `POST /api/chats/search` `chats.js:874+` | `getChatInfo()` with matcher | Per-file line scan |
| **Prompt construction** | `openai.js` / `Generate()` | Uses in-memory `chat[]` | N/A (client-side) | **Depends on browser load** |
| **Generation context** | `Generate()` | Backend LLM routes only return text | N/A | In-memory `chat[]` |
| **Group chat load** | `getGroupChat()` `group-chats.js` | `POST /api/chats/group/get` | `getChatData()` | Entire file |
| **Group past chats info** | `getGroupPastChats()` | `POST /api/chats/group/info` | `getChatInfo()` | Stream |
| **Export** | Export UI | `POST /api/chats/export` `chats.js:604–674` | readline stream or full read for jsonl | Stream or full |
| **Backup browser** | `chat-backups.js` | `POST /api/backups/chat/*` `backups.js` | Lists `backups/` dir | Directory scan |
| **Vectors / RAG** | `extensions/vectors/index.js` | `POST /api/vector/*` `vectors.js` | vectra `LocalIndex` | Separate index files; uses `getCurrentChatId()` as collectionId |

### `getChat()` load sequence

1. `POST /api/chats/get` with `{ avatar_url, file_name: characters[this_chid].chat }`.
2. Server: mkdir character chat folder if missing; return `{}` if no `file_name`.
3. Client: `data.shift()` → `chat_metadata`; remainder → `chat[]`.
4. If no `integrity` UUID, client assigns `uuidv4()` (`script.js:7606–7608`).
5. `getChatResult()`: if empty, push first greeting and `saveChatConditional()` (`script.js:7625–7635`).
6. `loadItemizedPrompts(getCurrentChatId())` from IndexedDB.

### `getChatInfo()` (listing / search)

- Uses `fs.createReadStream` + readline (`chats.js:381–411`).
- Reads first line for metadata when `withMetadata` true.
- Scans all lines for search matcher (buffer of message texts).
- Uses file `mtime` for empty chats; last message `send_date` when present.
- Corrupted last line → returns `{}` (skipped in lists).

---

## 5. Headless API write path

**Router mount:** `app.use('/api/headless', headlessRouter)` — `src/server-startup.js:164`

| Operation | Route | Handler | Core functions | I/O |
|-----------|-------|---------|----------------|-----|
| **Create chat** | `POST /characters/:characterId/chats` | `index.js:609–639` | `createHeadlessCharacterChat()` → `createHeadlessCharacterChatUnlocked()` | `trySaveChat()` full write; optional first message |
| **Append user message** | `POST /chats/:chatId/messages` | `index.js:521–562` | `appendHeadlessUserMessage()` → `appendHeadlessUserMessageUnlocked()` | Read full file → rewrite with +1 line |
| **Generate (sync)** | `POST /chats/:chatId/generate` | `index.js:219–373` | Optional user append → LLM → `appendHeadlessAssistantMessageUnlocked()` | User + assistant saves (2 rewrites if message in body) |
| **Generate (stream)** | `POST /chats/:chatId/generate-stream` | `index.js:46–217` | Same; assistant saved **after** stream completes | No partial assistant on disconnect |
| **Generate dry-run** | `POST /chats/:chatId/generate-dry-run` | `index.js:375–467` | LLM only | **No save** |
| **Debug prompt** | `POST /chats/:chatId/debug-prompt` | `index.js:469–519` | `loadHeadlessChat` + `buildSimpleHeadlessPrompt` | Read only |

### Headless append implementation (`headless/chats.js:636–660`)

1. `resolveHeadlessChatWriteTarget()` — path validation.
2. `readHeadlessChatRaw()` — `fs.promises.readFile` (entire file).
3. `saveHeadlessChatLines()` — `[metadata, ...rawMessages, newLine]` → `trySaveChat(..., skipIntegrityCheck: true, ...)`.
4. `loadHeadlessChat()` — re-read for response.

**Confirmed:** Headless always passes `skipIntegrityCheck: true` to `trySaveChat()` (`headless/chats.js:432`, `:593`), so **no optimistic concurrency** with UI sessions.

### Locking (`headless/locks.js`)

- `withHeadlessLock(getChatLockKey(chatId))` serializes generate/append per chat **within one Node process**.
- `getCharacterCreateChatLockKey(characterId)` for create.
- **Not** shared across processes/containers.

### Streaming disconnect (`index.js:157–162`)

- `req.on('close')` aborts LLM fetch via `AbortController`.
- Assistant message **not** saved if stream incomplete.
- User message already saved if provided in request body before generation.

---

## 6. Headless API read path

| Operation | Route | Function | Read pattern |
|-----------|-------|----------|--------------|
| **Load chat** | `GET /chats/:chatId` | `loadHeadlessChat()` `chats.js:235–283` | Full async `readFile` |
| **List character chats** | `GET /characters/:characterId/chats` | `listHeadlessCharacterChats()` `chats.js:164–198` | `readdir` + full read per file for summary |
| **Prompt build** | internal | `buildSimpleHeadlessPrompt()` `prompt.js:85–130` | Uses loaded messages in memory |

### Headless list performance note

`readChatFileSummary()` reads **entire file** to count lines (`headless/chats.js:135–156`), not streaming.

---

## 7. Data model and JSONL examples

### File structure

- **Format:** JSONL (newline-delimited JSON).
- **Line 0:** Header object (not a message).
- **Lines 1..n:** Message objects.
- **Serialization:** `chatData.map(m => JSON.stringify(m)).join('\n')` — no trailing newline required.

### Header record (line 0)

```json
{
  "chat_metadata": {
    "integrity": "550e8400-e29b-41d4-a716-446655440000",
    "note_prompt": "",
    "note_interval": 1,
    "note_position": 1,
    "note_depth": 4,
    "note_role": 0,
    "tainted": true,
    "timedWorldInfo": { "sticky": {}, "cooldown": {} },
    "main_chat": "<parent basename for branches>"
  },
  "user_name": "unused",
  "character_name": "unused"
}
```

Headless create uses `buildHeadlessChatHeader()` (`headless/chats.js:340–358`) with fresh `integrity` UUID and `tainted: true`.

### User message

```json
{
  "name": "User",
  "is_user": true,
  "is_system": false,
  "send_date": "2026-05-20T19:59:05.790Z",
  "mes": "Hello.",
  "extra": { "isSmallSys": false }
}
```

### Assistant message (UI generation)

```json
{
  "name": "Seraphina",
  "is_user": false,
  "is_system": false,
  "send_date": "2026-05-20T19:59:12.000Z",
  "mes": "Hello! How can I help?",
  "gen_started": "2026-05-20T19:59:06.000Z",
  "gen_finished": "2026-05-20T19:59:12.000Z",
  "swipes": ["Hello! How can I help?", "Hi there!"],
  "swipe_id": 0,
  "swipe_info": [
    {
      "send_date": "2026-05-20T19:59:12.000Z",
      "gen_started": "2026-05-20T19:59:06.000Z",
      "gen_finished": "2026-05-20T19:59:12.000Z",
      "extra": { "api": "openai", "model": "gpt-4" }
    }
  ],
  "extra": {
    "api": "openai",
    "model": "gpt-4",
    "reasoning": "",
    "reasoning_duration": null,
    "reasoning_signature": null,
    "token_count": 42
  }
}
```

### System / hidden messages

- `is_system: true` — excluded from text export (`chats.js:653–655`).
- May include `extra.display_text` for display variants.

### Headless assistant message

Built by `buildHeadlessAssistantMessage()` (`headless/chats.js:600–628`):

```json
{
  "extra": { "api": "headless", "model": "gpt-4o-mini" },
  "name": "Seraphina",
  "is_user": false,
  "is_system": false,
  "send_date": "2026-05-20T20:00:00.000Z",
  "mes": "Reply text.",
  "title": "",
  "gen_started": "2026-05-20T19:59:55.000Z",
  "gen_finished": "2026-05-20T20:00:00.000Z",
  "swipes": ["Reply text."],
  "swipe_id": 0,
  "swipe_info": [{ "send_date": "...", "gen_started": "...", "gen_finished": "...", "extra": {} }]
}
```

### Headless API normalized response shape

`normalizeHeadlessMessage()` (`headless/chats.js:72–87`):

```json
{
  "role": "user",
  "name": "User",
  "content": "Hello.",
  "sendDate": "2026-05-20T19:59:05.790Z",
  "raw": { }
}
```

(`raw` included on GET; stripped in write responses.)

### Attachments and images

- Stored in message `extra` (e.g. image URLs, file references) — UI `processImageAttachment()` in `saveReply()`.
- Data Bank files referenced from `public/scripts/chats.js`; vector extension processes attachments separately.

### Group-specific fields

- Same JSONL message shape as 1:1.
- Messages may include `force_avatar`, `extra.gen_id` for member identity (`group-chats.js:600–608`).
- Group metadata (not in JSONL): `members`, `chat_id`, `chats[]`, `activation_strategy`, etc. in `groups/{id}.json`.

---

## 8. Browser-side dependencies

| Data | Storage | Key functions | Persisted server-side? |
|------|---------|---------------|------------------------|
| Message array | Memory `chat[]` | `public/script.js:410` | Yes, via `/api/chats/save` |
| Chat metadata | Memory `chat_metadata` | `script.js:453` | Yes, in JSONL header |
| Active chat filename | `characters[i].chat` | `getCurrentChatId()` `script.js:540–546` | Yes, in character PNG |
| Group state | Memory `groups[]` | `group-chats.js` | `groups/{id}.json` + JSONL |
| Token counts | IndexedDB (`localforage`) | `saveTokenCache()` `tokenizers.js:181–188` | **No** |
| Itemized prompts | IndexedDB `SillyTavern_Prompts` | `itemized-prompts.js:15–57` | **No** |
| Recent / pinned chats | Account storage → `settings.json` | `welcome-screen.js` | **No** (UI convenience) |
| Vector embeddings | Server `{handle}/vectors/...` | `vectors.js:300–310` | Yes (separate from JSONL) |
| Streaming partial text | `streamingProcessor` | `script.js:455` | **No** until `saveReply` + save |
| Save mutex | `isChatSaving` | `script.js:418, 9363–9377` | N/A |
| Reload mutex | `reloadChatMutex` | `script.js:1675–1676` | N/A |

**Implication:** Prompt debugging and token caches are **lost** if browser storage cleared; chat messages survive on server JSONL.

---

## 9. Concurrency and failure analysis

### Scenario matrix

| Scenario | Confirmed behavior | Risk |
|----------|-------------------|------|
| **Two simultaneous `/api/chats/save` (same chat)** | No server lock. Last `tryWriteFileSync` wins. Integrity check may reject stale **second** save if first updated file integrity. | Lost update; or 400 integrity error on stale client |
| **UI save + headless append (same chat)** | Headless skips integrity check | **Silent overwrite** (headless wins if last) |
| **Two headless generates (same chat)** | Serialized by `withHeadlessLock` in one process | Safe locally only |
| **Two headless generates (two processes)** | No distributed lock | Duplicate or lost messages |
| **Two different chats** | Independent files | Low risk; blocking I/O still shared on one disk |
| **Multiple Node processes, same DATA_ROOT** | No coordination | **Data corruption / lost updates** |
| **Multiple containers, shared volume** | Same as above | **Not supported** |
| **Save succeeds, backup fails** | `backupChat` catch logs error (`chats.js:58–60`) | Chat saved; no backup for that save |
| **Generation after HTTP disconnect** | Headless: work continues until LLM completes; save if still in handler. Stream: abort on `req.close` | Partial assistant not saved on stream abort |
| **Client retries same POST** | No idempotency keys | **Duplicate messages** (headless append/generate) |
| **Streaming interrupted** | UI: partial in memory until save; headless: no assistant save | User may see orphan user message (headless) |
| **Server restart mid-generation** | In-flight generation lost; user message may already be on disk | Orphan user message possible |
| **Crash during `tryWriteFileSync`** | `write-file-atomic` | Old file retained (confirmed library behavior; **hypothesis** if OS/fs edge cases) |
| **Rename during active save** | Not guarded | **Hypothesis:** rare corruption or ENOENT |

### Integrity mechanism

- Client assigns `chat_metadata.integrity` on load if missing (`script.js:7606–7608`).
- Server compares incoming slug to on-disk first line before write.
- `force: true` / headless `skipIntegrityCheck: true` bypasses check.

### Retry behaviour

- **No automatic server retry** on write failure.
- UI shows error toastr; user must retry manually.
- `saveChatConditional` waits for prior save via `isChatSaving` (client only).

---

## 10. Scalability bottlenecks

| Bottleneck | Evidence | Severity |
|------------|----------|----------|
| **Synchronous full-file writes** | `tryWriteFileSync` in request path | High under load / large chats |
| **Full read on every headless append** | `readHeadlessChatRaw` | High for long chats |
| **Directory scans for chat list** | `readdir` + per-file `getChatInfo` / full read | Medium with many files |
| **No pagination on message load** | `getChatData` returns entire chat | High for long histories |
| **Unbounded `chat[]` in browser** | All messages in DOM/memory | UI memory |
| **Process-local locks** | `headless/locks.js` | Blocks horizontal scale |
| **Filename-derived identity** | No stable message IDs | Complicates DB migration |
| **Throttled backups** | May lose rapid edit history | Low operational risk |

---

## 11. Tests and coverage gaps

### Existing tests

| File | Coverage |
|------|----------|
| `scripts/headless-smoke-test.ps1` | Manual E2E: create, append, load, generate, stream events |
| `tests/util-pure.test.js` | `isPathUnderParent` (path guard used by chat routes) |
| `tests/util.test.js` | `forwardFetchResponse` (upstream LLM errors, not chat save) |
| `tests/tavern-card-validator.test.js` | Character cards only |
| `tests/sample.e2e.js`, `tests/frontend/Macro*.e2e.js` | No chat persistence |

**CI:** `.github/workflows/pr-checks.yml` runs unit tests only; smoke script not in CI.

### Coverage gaps and proposed tests (not implemented)

1. **`trySaveChat` / `getChatData` round-trip** — header, messages, corrupt line handling.
2. **Integrity check** — mismatch returns 400; `force: true` overwrites.
3. **Headless append + generate** — message count, lock serialization.
4. **Stream completion persistence** — assert assistant on disk after `event: done`.
5. **Concurrent saves** — two parallel `/api/chats/save` with same integrity.
6. **Headless + UI interleaving** — overwrite behaviour.
7. **Backup creation / throttle / rotation** — `backupChat`, `maxTotalChatBackups`.
8. **Import formats** — at least native JSONL + one external format.
9. **Group chat save/load** — `group chats/` + `groups.json` consistency.
10. **Corrupt JSONL** — `getChatInfo` returns `{}`; load behaviour.

---

## 12. Recommended repository boundary

### Options compared

| Option | Description | Pros | Cons |
|--------|-------------|------|------|
| **1. Replace filesystem helpers** | Swap `tryWriteFileSync` / `getChatData` internals | Smallest surface | Leaks FS assumptions (paths, JSONL) |
| **2. Introduce `ChatRepository`** | Abstract load/save/list/append/rename/delete | Clean boundary; shared by UI + headless | Moderate refactor |
| **3. DB repo for headless only** | Headless uses DB; UI stays JSONL | Faster headless MVP | **Two sources of truth**; breaks file parity |
| **4. Unified repo for all routes** | All chat I/O through one module | Single truth; scales horizontally | Largest initial effort |

### Recommendation: **Option 2 — `ChatRepository`**, evolving toward **Option 4**

Implement a `ChatRepository` interface backed initially by **JSONL** (current behaviour), then add PostgreSQL/MongoDB backend without changing route contracts.

**Primary insertion points:**

| Layer | Files |
|-------|-------|
| Repository interface + JSONL adapter | New `src/repositories/chat-repository.js` (or similar) |
| Replace direct calls | `src/endpoints/chats.js` (`trySaveChat`, `getChatData`, `getChatInfo`) |
| Headless | `src/endpoints/headless/chats.js` (replace `readHeadlessChatRaw` + `saveHeadlessChatLines`) |
| Listing | `src/endpoints/characters.js` `/chats`, `chats.js` `/search` |

**Compatibility risks:**

- Import/export expects JSONL files on disk — keep export adapter or dual-write during migration.
- Extensions (vectors) key off `getCurrentChatId()` basename — preserve external chat identity mapping.
- Integrity UUID semantics must be preserved or mapped to DB version columns.

**Migration difficulty:** Medium — headless already centralizes writes; UI is one save endpoint.

**Effect on standard UI:** None if repository returns same JSON shapes to `/api/chats/*`.

**Effect on headless:** Can add true append + versioning in repository without API contract change.

---

## 13. PostgreSQL versus MongoDB

Evaluated against **actual operations in this repo**:

| Requirement | Observed need | PostgreSQL | MongoDB |
|-------------|---------------|------------|---------|
| **Append message** | Headless/UI logically append; today full rewrite | `INSERT` into `messages` table; cheap | `$push` on document; natural fit |
| **Ordering** | Strict chat order by line index | `sequence` / `message_index` column | Array order preserved |
| **Branches / swipes** | Nested `swipes[]`, `swipe_info[]` on message | JSONB column | Native array / subdocuments |
| **Transactions** | User + assistant save in generate | ACID multi-row txn | Multi-doc txn (replica set) |
| **Optimistic concurrency** | `integrity` UUID | `version` column + `WHERE version = $1` | `findOneAndUpdate` with version |
| **Idempotency** | Missing today | Unique `(chat_id, client_request_id)` | Unique index on same |
| **Pagination** | Not implemented; full load today | `LIMIT/OFFSET` or cursor | `slice` / skip/limit |
| **Search** | `/api/chats/search` scans message text | `tsvector` / trigram / pg_trgm | Atlas Search or text index |
| **JSON metadata** | Rich `extra`, `chat_metadata` | JSONB | BSON documents |
| **Horizontal scaling** | Needs shared store + distributed locks | Read replicas; advisory locks or Redis | Sharding; change streams |
| **Backup / recovery** | JSONL files + `backups/` | pg_dump, PITR | mongodump, oplog |
| **Migration from JSONL** | One file = one chat | Bulk import script → chats + messages tables | One doc per chat or per message |

### Recommendation: **PostgreSQL**

**Rationale for this fork:**

1. **Relational invariants** (user → character → chat → ordered messages) map cleanly to FK constraints.
2. **Optimistic concurrency and idempotency** are first-class patterns with row versioning.
3. **Append-heavy workload** is better as row inserts than rewriting large BSON documents (mirrors moving away from full JSONL rewrite).
4. **Search** via `tsvector` matches existing `/api/chats/search` semantics.
5. MongoDB’s document model fits current JSONL shape well, but **large growing arrays** (swipes, long histories) cause document rewrites analogous to today’s bottleneck.

MongoDB remains viable if the team prioritizes schema flexibility and document-shaped migrations with minimal normalization. It is **not required** by this codebase.

---

## 14. Proposed migration stages

1. **Introduce `ChatRepository`** with JSONL backend — delegate `trySaveChat` / `getChatData` / headless read-write (no user-visible change).
2. **Add repository integration tests** — round-trip, integrity, headless append/generate.
3. **Implement PostgreSQL schema** — `chats`, `messages`, `message_swipes` (or JSONB), `chat_metadata` JSONB, `version`.
4. **Dual-write or shadow-read** — compare DB vs JSONL in background (feature flag).
5. **Cut headless to DB** with filesystem export fallback.
6. **Cut `/api/chats/save` and `/get`** to DB; keep JSONL export/import for compatibility.
7. **Migrate vector `collectionId`** to stable chat UUID (optional; map basename during transition).
8. **Deprecate JSONL primary storage** — retain backup/export format only.

---

## 15. Open questions

1. Should headless enable integrity checks (use `skipIntegrityCheck: false`) for UI parity?
2. Should headless update character `chat` field on create (documented gap)?
3. Stable **chat UUID** vs continue filename-based identity for URLs and vector collections?
4. **Message-level IDs** — assign on migration or first DB write?
5. Retention policy for `backups/` when DB has PITR?
6. Multi-user: per-handle DB schema vs row-level `handle` column?
7. Group chats: same repository or separate aggregate root?
8. Are **IndexedDB** itemized prompts in scope for migration or remain client-local?

---

## 16. Evidence appendix

### Core server modules

| Path | Symbols | Lines (approx.) |
|------|---------|-----------------|
| `src/constants.js` | `USER_DIRECTORY_TEMPLATE` | 16–48 |
| `src/users.js` | `getUserDirectories`, `DIRECTORIES_CACHE` | 37–40, 683–696 |
| `src/util.js` | `tryWriteFileSync`, `tryReadFileSync`, `humanizedDateTime`, `readFirstLine` | 539–554, 1491–1558 |
| `src/endpoints/chats.js` | `trySaveChat`, `getChatData`, `getChatInfo`, `backupChat`, routes | 41–468, 470–972 |
| `src/endpoints/characters.js` | `POST /chats` list | 1497–1533 |
| `src/endpoints/groups.js` | `POST /create`, `/edit`, `/delete` | 156–229 |
| `src/endpoints/backups.js` | Chat backup list/download/delete | (imports `getChatInfo`) |
| `src/endpoints/vectors.js` | `getIndex`, `insertVectorItems`, `queryCollection` | 300–414 |
| `src/server-startup.js` | Route mounts | 97–106, 162–164, 188 |

### Headless modules

| Path | Symbols | Lines (approx.) |
|------|---------|-----------------|
| `src/endpoints/headless/index.js` | All `/api/headless/*` routes | 29–695 |
| `src/endpoints/headless/chats.js` | `encodeChatId`, `loadHeadlessChat`, `appendHeadless*`, `createHeadless*` | 21–740 |
| `src/endpoints/headless/locks.js` | `withHeadlessLock`, `getChatLockKey` | 1–47 |
| `src/endpoints/headless/prompt.js` | `buildSimpleHeadlessPrompt` | 85–130 |
| `src/endpoints/headless/generation.js` | `generateOpenAICompatibleChatCompletion*` | 175+, 308+ |
| `src/endpoints/headless/sse.js` | `setupSseHeaders`, `writeSseEvent` | 4–16 |

### Standard UI (client)

| Path | Symbols | Lines (approx.) |
|------|---------|-----------------|
| `public/script.js` | `chat`, `chat_metadata`, `saveChat`, `getChat`, `saveChatConditional`, `saveReply`, `getCurrentChatId` | 410–453, 540–546, 6583+, 7336–7421, 7575–7635, 9352–9378 |
| `public/scripts/group-chats.js` | `saveGroupChat`, `getGroupChat`, `createNewGroupChat` | 623–675, 2139+ |
| `public/scripts/bookmarks.js` | `createNewBookmark`, `branchChat` | 253+ |
| `public/scripts/itemized-prompts.js` | `loadItemizedPrompts`, `saveItemizedPrompts` | 22–57 |
| `public/scripts/tokenizers.js` | `saveTokenCache` | 181–188 |
| `public/scripts/welcome-screen.js` | Recent/pinned chats | 42–177 |
| `public/scripts/extensions/vectors/index.js` | Chat vectorization, `rearrangeChat` | 441–819, 1025–1068 |

### HTTP route summary

**Standard chat routes** (`/api/chats`):

- `POST /save` — save 1:1 chat
- `POST /get` — load 1:1 chat
- `POST /rename` — rename file
- `POST /delete` — delete file
- `POST /export` — export chat
- `POST /import` — import chat
- `POST /search` — list/search chats
- `POST /group/get` — load group chat
- `POST /group/save` — save group chat
- `POST /group/delete` — delete group chat
- `POST /group/import` — import group chat
- `POST /group/info` — group chat metadata

**Related:**

- `POST /api/characters/chats` — list chats for character
- `POST /api/characters/edit` — persist active chat on card
- `POST /api/groups/create|edit|delete`
- `POST /api/backups/chat/*`
- `POST /api/vector/list|insert|query|delete`

**Headless routes** (`/api/headless`):

- `GET /health`
- `GET /provider/status`
- `GET /characters`, `GET /characters/:characterId`
- `GET /characters/:characterId/chats`, `POST /characters/:characterId/chats`
- `GET /chats/:chatId`
- `POST /chats/:chatId/messages`
- `POST /chats/:chatId/debug-prompt`
- `POST /chats/:chatId/generate-dry-run`
- `POST /chats/:chatId/generate`
- `POST /chats/:chatId/generate-stream`

### Tests and docs

| Path | Role |
|------|------|
| `scripts/headless-smoke-test.ps1` | Manual headless E2E |
| `docs/headless/STORAGE_TRACE.md` | Prior storage documentation |
| `docs/headless/FLOW_TRACE.md` | Headless flow trace |
| `HEADLESS.md` | API reference |

### Areas not proven from repository alone

- Exact behaviour of `write-file-atomic` on all Windows filesystems under crash (assumed standard atomic rename).
- Production deployment topology (single vs multi-instance).
- Whether any third-party extensions write chat files outside documented routes (**hypothesis:** possible via extensions API).
- Real-world chat file size distribution and performance limits.

---

*End of audit.*
