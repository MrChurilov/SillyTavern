# Chat Storage Abstraction

Pluggable chat persistence for SillyTavern. **Exactly one storage provider is active at runtime.** There is no coordinator, mirror, read fallback, dual-write, or outbox layer.

## Runtime model

```text
HTTP routes  →  getChatStore()  →  ChatStore (single instance)  →  configured driver
```

- **Default provider:** `jsonl` (filesystem JSONL under each user directory).
- **Provider selection:** `chatStorage.driver` in config (legacy alias `chatStorage.primary` accepted during transition). Unknown drivers fail at startup in `initChatStorage()`.
- **Route integration:** new and migrated routes should call `getChatStore()` rather than reading or writing chat files directly.

Startup registers drivers in `ChatStoreRegistry` and selects one via `selectActiveChatStore()` (`src/chat-storage/index.js`, invoked from `src/server-main.js`).

## JSONL driver (current)

The JSONL provider preserves existing behavior:

- **Paths:** `{handle}/chats/{character}/` and `{handle}/group chats/`
- **Format:** line 0 metadata header, ordered message lines (`.jsonl`)
- **Integrity:** `chat_metadata.integrity` slug checks; `force: true` skips the check
- **Backups:** throttled copies under `{handle}/backups/`
- **Import/export:** JSONL import and export remain the interchange format

### JSONL limitations

- **Full-file rewrite** on `saveSnapshot` and `appendMessages` (read-modify-write over the entire file)
- **Synchronous blocking I/O** on writes
- **Not intended for horizontal production scaling** across multiple Node processes sharing one directory

`integrityToken` on `ChatSnapshot` maps to `chat_metadata.integrity`; `version` is always `null` on JSONL (no optimistic concurrency).

## PostgreSQL status

PostgreSQL foundation (schema, migrations, JSONL import) plus `PostgresChatStore` is implemented under `src/chat-storage/postgres/` and `src/chat-storage/providers/postgres-chat-store.js`. See [`docs/chat-storage-postgres.md`](./chat-storage-postgres.md).

`postgres` runtime activation is currently deferred. `jsonl` remains the default and only active runtime driver in this branch.

Exactly one provider is active at runtime:

- `chatStorage.driver: jsonl` → JSONL only

There is still no dual-write, no runtime fallback, and no automatic migration.

Switching storage will happen through an **explicit JSONL-to-PostgreSQL migration** (export → import → verify → config change), **not** dual-write or runtime fallback.

**Import/export compatibility with JSONL must remain available** after PostgreSQL is introduced so chats can be moved between backends and archived.

### Example migration workflow

1. Stop chat writes or put the service into maintenance mode.
2. Back up the JSONL data directory.
3. Apply PostgreSQL migrations: `npm run chat-storage:migrate`
4. Run dry-run import: `npm run chat-storage:import-jsonl -- --dry-run --data-root <path> --handle <handle>`
5. Review the generated report.
6. Run apply import: `npm run chat-storage:import-jsonl -- --apply ...`
7. Verify counts and checksums in PostgreSQL.
8. Keep JSONL as the active provider until remaining standard `/api/chats/*` routes are migrated to `ChatStore`.

Do not delete JSONL after import.

## Configuration

```yaml
chatStorage:
  driver: jsonl
```

Optional PostgreSQL:

```yaml
chatStorage:
  driver: postgres
  postgres:
    connectionString: ${DATABASE_URL}
    pool:
      max: 10
      connectionTimeoutMillis: 10000
      idleTimeoutMillis: 30000
```

`DATABASE_URL` is also accepted directly. See [`docs/chat-storage-postgres.md`](./chat-storage-postgres.md).

### PostgreSQL runtime behavior (deferred)

Selecting `chatStorage.driver=postgres` fails startup with a safe deferred-activation error in this branch because real-database activation gates are not yet satisfied in this environment.

### JSONL startup behavior

When `chatStorage.driver` is absent or `jsonl`, startup:

- instantiates JSONL only;
- does not require PostgreSQL configuration;
- does not create a PostgreSQL pool;
- does not run migration preflight.

## Error handling

| Condition | Error |
|-----------|-------|
| Missing chat | `ChatNotFoundError` |
| Invalid ref / path | `ChatValidationError` |
| Integrity conflict | `ChatConflictError` |
| Disk / I/O failure | `ChatStorageUnavailableError` |

`POST /api/chats/group/get`: `ChatNotFoundError` → HTTP 200 with `[]`; all other errors are logged and return HTTP 500.

## Key modules

| Module | Role |
|--------|------|
| `src/chat-storage/chat-store.js` | `ChatStore` contract, `ChatRef`, `ChatSnapshot` |
| `src/chat-storage/providers/jsonl-chat-store.js` | JSONL driver |
| `src/chat-storage/providers/jsonl-persistence.js` | Serialize/parse, integrity, backups |
| `src/chat-storage/providers/jsonl-fs-errors.js` | Filesystem error normalization |
| `src/chat-storage/chat-store-registry.js` | Driver registration |
| `src/chat-storage/chat-storage-config.js` | Config parsing |
| `src/chat-storage/route-error-policy.js` | Group-chat HTTP error mapping |
| `src/chat-storage/index.js` | `initChatStorage()`, `getChatStore()` |

## Integration status

### Migrated to `getChatStore()`

| Route | Operation |
|-------|-----------|
| `POST /api/chats/group/get` | `getChat()` |
| `POST /api/chats/group/save` | `saveSnapshot()` |
| `GET /api/headless/characters/:characterId/chats` | `listChats()` |
| `POST /api/headless/characters/:characterId/chats` | `createChat(initialMessages)` |
| `GET /api/headless/chats/:chatId` | `getChat()` |
| `POST /api/headless/chats/:chatId/messages` | `appendMessages()` |
| `POST /api/headless/chats/:chatId/generate` | `appendMessages()` (user + assistant) |
| `POST /api/headless/chats/:chatId/generate-stream` | `appendMessages()` (user + assistant) |
| `POST /api/headless/chats/:chatId/debug-prompt` | `getChat()` (read-only) |
| `POST /api/headless/chats/:chatId/generate-dry-run` | `getChat()` (read-only) |

### Headless orchestration

Headless chat persistence now routes all read/write operations through `getChatStore()`. External `chatId` encoding is unchanged; decoded IDs are mapped to logical `ChatRef` values (`handle`, character `scopeId`, chat basename).

**Process-local locks** in `src/endpoints/headless/locks.js` remain in the orchestration layer to serialize per-chat operations within one Node.js process. They are not distributed locks and do not make JSONL safe for horizontal scaling across replicas.

**JSONL remains the active provider.** Switching to PostgreSQL later requires only a new `ChatStore` implementation and an explicit migration; headless HTTP routes do not need to change.

### Remaining legacy JSONL-only routes (non-ChatStore)

**`src/endpoints/chats.js`**

| Route | Legacy mechanism |
|-------|------------------|
| `POST /api/chats/save` | `trySaveChat` |
| `POST /api/chats/get` | `getChatData` |
| `POST /api/chats/rename` | `fs.copyFileSync` / `fs.unlinkSync` |
| `POST /api/chats/delete` | `tryDeleteFile` |
| `POST /api/chats/export` | direct file read |
| `POST /api/chats/import` | direct file write |
| `POST /api/chats/search` | `getChatInfo` |
| `POST /api/chats/recent` | `getChatInfo` |
| `POST /api/chats/group/info` | `getChatInfo` |
| `POST /api/chats/group/delete` | `tryDeleteFile` |
| `POST /api/chats/group/import` | direct file write |

**Other files**

| Location | Mechanism |
|----------|-----------|
| `src/endpoints/characters.js` | `POST /api/characters/chats` → `getChatInfo` |
| `src/endpoints/backups.js` | backup browser → `getChatInfo` |
| `src/endpoints/data-maid.js` | directory scans for loose `.jsonl` files |

Legacy helpers `trySaveChat`, `getChatData`, and `getChatInfo` remain exported from `src/chat-storage/index.js` for gradual migration.

These routes continue to read JSONL directly for legacy/non-primary flows (for example backup browsing and loose-file maintenance), but primary chat content for standard/group/headless routes now uses `getChatStore()`.

## Tests

```bash
npm run test:unit --prefix tests -- chat-storage.test.js --runInBand
npm run test:unit --prefix tests -- headless-chat-storage.test.js --runInBand
npm run test:unit --prefix tests -- jsonl-postgres-import.test.js --runInBand
TEST_DATABASE_URL=postgres://... npm run test:unit --prefix tests -- postgres-chat-storage.integration.test.js --runInBand
npm run test:unit --prefix tests -- postgres-chat-store.test.js --runInBand
```

## Related documents

- [`docs/chat-storage-audit.md`](./chat-storage-audit.md)
- [`docs/chat-storage-postgres.md`](./chat-storage-postgres.md)
- [`docs/headless/STORAGE_TRACE.md`](./headless/STORAGE_TRACE.md)
