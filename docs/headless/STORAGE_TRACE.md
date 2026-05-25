# Storage trace: characters and chats (server-side)

This document describes how SillyTavern **stores, loads, creates, updates, and saves** character cards and chat logs on disk and through existing HTTP APIs. It complements [HEADLESS_PLAN.md](../../HEADLESS_PLAN.md) and [FLOW_TRACE.md](./FLOW_TRACE.md).

**Scope:** Per-user data under `DATA_ROOT`. Group chats are mentioned only where they differ; headless MVP targets 1:1 character chats.

---

## 1. Data root and user directories

### Data root resolution

| Step | Location | Behavior |
|------|----------|----------|
| CLI parse | `server.js` | `CommandLineParser` sets default `dataRoot` to `./data` (local) or `env-paths('SillyTavern').data/data` (global install). |
| Override | `config.yaml` / CLI flags | `dataRoot` can be overridden via config (see `src/command-line.js`). |
| Global | `server.js` | `globalThis.DATA_ROOT = cliArgs.dataRoot` before `import('./src/server-main.js')`. |
| Init | `src/users.js` `initUserStorage(dataRoot)` | Logs path; initializes `node-persist` under `{dataRoot}/_storage`. |

**On-disk layout (conceptual):**

```
{DATA_ROOT}/
  _storage/          # node-persist (user accounts, session-related keys)
  _cache/            # optional character PNG metadata disk cache
  _backups/          # (per-user backups live under user dir - see below)
  default-user/      # default handle when accounts disabled
    settings.json
    characters/
    chats/
    worlds/
    ...
  {other-handle}/    # when enableUserAccounts: true
```

### User handle resolution

| Mode | Config | `request.user` |
|------|--------|----------------|
| Single-user (default) | `enableUserAccounts: false` | `setUserDataMiddleware` always uses `DEFAULT_USER` (`handle: 'default-user'`) - `src/users.js` ~955-964. |
| Multi-user | `enableUserAccounts: true` | Handle from `request.session.handle`; user record from `node-persist` key `user:{handle}`. |

**Middleware chain:** `setUserDataMiddleware` -> `requireLoginMiddleware` (must have `request.user`) - `src/server-main.js`.

### Path helpers

| Function | File | Purpose |
|----------|------|---------|
| **`getUserDirectories(handle)`** | `src/users.js` ~683 | Returns `UserDirectoryList`: absolute paths `{dataRoot}/{handle}/{subdir}` for each key in `USER_DIRECTORY_TEMPLATE`. Cached per handle. |
| **`USER_DIRECTORY_TEMPLATE`** | `src/constants.js` ~16 | Relative subdir names: `characters`, `chats`, `worlds`, `backups`, preset folders, etc. |
| **`getUserDirectoriesList()`** | `src/users.js` | All handles -> all directory lists (migrations, plugins). |
| **`initUserStorage(dataRoot)`** | `src/users.js` ~556 | Sets persist dir; creates default user if no users exist. |

**Example paths** (`handle = default-user`):

- Characters: `{DATA_ROOT}/default-user/characters/`
- Chats: `{DATA_ROOT}/default-user/chats/`
- Settings: `{DATA_ROOT}/default-user/settings.json`

### Path safety and sanitization

| Mechanism | File | Rule |
|-----------|------|------|
| **`sanitize()`** (`sanitize-filename`) | `chats.js`, `characters.js` | Strips unsafe filename characters for chat files and names. |
| **`isPathUnderParent(parent, child)`** | `src/util.js` ~1384 | Ensures resolved child path stays under `directories.chats` (or other parent). Used on save/get/delete/rename/import. |
| **`validateAvatarUrlMiddleware`** | `src/middleware/validateFileName.js` | Rejects `avatar_url` (and similar fields) containing `/`, `\`, `\0`. |
| **`getFileNameValidationFunction(field)`** | same | Same check for arbitrary body fields (e.g. `file_name` on create). |
| **Character delete** | `characters.js` ~1419 | `avatar_url` must equal `sanitize(avatar_url)` or 403. |
| **Atomic write** | `tryWriteFileSync` | `write-file-atomic` - creates parent dirs, writes whole file atomically. |

**Headless rule:** Always resolve paths as  
`path.join(request.user.directories.chats, characterDir, sanitize(fileName + '.jsonl'))`  
and validate with `isPathUnderParent`.

---

## 2. Character storage

### Runtime location

- **Directory:** `request.user.directories.characters`
- **Files:** One **`.png`** per character (image + embedded JSON metadata).
- **Optional cache:** `readCharacterData()` uses in-memory `MemoryLimitedMap` + disk cache under `{DATA_ROOT}/_cache/characters/` (`src/endpoints/characters.js`).

### File format

| Layer | Format |
|-------|--------|
| Image | PNG (resized on write via Jimp; default avatar fallback). |
| Metadata | tEXt chunks: **`ccv3`** (preferred) or **`chara`** - base64-encoded UTF-8 JSON (`src/character-card-parser.js` `read` / `write`). |
| Spec | Tavern Card V2 (`spec: chara_card_v2`, `spec_version: 2.0`) with `data.*` fields; V1 fields mirrored on root object via `readFromV2()`. |

**Extract / embed:**

| Function | File |
|----------|------|
| `read(buffer)` | `character-card-parser.js` |
| `write(image, data)` | `character-card-parser.js` |
| `readCharacterData(path)` | `characters.js` (cached) |
| `writeCharacterData(input, jsonString, outputBaseName, request)` | `characters.js` -> `{outputBaseName}.png` |

### Character identity: names vs filenames

| Concept | Field / rule |
|---------|----------------|
| **Avatar filename (server ID)** | `avatar` / `avatar_url` - e.g. `MyChar.png`. This is the stable **storage key**. |
| **Internal directory name** | `path.parse(avatar).name` - used for **`chats/{internalName}/`** (no `.png`). |
| **Display name** | `name` / `data.name` - can differ from filename. |
| **Active chat basename** | `character.chat` - string **without** `.jsonl`, e.g. `Seraphina - 2024-5-24@12h30m00s000ms`. |

**Can they differ?**

- **Yes.** On create, `internalName = file_name || getPngName(ch_name, directories)` (`/api/characters/create`). `getPngName` sanitizes and deduplicates the PNG basename.
- **Rename character** (`/api/characters/rename`): updates `data.name`, writes new PNG, **copies chat folder** from `oldInternalName` -> `newInternalName`, deletes old PNG.
- **UI character index** `this_chid` is an **array index** in the browser only - not persisted on the server.

**Server "character ID" for headless:** Use **`avatar_url`** (with `.png`) or a normalized **`characterId` = basename without extension** - must match chat subdirectory name.

### Normalized fields (after `processCharacter` / `getCharaCardV2`)

| Field | Location | Notes |
|-------|----------|-------|
| `name` | root + `data.name` | Display name |
| `description` | root + `data.description` | |
| `personality` | root + `data.personality` | |
| `scenario` | root + `data.scenario` | |
| `first_mes` | root + `data.first_mes` | Greeting; not auto-inserted by server |
| `mes_example` | root + `data.mes_example` | Example dialogue block for prompts |
| `creator_notes` | `data.creator_notes` (+ legacy `creatorcomment`) | |
| `tags` | root + `data.tags` | Array |
| `data.system_prompt` | `data` | Overrides main prompt (UI) |
| `data.post_history_instructions` | `data` | Jailbreak / PHI override |
| `data.alternate_greetings` | `data` | Extra greeting swipes |
| `data.extensions.*` | `data.extensions` | e.g. `world`, `depth_prompt`, `fav`, `talkativeness` |
| `chat` | root | Active chat file basename (no extension) |
| `avatar` | set by server | Filename e.g. `Foo.png` |
| `json_data` | full card JSON string | Raw embedded JSON (full GET) |
| `create_date`, `date_added`, `date_last_chat`, `chat_size` | server-computed | |

Shallow list (`POST /api/characters/all` with `performance.lazyLoadCharacters`): `toShallow()` - subset via `src/endpoints/characters.js` ~370.

### HTTP routes (`src/endpoints/characters.js`)

| Method | Path | Handler summary |
|--------|------|-----------------|
| POST | `/api/characters/all` | List: readdir `*.png` -> `processCharacter(..., { shallow })`. |
| POST | `/api/characters/get` | Body: `avatar_url` -> full `processCharacter(..., { shallow: false })`. |
| POST | `/api/characters/chats` | List chat files for character; optional `simple`, `metadata`. |
| POST | `/api/characters/create` | `charaFormatData` -> write PNG; mkdir `chats/{internalName}`. |
| POST | `/api/characters/edit` | Full card rewrite; optional new image upload. Sets `chat`, `create_date`. |
| POST | `/api/characters/edit-attribute` | Patch single field on card JSON. |
| POST | `/api/characters/edit-avatar` | Replace image only. |
| POST | `/api/characters/merge-attributes` | Bulk merge with `__@@UNSET@@__` sentinel. |
| POST | `/api/characters/rename` | New PNG + move chats folder. |
| POST | `/api/characters/delete` | Unlink PNG; optional `delete_chats` -> rm chat dir. |
| POST | `/api/characters/import` | yaml/json/png/charx/byaf. |
| POST | `/api/characters/duplicate` | Copy PNG + chats. |
| POST | `/api/characters/export` | Download card. |

**Static file access:** `users.js` router serves `/characters/*` from user characters dir (authenticated).

### Key server functions (not all exported)

| Function | Exported? | Role |
|----------|-----------|------|
| `processCharacter` | No | Load PNG -> parsed character object |
| `readCharacterData` | No | PNG -> JSON string |
| `writeCharacterData` | No | JSON -> PNG |
| `charaFormatData` | No | Form/API body -> card object |
| `getCharaCardV2` / `readFromV2` | No | V2 normalization |

**Headless:** Export `processCharacter` or add thin wrapper in `src/endpoints/headless/`.

---

## 3. Chat storage

### Runtime location

```
{DATA_ROOT}/{handle}/chats/{characterInternalName}/{chatFileName}.jsonl
```

- **`characterInternalName`:** `avatar_url` with `.png` removed (must match character PNG basename).
- **`chatFileName`:** Sanitized name; API usually passes basename **without** `.jsonl`; server appends `.jsonl`.

### Chat folder creation

| Trigger | Who creates dir |
|---------|-----------------|
| `POST /api/characters/create` | Server `fs.mkdirSync(chatsPath)` |
| `POST /api/chats/get` | Server `fs.mkdirSync` if missing; returns `{}` (no file yet) |
| `POST /api/chats/save` | `tryWriteFileSync` creates parent dirs |
| UI `doNewChat()` | Sets `characters[].chat` to new name; first `saveChat` creates file |

**There is no dedicated "create chat" API.** New chat = new filename + save array + update `character.chat` via `/api/characters/edit` (UI uses `saveCharacterDebounced`).

### Chat filename creation (UI convention)

- Pattern: `` `${name2} - ${humanizedDateTime()}` `` - `public/script.js` `doNewChat()` (~10581).
- `humanizedDateTime()` - `src/util.js` ~539 -> `YYYY-M-D@HhMmSsSsssms`.
- Stored in **`characters[this_chid].chat`** (no extension).

### File format: JSONL

- **One JSON object per line** (no trailing comma between lines; joined with `\n`).
- **Line 0:** Header object (chat metadata).
- **Lines 1..n:** Messages in order.

**Write implementation:**

```javascript
// src/endpoints/chats.js trySaveChat
const jsonlData = chatData?.map(m => JSON.stringify(m)).join('\n');
tryWriteFileSync(filePath, jsonlData);  // write-file-atomic
```

**Read implementation:**

```javascript
// getChatData - split by \n, tryParse each line
```

### HTTP routes (`src/endpoints/chats.js`)

| Method | Path | Role |
|--------|------|------|
| POST | `/api/chats/save` | **Full overwrite** of chat file (see section 6). |
| POST | `/api/chats/get` | Load all lines -> array (empty `{}` if no file). |
| POST | `/api/chats/rename` | Copy + unlink `.jsonl` in character or group folder. |
| POST | `/api/chats/delete` | Delete one `.jsonl`. |
| POST | `/api/chats/export` | jsonl or text export. |
| POST | `/api/chats/import` | Import external formats into new file(s). |
| POST | `/api/chats/search` | Search message content. |
| POST | `/api/chats/recent` | Cross-character recent chats. |
| POST | `/api/chats/group/*` | Group chat JSONL under `group chats/`. |

**List chats for character:** `POST /api/characters/chats` with `{ avatar_url }` - uses `getChatInfo()` per file.

### UI save contract (`/api/chats/save`)

**Client:** `saveChat()` - `public/script.js` ~7336

```json
{
  "ch_name": "<character display name>",
  "file_name": "<basename without .jsonl>",
  "avatar_url": "<Character.png>",
  "chat": [ { "chat_metadata": { ... } }, { ...message }, ... ],
  "force": false
}
```

**Server:** `router.post('/save')` ~470

1. `cardName = avatar_url.replace('.png', '')`
2. `chatFilePath = join(directories.chats, cardName, sanitize(file_name + '.jsonl'))`
3. `isPathUnderParent(chats, chatFilePath)`
4. `trySaveChat(chatData, chatFilePath, request.body.force, handle, cardName, backupsDir)`

### Core server functions

| Function | Export | Role |
|----------|--------|------|
| **`trySaveChat`** | Yes | Serialize array -> JSONL, integrity check, atomic write, throttled backup |
| **`getChatData`** | Yes | Read file -> parsed array (or `[]`) |
| **`getChatInfo`** | Yes | Metadata for chat list (last message, size, optional search) |
| `checkChatIntegrity` | No | Compare header `chat_metadata.integrity` with on-disk first line |
| `backupChat` | No | Throttled copy to `directories.backups` |

---

## 4. Message object structure

Types: `public/global.d.ts` - `ChatMessage`, `ChatHeader`, `ChatMetadata`, `ChatMessageExtra`.

### Header (line 0)

| Field | Type | Required | Set by | Headless |
|-------|------|----------|--------|----------|
| `chat_metadata` | object | Yes (recommended) | Frontend | Yes - include on every save |
| `user_name` | `'unused'` | Legacy | Frontend | Use `'unused'` |
| `character_name` | `'unused'` | Legacy | Frontend | Use `'unused'` |

**`chat_metadata` fields (common):**

| Field | Type | Set by | Headless |
|-------|------|--------|----------|
| `integrity` | string (UUID) | Frontend on load (`uuidv4`) | Recommended for integrity feature |
| `tainted` | boolean | Frontend when chat edited | Optional |
| `variables` | `Record<string, string>` | Variables extension / slash | Optional MVP skip |
| `attachments` | array | Data Bank (chat-level files) | Optional MVP skip |
| `scenario`, `persona` | string | Optional overrides | Optional |
| `[key: string]` | any | Extensions | Optional |

### Message lines (line 1+)

| Field | Type | Required | Set by | Headless notes |
|-------|------|----------|--------|----------------|
| `name` | string | Yes | FE | User name or character name |
| `mes` | string | Yes | FE | Message body |
| `is_user` | boolean | Yes | FE | `true` user, `false` assistant |
| `is_system` | boolean | No | FE | System/narrator/hidden prompts |
| `send_date` | string \| number \| Date | Recommended | FE | ISO timestamp typical |
| `title` | string | No | FE / API | Some APIs return title |
| `gen_started` | timestamp | No | FE on generation | Assistant messages |
| `gen_finished` | timestamp | No | FE on generation | Assistant messages |
| `force_avatar` | string | No | FE | URL override for display |
| `original_avatar` | string | No | FE | Group chats |
| `swipe_id` | number | No | FE | Active swipe index (0-based) |
| `swipes` | string[] | No | FE | Alternate full texts |
| `swipe_info` | object[] | No | FE | Per-swipe metadata mirror |
| `extra` | object | No | FE | See below |

**`extra` (common):**

| Field | Set by | Headless MVP |
|-------|--------|--------------|
| `api`, `model` | FE after generation | Optional but useful |
| `bias` | FE user messages | If using prompt bias |
| `token_count` | FE | Optional |
| `reasoning`, `reasoning_duration`, `reasoning_signature` | FE (`reasoning.js`) | If using reasoning models |
| `media[]` | FE (images, video URLs) | Skip unless multimodal |
| `files[]` | FE attachments | Skip |
| `tool_invocations` | FE tool calling | Skip |
| `display_text` | FE | Export/display only |
| `type` | FE | e.g. narrator |
| `[IGNORE_SYMBOL]` | FE | Hide from prompt |

**`variables`:** Not per-message; stored under **`chat_metadata.variables`** (`public/scripts/variables.js`).

---

## 5. First message / new chat behavior

### UI flow (no server helper)

1. **`doNewChat()`** - `script.js` ~10558: clear chat, set `characters[this_chid].chat = \`${name2} - ${humanizedDateTime()}\``.
2. **`getChat()`** - `POST /api/chats/get` -> empty -> `chat = []`.
3. **`getChatResult()`** - if `chat.length === 0`, **`getFirstMessage()`** (~7651):
   - Builds **assistant** message from `characters[this_chid].first_mes` (regex-processed).
   - Optional **`data.alternate_greetings`** -> `swipes[]` / `swipe_id: 0`.
4. **`saveChatConditional()`** - persists header + first message.

**Server:** Does not insert `first_mes`. Empty get returns `{}`; first save creates the file.

### Headless reproduction

1. `POST` create chat (headless): pick `file_name` (or auto `humanizedDateTime` pattern).
2. Build messages array:
   - `[{ chat_metadata: { integrity: uuid }, user_name: 'unused', character_name: 'unused' }]`
   - `[{ name, is_user: false, mes: first_mes, send_date, extra: {}, swipes? }]`
3. `trySaveChat(messages, path, ...)`.
4. `POST /api/characters/edit-attribute` or edit with `{ field: 'chat', value: file_name }` (and ensure `ch_name` valid).

Read `first_mes` from `processCharacter` -> `first_mes` or `data.first_mes`.

---

## 6. Saving behavior

### Full overwrite (not append)

`/api/chats/save` always receives the **entire** `chat` array and replaces the file contents. There is no append-line API.

### Atomic write

- `tryWriteFileSync` -> **`write-file-atomic`** (`sync`).
- Creates parent directory if missing.

### Integrity check

- Config: `backups.chat.checkIntegrity` (default true).
- On save, if `chatData[0].chat_metadata.integrity` is set and file exists, **`checkChatIntegrity`** reads first line of existing file and compares UUID.
- Mismatch -> `IntegrityMismatchError` -> HTTP **400** `{ error: 'integrity' }`.
- Client may retry with `force: true` (UI prompts for `OVERWRITE`).

### Backups

- Config: `backups.chat.enabled`, `throttleInterval` (default 10s), `maxTotalChatBackups`.
- After successful write, **`getBackupFunction(handle)`** (lodash `throttle`) writes  
  `{backups}/chat_{sanitizedName}_{timestamp}.jsonl`.
- Backup name sanitizes chat name to alphanumeric + underscore.

### Errors

| Status | Body | Cause |
|--------|------|-------|
| 400 | `{ error: 'integrity' }` | Integrity slug mismatch |
| 400 | `{ error: '...' }` | `chat` not array |
| 400 | (empty) | Path traversal / bad `avatar_url` |
| 500 | `{ error: '...' }` | Other exceptions |

Success: `{ ok: true }`.

### Concurrent saves

- **Server:** No file locking. Last `trySaveChat` wins.
- **Browser:** `isChatSaving` mutex + `waitUntilCondition` in `saveChatConditional()` (~9352) - **frontend only**.
- Headless should implement its own per-chat lock or serialize writes per `chatId`.

### Chat metadata updates

- Metadata only changes when client sends updated `chat[0]` on save.
- Server does not merge metadata; full array replacement.

---

## 7. Swipes and regeneration storage

### Representation

- **One chat row** per logical assistant turn.
- Alternatives live in **`swipes[]`** on the same message.
- **`swipe_id`** selects which element of `swipes` is canonical; **`mes`** should match `swipes[swipe_id]`.
- **`swipe_info[swipe_id]`** stores `send_date`, `gen_started`, `gen_finished`, `extra` snapshot per swipe.

### Regenerate (UI)

- `Generate('regenerate')` may remove last assistant message, then generate again.
- `saveReply({ type: 'swipe' })` appends new swipe or replaces current index (`script.js` ~6612).

### Minimum for headless regenerate (later)

1. Load chat via `getChatData`.
2. Pop or mark last assistant message (same as UI policy).
3. After generation, either:
   - **New message** (`type: normal`), or
   - **Swipe** - increment `swipes`, set `swipe_id`, update `mes` and `swipe_info`.
4. `trySaveChat` full array.

Fields to set on new swipe: `mes`, `swipes`, `swipe_id`, `swipe_info`, `gen_*`, `extra.api` / `extra.model`.

---

## 8. Attachments / extra metadata

| Feature | Storage | MVP |
|---------|---------|-----|
| Message images / video | `extra.media[]` (URL, type, title) | Ignore |
| Legacy image fields | `extra.image`, `extra.video`, `image_swipes` | Ignore |
| File uploads | `extra.files[]` | Ignore |
| Chat-level Data Bank | `chat_metadata.attachments` | Ignore |
| Character attachments | `settings` / extension_settings | Ignore |
| Expressions / TTS | UI + extensions | Ignore |
| Tool calls | `extra.tool_invocations` | Ignore |
| Reasoning | `extra.reasoning`, `reasoning_signature` | Optional |
| Display-only | `extra.display_text` | Ignore |

**Safe MVP message:** `{ name, is_user, mes, send_date, extra: {} }`.

---

## 9. Reuse assessment for headless mode

| Feature | Existing function / route | Directly reusable? | Needs wrapper? | Browser-only? | Notes |
|---------|---------------------------|--------------------|----------------|---------------|-------|
| List characters | `POST /api/characters/all`, `processCharacter` | Partial | Yes | List logic server-side; shallow flag | Export `processCharacter` |
| Load character | `POST /api/characters/get` | Partial | Yes | | Via `readCharacterData` + parse |
| List chats | `POST /api/characters/chats` | Yes | Optional | | `getChatInfo` |
| Load chat | `getChatData`, `POST /api/chats/get` | Yes | Optional | | |
| Create chat | - | No | Yes | Yes (orchestration) | mkdir + save + edit `chat` field |
| Save user message | `trySaveChat` | Yes | Yes | FE builds array | Append in headless service |
| Save assistant message | `trySaveChat` | Yes | Yes | FE builds array | Same |
| Save swipes | `trySaveChat` | Yes | Yes | FE logic | Include swipe fields |
| Normalize chat ID | - | No | Yes | | Map `characterId` + `file_name` |
| Path safety | `isPathUnderParent`, `sanitize` | Yes | No | | Always validate |
| Import character | `POST /api/characters/import` | Yes | Optional | | |
| Delete chat | `POST /api/chats/delete` | Yes | Optional | | |
| Rename chat | `POST /api/chats/rename` | Yes | Optional | | |
| First message | `getFirstMessage` | No | Yes | Yes | Reimplement from card fields |
| Integrity | `checkChatIntegrity` | Yes | No | | Pass `force` to skip |
| User resolve | `getUserDirectories`, middleware | Yes | No | | Session or API key |

---

## 10. Recommended Headless Storage API Design

### External `chatId` format

**Recommended:** opaque or structured internal ID, not raw filesystem paths exposed without validation.

**Option A (structured, debuggable):**

```
{characterId}:{fileBasename}
```

- `characterId` = PNG basename without `.png` (must match `chats/` subfolder).
- `fileBasename` = chat filename without `.jsonl`, URL-encoded if needed.

**Option B (opaque):** UUID mapped in a small headless index file - more work; only needed if hiding filenames matters.

**Expose filenames?**

- **Yes, internally** - they are the real keys SillyTavern uses (`character.chat`, `save` body `file_name`).
- **API shape:** Return `id`, `fileName`, and `characterId` in list responses so clients can round-trip; document that `fileName` must not contain path separators (enforced by sanitize).

### Mapping

```
characterId  ->  directories.characters/{characterId}.png
            ->  directories.chats/{characterId}/
chatId       ->  join(chats/{characterId}, sanitize(basename) + '.jsonl')
```

Validate: character PNG exists; `isPathUnderParent` on every chat path.

### `POST /api/headless/characters/:characterId/chats`

1. Resolve `characterId` -> `avatar_url = characterId + '.png'`.
2. Verify PNG exists (`processCharacter` or `fs.existsSync`).
3. Choose `file_name`: body `title` or `` `${character.name} - ${humanizedDateTime()}` ``.
4. Build initial array: header + optional `first_mes` assistant message (from card).
5. `trySaveChat` to new path.
6. Update card `chat` field via read-modify-write PNG (`readCharacterData` / `writeCharacterData`) or `edit-attribute` logic.
7. Return `{ chatId, fileName, characterId }`.

### `POST /api/headless/chats/:chatId/messages`

**Prefer single orchestration endpoint** over separate user/assistant routes for MVP:

- `POST .../messages` with `{ role: 'user'|'assistant', content, ... }`:
  1. Parse `chatId` -> characterId + fileBasename.
  2. `getChatData(path)`.
  3. Push message object (user or assistant shape).
  4. `trySaveChat` full array.
  5. Return updated message index / count.

**Or** split:

- `POST .../user-message` - append user, save (mirrors `sendMessageAsUser`).
- `POST .../assistant-message` - append assistant after generate (mirrors `saveReply` normal).

### Reuse existing functions

| Operation | Reuse |
|-----------|--------|
| Paths | `getUserDirectories(request.user.profile.handle)` |
| Load character | `readCharacterData` + `getCharaCardV2` or export `processCharacter` |
| Load chat | `getChatData` |
| Save chat | `trySaveChat` |
| List chats | `getChatInfo` loop or call logic from `characters/chats` route |
| Sanitize | `sanitize`, `isPathUnderParent`, `validateAvatarUrlMiddleware` patterns |
| Timestamps | `humanizedDateTime`, `generateTimestamp` |

### New helpers (suggested `src/endpoints/headless/storage.js`)

| Helper | Purpose |
|--------|---------|
| `resolveCharacterId(characterId, directories)` | Validate PNG exists; return `avatar_url`, paths |
| `resolveChatPath(characterId, chatBasename, directories)` | Full `.jsonl` path + `isPathUnderParent` |
| `parseChatId(chatId)` / `formatChatId(characterId, basename)` | Stable external ID |
| `buildChatHeader(metadata?)` | Default header + optional `integrity` UUID |
| `buildUserMessage(name, text, extra?)` | User message object |
| `buildAssistantMessage(name, text, extra?)` | Assistant + default swipe arrays |
| `buildFirstMessageFromCard(character)` | `first_mes` + alternate greetings |
| `appendMessage(chatArray, message)` | Immutability-friendly append |
| `setActiveChatOnCharacter(avatarUrl, chatBasename, request)` | Patch PNG `chat` field |
| `withChatLock(chatId, fn)` | Serialize concurrent saves (headless-only) |

---

## 11. Ready for Phase 1 Implementation

Checklist before coding headless storage + mount:

- [ ] **Mount router:** `app.use('/api/headless', headlessRouter)` in `src/server-startup.js` after auth middleware (same as other private APIs).
- [ ] **Resolve user:** Rely on `request.user` from `setUserDataMiddleware` + `requireLoginMiddleware`; optional API-key middleware for automation (document session cookie vs key).
- [ ] **Normalize character IDs:** Document rule: basename of PNG, no `.png`, no `/` or `\`; reject if `sanitize(characterId) !== characterId` or use `getPngName` rules.
- [ ] **Safely load character:** `path.join(directories.characters, characterId + '.png')`; `processCharacter` or `readCharacterData`; 404 if missing.
- [ ] **Safely load chat:** `resolveChatPath` + `getChatData`; distinguish empty file vs missing (get returns `[]` vs `{}` - align headless on `[]` with header-only).
- [ ] **Safely save chat:** Always `trySaveChat` with full array; `isPathUnderParent`; handle `integrity` / `force` policy for headless (document: headless may set `force: true` or generate integrity UUID on create).
- [ ] **Create first message:** Implement `buildFirstMessageFromCard` from `first_mes` / `alternate_greetings` (port logic from `getFirstMessage()`).
- [ ] **Create chat workflow:** mkdir if needed, save JSONL, update character `chat` on PNG.
- [ ] **Concurrent save policy:** Per-`chatId` mutex in headless layer.
- [ ] **Cross-links:** HEADLESS_PLAN + FLOW_TRACE + this doc linked from headless router README / `HEADLESS.md` when written.

---

## Related documents

- [HEADLESS_PLAN.md](../../HEADLESS_PLAN.md) - architecture and phased rollout
- [FLOW_TRACE.md](./FLOW_TRACE.md) - UI send -> generate -> save message flow
