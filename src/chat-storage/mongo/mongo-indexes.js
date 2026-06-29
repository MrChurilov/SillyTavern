export const COLLECTION_SESSIONS = 'chat_sessions';
export const COLLECTION_MESSAGES = 'chat_messages';
export const COLLECTION_WRITE_REQUESTS = 'chat_write_requests';

/**
 * Ensure MongoDB indexes required by MongoChatStore.
 * Safe to call on every startup.
 *
 * @param {import('mongodb').Db} db
 * @returns {Promise<void>}
 */
export async function ensureMongoIndexes(db) {
    const sessions = db.collection(COLLECTION_SESSIONS);
    const messages = db.collection(COLLECTION_MESSAGES);
    const writeRequests = db.collection(COLLECTION_WRITE_REQUESTS);

    await sessions.createIndex(
        {
            owner_handle: 1,
            scope: 1,
            scope_id: 1,
            external_chat_id: 1,
        },
        {
            unique: true,
            name: 'chat_sessions_logical_identity_unique',
            partialFilterExpression: { deleted_at: null },
        },
    );

    await sessions.createIndex(
        {
            owner_handle: 1,
            scope: 1,
            scope_id: 1,
            updated_at: -1,
            _id: -1,
        },
        { name: 'chat_sessions_owner_scope_list_idx' },
    );

    await messages.createIndex(
        { chat_session_id: 1, sequence: 1 },
        { unique: true, name: 'chat_messages_session_sequence_unique' },
    );

    await messages.createIndex(
        { message_text: 1 },
        { name: 'chat_messages_message_text_idx' },
    );

    await writeRequests.createIndex(
        { chat_session_id: 1, idempotency_key: 1 },
        { unique: true, name: 'chat_write_requests_idempotency_unique' },
    );
}
