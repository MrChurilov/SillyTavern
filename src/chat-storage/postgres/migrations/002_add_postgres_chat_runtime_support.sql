-- Runtime support for PostgresChatStore operations.
-- Adds session counters, write idempotency storage, and full-text search support.

ALTER TABLE chat_sessions
    ADD COLUMN IF NOT EXISTS next_sequence BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS message_count BIGINT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_message_at TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS chat_write_requests (
    chat_id UUID NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
    idempotency_key TEXT NOT NULL,
    operation TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    result_payload JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (chat_id, idempotency_key)
);

ALTER TABLE chat_messages
    ADD COLUMN IF NOT EXISTS content_tsv tsvector
    GENERATED ALWAYS AS (to_tsvector('simple', COALESCE(content, ''))) STORED;

CREATE INDEX IF NOT EXISTS chat_messages_content_tsv_idx
    ON chat_messages USING GIN (content_tsv);

CREATE INDEX IF NOT EXISTS chat_write_requests_created_at_idx
    ON chat_write_requests (created_at DESC);

CREATE INDEX IF NOT EXISTS chat_sessions_listing_idx
    ON chat_sessions (owner_handle, scope, scope_id, updated_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS chat_sessions_external_chat_id_search_idx
    ON chat_sessions (owner_handle, scope, scope_id, external_chat_id);

WITH per_chat AS (
    SELECT
        m.chat_id,
        COUNT(*)::BIGINT AS message_count,
        COALESCE(MAX(m.sequence), -1)::BIGINT + 1 AS next_sequence,
        (
            SELECT m2.send_date
            FROM chat_messages m2
            WHERE m2.chat_id = m.chat_id
              AND m2.send_date IS NOT NULL
            ORDER BY m2.sequence DESC
            LIMIT 1
        ) AS last_message_at
    FROM chat_messages m
    GROUP BY m.chat_id
)
UPDATE chat_sessions s
SET
    message_count = COALESCE(p.message_count, 0),
    next_sequence = COALESCE(p.next_sequence, 0),
    last_message_at = p.last_message_at
FROM per_chat p
WHERE p.chat_id = s.id;

UPDATE chat_sessions
SET
    message_count = 0,
    next_sequence = 0
WHERE id NOT IN (SELECT chat_id FROM chat_messages);
