-- Chat storage schema for SillyTavern PostgreSQL persistence.
-- Requires pgcrypto for gen_random_uuid().

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS chat_storage_migrations (
    version TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS chat_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_handle TEXT NOT NULL,
    scope TEXT NOT NULL CHECK (scope IN ('character', 'group')),
    scope_id TEXT NOT NULL,
    external_chat_id TEXT NOT NULL,
    metadata JSONB NOT NULL,
    integrity_token TEXT NULL,
    version BIGINT NOT NULL DEFAULT 1,
    source_driver TEXT NULL,
    source_key TEXT NULL,
    source_checksum TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,
    CONSTRAINT chat_sessions_logical_identity_unique
        UNIQUE (owner_handle, scope, scope_id, external_chat_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_sessions_source_key_unique
    ON chat_sessions (source_key)
    WHERE source_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_sessions_owner_scope_idx
    ON chat_sessions (owner_handle, scope);

CREATE INDEX IF NOT EXISTS chat_sessions_owner_updated_idx
    ON chat_sessions (owner_handle, updated_at DESC);

CREATE INDEX IF NOT EXISTS chat_sessions_scope_scope_id_idx
    ON chat_sessions (owner_handle, scope, scope_id);

CREATE TABLE IF NOT EXISTS chat_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    chat_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    sequence BIGINT NOT NULL,
    role TEXT NULL,
    name TEXT NULL,
    content TEXT NULL,
    is_user BOOLEAN NULL,
    is_system BOOLEAN NULL,
    send_date TIMESTAMPTZ NULL,
    raw_payload JSONB NOT NULL,
    idempotency_key TEXT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chat_messages_chat_sequence_unique UNIQUE (chat_id, sequence)
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_idempotency_unique
    ON chat_messages (chat_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS chat_messages_chat_id_sequence_idx
    ON chat_messages (chat_id, sequence);
