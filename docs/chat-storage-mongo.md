# MongoDB chat storage

Status: **implemented behind explicit `chatStorage.driver: mongo`**. Not production-ready until legacy filesystem bypasses are addressed (see [Known limitations](#known-limitations)).

MongoDB is **not** the default backend. Default remains `jsonl`.

## Requirements

- MongoDB deployment with **transaction support** (replica set or sharded cluster).
- Official Node.js driver (`mongodb` npm package).

## Configuration

```yaml
chatStorage:
  driver: mongo
  mongo:
    connectionString: ${MONGODB_URL}
    databaseName: sillytavern_chats
```

Environment variables (via existing `keyToEnv` convention):

| Config key | Env variable |
|------------|----------------|
| `chatStorage.driver` | `SILLYTAVERN_CHATSTORAGE_DRIVER` |
| `chatStorage.mongo.connectionString` | `SILLYTAVERN_CHATSTORAGE_MONGO_CONNECTIONSTRING` |
| `chatStorage.mongo.databaseName` | `SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME` |

`MONGODB_URL` is also accepted as the connection string source.

Connection string is required when `driver=mongo`. It is **not** required for `jsonl` or deferred `postgres`.

Database name may be set explicitly or taken from the connection string path.

## Collections

| Collection | Purpose |
|------------|---------|
| `chat_sessions` | Logical chat identity, metadata, version, counters |
| `chat_messages` | Ordered messages (`sequence`), full `raw_payload` |
| `chat_write_requests` | Idempotent append replay |

Indexes are created idempotently at startup via `ensureMongoIndexes()`.

## Tests

```bash
cd tests
npm run test:unit -- mongo-chat-store.test.js
npm run test:unit -- chat-store-contract.test.js
npm run test:unit -- mongo-chat-storage.integration.test.js
```

Integration and mongo contract suites require **`TEST_MONGODB_URL`** and skip automatically when unset.

`TEST_MONGODB_URL` must not equal `MONGODB_URL`.

## Not implemented

- JSONL → Mongo import CLI
- Postgres → Mongo migration
- Dual-write / mirror / read fallback
- Multiple storage instance IDs
- Automatic Docker deployment

## Known limitations

The same legacy filesystem bypasses documented in `docs/chat-storage-abstraction.md` affect any non-JSONL backend:

- `groups.js` direct `.jsonl` delete
- `characters.js` BYAF direct file write
- `listRecentChats` root-level JSONL scan
- `backups.js` filesystem backups

Do not enable `driver=mongo` in production until these paths are migrated or accepted.
