# PostgreSQL Chat Storage Foundation

PostgreSQL persistence now includes a production-oriented `PostgresChatStore` implementation, but the running application still uses `chatStorage.driver = jsonl` by default. **Runtime registration in `initChatStorage()` is deferred** until standard and group route integration tests pass against a live database (`TEST_DATABASE_URL`). Migration scripts, the JSONL importer, and provider unit/contract tests remain available without `DATABASE_URL` at normal server startup.

## Configuration

Set a PostgreSQL connection URL:

```bash
export DATABASE_URL="postgres://user:password@localhost:5432/sillytavern"
```

Optional pool settings (config or `SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_*` env aliases):

```yaml
chatStorage:
  postgres:
    connectionString: ${DATABASE_URL}
    pool:
      max: 10
      connectionTimeoutMillis: 10000
      idleTimeoutMillis: 30000
```

Connection strings and passwords are never printed by migration or import tooling.

Integration tests use a separate isolated database:

```bash
export TEST_DATABASE_URL="postgres://user:password@localhost:5432/sillytavern_test"
```

Do not point `TEST_DATABASE_URL` at production data.

## Schema

### `chat_sessions`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | `gen_random_uuid()` via `pgcrypto` |
| `owner_handle` | TEXT | User handle (`default-user`, …) |
| `scope` | TEXT | `character` or `group` |
| `scope_id` | TEXT | Character folder name or resolved group id |
| `external_chat_id` | TEXT | JSONL basename without `.jsonl` |
| `metadata` | JSONB | Complete line-zero header object |
| `integrity_token` | TEXT | `chat_metadata.integrity` when present |
| `version` | BIGINT | Optimistic concurrency counter (starts at 1) |
| `source_driver` | TEXT | `jsonl` for imports |
| `source_key` | TEXT | Deterministic import identity |
| `source_checksum` | TEXT | SHA-256 of source JSONL file |
| `created_at` / `updated_at` | TIMESTAMPTZ | Row timestamps |
| `deleted_at` | TIMESTAMPTZ | Soft delete (reserved) |

**Constraints**

- `UNIQUE (owner_handle, scope, scope_id, external_chat_id)` — logical chat identity
- `UNIQUE (source_key) WHERE source_key IS NOT NULL` — one imported source per key

**Indexes**

- `(owner_handle, scope)`
- `(owner_handle, updated_at DESC)`
- `(owner_handle, scope, scope_id)`

Public chat identity is **not** derived from the UUID primary key.

### `chat_messages`

| Column | Type | Notes |
|--------|------|-------|
| `id` | UUID PK | |
| `chat_id` | UUID FK | `ON DELETE CASCADE` |
| `sequence` | BIGINT | 0-based order after header |
| `role`, `name`, `content` | TEXT | Derived query columns |
| `is_user`, `is_system` | BOOLEAN | Derived |
| `send_date` | TIMESTAMPTZ | Parsed from `send_date` |
| `raw_payload` | JSONB | Full original message object |
| `idempotency_key` | TEXT | Optional |
| `created_at` / `updated_at` | TIMESTAMPTZ | |

**Constraints**

- `UNIQUE (chat_id, sequence)`
- `UNIQUE (chat_id, idempotency_key) WHERE idempotency_key IS NOT NULL`

**Indexes**

- `(chat_id, sequence)` — ordered pagination

`raw_payload` preserves `swipes`, `swipe_info`, `extra`, reasoning fields, attachments, and unknown extension keys.

Role derivation for `chat_messages.role`:

- explicit non-empty `message.role` wins
- else `message.is_system === true` -> `system`
- else `message.is_user === true` -> `user`
- else `message.is_user === false` -> `assistant`
- else `null`

### `chat_storage_migrations`

Tracks applied SQL migration versions.

### Runtime support migration (`002_add_postgres_chat_runtime_support`)

Adds:

- session counters: `next_sequence`, `message_count`, `last_message_at`
- operation-level idempotency table: `chat_write_requests`
- full text search support: generated `content_tsv` (`simple` config) + GIN index

Backfills imported chats:

- `message_count = COUNT(messages)`
- `next_sequence = MAX(sequence) + 1` (or `0`)
- `last_message_at = MAX(send_date)`

## Migrations

Versioned SQL files live in `src/chat-storage/postgres/migrations/`.

```bash
npm run chat-storage:migrate
```

The runner:

- records versions in `chat_storage_migrations`
- applies files in sorted order
- skips already-applied versions
- wraps each migration in a transaction
- stops on first failure
- is safe to rerun

Migrations are **not** executed during normal SillyTavern startup.

## JSONL import

```bash
npm run chat-storage:import-jsonl -- --dry-run --data-root ./data --handle default-user
npm run chat-storage:import-jsonl -- --apply --data-root ./data --handle default-user
```

### CLI options

| Flag | Description |
|------|-------------|
| `--dry-run` | Analyze without writing (required unless `--apply`) |
| `--apply` | Import into PostgreSQL |
| `--data-root <path>` | SillyTavern `DATA_ROOT` |
| `--handle <handle>` | Single user handle |
| `--all-users` | All handles under data root |
| `--batch-size <n>` | Message insert batch size (1-1000, default 50) |
| `--configPath <path>` | Optional `config.yaml` path (default `./config.yaml`) |
| `--replace-existing` | Replace chats when checksum changed |
| `--report <file>` | Write JSON report |
| `--help` | Usage |

`--dry-run` and `--apply` are mutually exclusive. One mode is required.

### Source layout

**Character chats**

```text
{DATA_ROOT}/{handle}/chats/{character}/{chat}.jsonl
```

- `scope = character`
- `scope_id = character` directory name
- `external_chat_id =` filename without `.jsonl`

**Group chats**

```text
{DATA_ROOT}/{handle}/group chats/{chat}.jsonl
```

- `scope = group`
- `scope_id` resolved from `{handle}/groups/*.json` when `chat_id` or `chats[]` references the file
- Unresolved or ambiguous mappings are reported, skipped, and counted as failed imports

### Source identity

```text
source_key = jsonl:{owner_handle}:{scope}:{scope_id}:{external_chat_id}
source_checksum = SHA-256(full file bytes)
source_driver = jsonl
```

Windows absolute paths are never used as logical identity.

### Repeatability

| Situation | Behavior |
|-----------|----------|
| New source | Insert session + messages |
| Same checksum | Skip (no duplicates) |
| Changed checksum, no `--replace-existing` | Report conflict, do not overwrite |
| Changed checksum, with `--replace-existing` | Transactional replace, increment `version` |

Each chat imports in **one transaction**. A message failure rolls back the entire chat. Malformed files are recorded in the report and do not stop other chats.

### Exit codes

| Code | Meaning |
|------|---------|
| 0 | Success (no failures or conflicts) |
| 1 | Invalid arguments / configuration / migration missing |
| 2 | One or more chat import failures |
| 3 | Checksum conflicts without `--replace-existing` |

### Report format

```json
{
  "startedAt": "ISO-8601",
  "finishedAt": "ISO-8601",
  "mode": "dry-run",
  "dataRoot": "relative/or/name",
  "selectedHandles": ["default-user"],
  "filesDiscovered": 4,
  "chatsValid": 2,
  "chatsImported": 2,
  "chatsSkippedUnchanged": 0,
  "chatsReplaced": 0,
  "chatsConflicted": 0,
  "chatsFailed": 1,
  "unresolvedGroupChats": 1,
  "messagesImported": 6,
  "errors": [
    {
      "relativePath": "default-user/chats/X/malformed.jsonl",
      "sourceKey": "jsonl:...",
      "category": "malformed_header",
      "message": "Line 1 is not a valid JSON object"
    }
  ]
}
```

Reports and logs exclude message bodies, credentials, and connection strings.

## Recommended workflow

1. Stop chat writes or put the service into maintenance mode.
2. Back up the JSONL data directory.
3. Apply PostgreSQL migrations: `npm run chat-storage:migrate`
4. Run dry-run import and review the report.
5. Run apply import.
6. Verify session counts and checksums in PostgreSQL.
7. Keep JSONL as the active provider until `PostgresChatStore` is implemented and tested.

**Do not delete JSONL after import.** JSONL remains the runtime source of truth until an explicit driver switch.

## Rollback

- **Before apply:** dry-run is fully read-only.
- **After apply:** restore PostgreSQL from backup or drop/recreate the target schema on a non-production database, then re-import from JSONL.
- **Application runtime:** unchanged — still reads/writes JSONL.

## Future: PostgresChatStore

`PostgresChatStore` is implemented and exported for tests/future activation. It supports:

- transactional create/get/header/saveSnapshot/append/info/list/search/rename/delete
- optimistic concurrency (`expectedVersion`)
- append idempotency (`idempotencyKey` with request hash)
- bounded transaction retry (`40001`, `40P01`)
- normalized storage errors

Runtime activation is still deferred because standard non-headless chat routes still include legacy filesystem code paths.

Before any future activation:

1. migrate remaining standard routes to `getChatStore()`
2. run `npm run chat-storage:migrate`
3. run PostgreSQL integration tests with `TEST_DATABASE_URL`
4. switch `chatStorage.driver` explicitly in config

## Modules

| Module | Role |
|--------|------|
| `src/chat-storage/postgres/postgres-config.js` | Connection + pool settings |
| `src/chat-storage/postgres/postgres-client.js` | Pool lifecycle |
| `src/chat-storage/postgres/migration-runner.js` | Versioned SQL runner |
| `src/chat-storage/postgres/jsonl-discovery.js` | JSONL file discovery |
| `src/chat-storage/postgres/jsonl-import-core.js` | Parsing, checksum, source key |
| `src/chat-storage/postgres/jsonl-importer.js` | Import orchestration |
| `scripts/chat-storage-migrate.mjs` | Migration CLI |
| `scripts/import-jsonl-chats-to-postgres.mjs` | Import CLI |

## Tests

```bash
npm run test:unit --prefix tests -- jsonl-postgres-import.test.js --runInBand
TEST_DATABASE_URL=postgres://... npm run test:unit --prefix tests -- postgres-chat-storage.integration.test.js --runInBand
npm run test:unit --prefix tests -- postgres-chat-store.test.js --runInBand
```

Integration tests are skipped when `TEST_DATABASE_URL` is unset.
