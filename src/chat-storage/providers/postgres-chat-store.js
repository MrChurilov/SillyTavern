import crypto from 'node:crypto';

import { ChatStore } from '../chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatValidationError,
} from '../chat-storage-errors.js';
import { getPostgresPool, shutdownPostgresPool } from '../postgres/postgres-client.js';
import { translatePostgresError } from '../postgres/postgres-error-translation.js';
import { withRetryingTransaction } from '../postgres/postgres-transaction.js';
import { deriveMessageColumns } from '../postgres/jsonl-import-core.js';

const APPEND_OPERATION = 'appendMessages';
const MAX_PAGE_LIMIT = 200;
const DEFAULT_PAGE_LIMIT = 50;

function normalizeVersion(version) {
    if (version === undefined || version === null || version === '') {
        return null;
    }
    const parsed = Number(version);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new ChatValidationError('expectedVersion must be a positive integer');
    }
    return parsed;
}

function stableStringify(value) {
    if (value === null || typeof value !== 'object') {
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return `[${value.map(stableStringify).join(',')}]`;
    }
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(',')}}`;
}

function computeRequestHash(ref, messages, options = {}) {
    const normalized = {
        operation: APPEND_OPERATION,
        handle: ref.handle,
        scope: ref.scope,
        scopeId: ref.scopeId,
        chatId: ref.chatId,
        expectedVersion: normalizeVersion(options.expectedVersion),
        messages,
    };
    return crypto.createHash('sha256').update(stableStringify(normalized), 'utf8').digest('hex');
}

export class PostgresChatStore extends ChatStore {
    constructor({ pool = null, ownPool = false, manageSharedPool = false, transactionRetries = 3, sleep = null } = {}) {
        super();
        this.pool = pool ?? getPostgresPool();
        this.ownPool = ownPool;
        this.manageSharedPool = manageSharedPool;
        this.transactionRetries = transactionRetries;
        this.sleep = sleep;
        this.closed = false;
        this._shutdownComplete = false;
    }

    get name() {
        return 'postgres';
    }

    get capabilities() {
        return {
            snapshotWrites: true,
            messageAppend: true,
            transactions: true,
            pagination: true,
            search: true,
            idempotency: true,
            optimisticConcurrency: true,
        };
    }

    async close() {
        await this.shutdown();
    }

    async shutdown() {
        if (this._shutdownComplete) {
            return;
        }
        this._shutdownComplete = true;
        this.closed = true;
        if (this.manageSharedPool) {
            await shutdownPostgresPool();
            return;
        }
        if (this.ownPool) {
            await this.pool.end();
        }
    }

    #assertOpen() {
        if (this.closed) {
            throw new Error('PostgresChatStore is closed');
        }
    }

    #assertRef(ref) {
        if (!ref || typeof ref !== 'object') {
            throw new ChatValidationError('Chat reference is required');
        }
        if (!['character', 'group'].includes(ref.scope)) {
            throw new ChatValidationError(`Unsupported chat scope: ${ref.scope}`);
        }
        for (const key of ['handle', 'scopeId', 'chatId']) {
            if (typeof ref[key] !== 'string' || !ref[key].trim()) {
                throw new ChatValidationError(`${key} is required`);
            }
        }
    }

    #assertScopeRef(ref) {
        if (!ref || typeof ref !== 'object') {
            throw new ChatValidationError('Scope reference is required');
        }
        if (!['character', 'group'].includes(ref.scope)) {
            throw new ChatValidationError(`Unsupported chat scope: ${ref.scope}`);
        }
        for (const key of ['handle', 'scopeId']) {
            if (typeof ref[key] !== 'string' || !ref[key].trim()) {
                throw new ChatValidationError(`${key} is required`);
            }
        }
    }

    #normalizeLimit(value) {
        if (value === undefined || value === null) {
            return DEFAULT_PAGE_LIMIT;
        }
        if (typeof value === 'string' && !/^\d+$/.test(value)) {
            throw new ChatValidationError('limit must be an integer');
        }
        const parsed = Number(value);
        if (!Number.isInteger(parsed)) {
            throw new ChatValidationError('limit must be an integer');
        }
        if (parsed < 1) {
            throw new ChatValidationError('limit must be at least 1');
        }
        if (parsed > MAX_PAGE_LIMIT) {
            return MAX_PAGE_LIMIT;
        }
        return parsed;
    }

    #decodeCursor(cursor) {
        if (!cursor) {
            return null;
        }
        try {
            const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
            const updatedAt = new Date(parsed.updatedAt);
            const id = String(parsed.id ?? '');
            if (id.length === 0 || Number.isNaN(updatedAt.getTime())) {
                throw new Error('invalid');
            }
            return { updatedAt: updatedAt.toISOString(), id };
        } catch {
            throw new ChatValidationError('Invalid pagination cursor');
        }
    }

    #encodeCursor(row) {
        return Buffer.from(JSON.stringify({
            updatedAt: row.updated_at.toISOString(),
            id: row.id,
        }), 'utf8').toString('base64url');
    }

    async #loadSession(client, ref, { forUpdate = false } = {}) {
        const lock = forUpdate ? 'FOR UPDATE' : '';
        const result = await client.query(
            `SELECT id, owner_handle, scope, scope_id, external_chat_id, metadata, integrity_token,
                    version, next_sequence, message_count, last_message_at, updated_at
             FROM chat_sessions
             WHERE owner_handle = $1 AND scope = $2 AND scope_id = $3 AND external_chat_id = $4 AND deleted_at IS NULL
             ${lock}`,
            [ref.handle, ref.scope, ref.scopeId, ref.chatId],
        );
        return result.rows[0] ?? null;
    }

    async #loadMessages(client, chatId) {
        const result = await client.query(
            `SELECT raw_payload
             FROM chat_messages
             WHERE chat_id = $1
             ORDER BY sequence ASC`,
            [chatId],
        );
        return result.rows.map(row => row.raw_payload);
    }

    async #buildSnapshot(client, _ref, sessionRow) {
        const messages = await this.#loadMessages(client, sessionRow.id);
        return {
            header: sessionRow.metadata,
            messages,
            integrityToken: sessionRow.integrity_token ?? sessionRow.metadata?.chat_metadata?.integrity,
            version: String(sessionRow.version),
        };
    }

    async #connectClient(operation) {
        try {
            return await this.pool.connect();
        } catch (error) {
            throw translatePostgresError(error, { operation });
        }
    }

    /**
     * @template T
     * @param {'read' | 'info'} operation
     * @param {(client: import('pg').PoolClient) => Promise<T>} run
     * @returns {Promise<T>}
     */
    async #withConsistentRead(operation, run) {
        const client = await this.#connectClient(operation);
        let began = false;
        /** @type {Error | null} */
        let primaryError = null;
        try {
            await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
            began = true;
            const result = await run(client);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            primaryError = /** @type {Error} */ (error);
            if (began) {
                try {
                    await client.query('ROLLBACK');
                } catch {
                    // Preserve primary error.
                }
            }
        } finally {
            try {
                client.release();
            } catch {
                // Preserve primary error.
            }
        }
        throw translatePostgresError(primaryError ?? new Error('Consistent read failed'), { operation });
    }

    async createChat(ref, header = {}, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        const initialMessages = options.initialMessages ?? [];
        if (!Array.isArray(initialMessages)) {
            throw new ChatValidationError('initialMessages must be an array');
        }
        const expectedVersion = normalizeVersion(options.expectedVersion);
        const now = new Date();

        try {
            return await withRetryingTransaction(this.pool, async (client) => {
                const existing = await this.#loadSession(client, ref, { forUpdate: !!options.force });
                if (existing && !options.force) {
                    throw new ChatAlreadyExistsError(`Chat already exists: ${ref.chatId}`);
                }
                if (existing && expectedVersion !== null && Number(existing.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while replacing existing chat');
                }

                if (existing) {
                    await client.query('DELETE FROM chat_messages WHERE chat_id = $1', [existing.id]);
                    await this.#insertMessages(client, existing.id, initialMessages, 0, now);
                    const nextSequence = initialMessages.length;
                    const lastMessageAt = this.#resolveLastMessageAt(initialMessages);
                    const updated = await client.query(
                        `UPDATE chat_sessions
                         SET metadata = $2,
                             integrity_token = $3,
                             version = version + 1,
                             message_count = $4,
                             next_sequence = $5,
                             last_message_at = $6,
                             updated_at = $7
                         WHERE id = $1
                         RETURNING version`,
                        [existing.id, JSON.stringify(header), header?.chat_metadata?.integrity ?? null, initialMessages.length, nextSequence, lastMessageAt, now],
                    );
                    return {
                        header: structuredClone(header),
                        messages: initialMessages.map(message => structuredClone(message)),
                        integrityToken: header?.chat_metadata?.integrity ?? null,
                        version: String(updated.rows[0].version),
                    };
                }

                const inserted = await client.query(
                    `INSERT INTO chat_sessions (
                        owner_handle, scope, scope_id, external_chat_id, metadata, integrity_token,
                        version, message_count, next_sequence, last_message_at, created_at, updated_at
                     ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $10)
                     RETURNING id, version, metadata, integrity_token`,
                    [
                        ref.handle,
                        ref.scope,
                        ref.scopeId,
                        ref.chatId,
                        JSON.stringify(header),
                        header?.chat_metadata?.integrity ?? null,
                        initialMessages.length,
                        initialMessages.length,
                        this.#resolveLastMessageAt(initialMessages),
                        now,
                    ],
                );
                const row = inserted.rows[0];
                await this.#insertMessages(client, row.id, initialMessages, 0, now);
                return {
                    header: structuredClone(header),
                    messages: initialMessages.map(message => structuredClone(message)),
                    integrityToken: row.integrity_token ?? header?.chat_metadata?.integrity,
                    version: String(row.version),
                };
            }, { maxRetries: this.transactionRetries, sleep: this.sleep ?? undefined });
        } catch (error) {
            throw translatePostgresError(error, { operation: 'create' });
        }
    }

    async getChat(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        return this.#withConsistentRead('read', async (client) => {
            const session = await this.#loadSession(client, ref);
            if (!session) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }
            return await this.#buildSnapshot(client, ref, session);
        });
    }

    async getChatHeader(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        const client = await this.#connectClient('read');
        try {
            const session = await this.#loadSession(client, ref);
            if (!session) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }
            return session.metadata;
        } catch (error) {
            throw translatePostgresError(error, { operation: 'read' });
        } finally {
            client.release();
        }
    }

    async appendMessages(ref, messages, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        if (!Array.isArray(messages) || messages.length === 0) {
            throw new ChatValidationError('appendMessages requires a non-empty messages array');
        }
        const expectedVersion = normalizeVersion(options.expectedVersion);
        const now = new Date();

        try {
            const writeResult = await withRetryingTransaction(this.pool, async (client) => {
                const session = await this.#loadSession(client, ref, { forUpdate: true });
                if (!session) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                let hash = null;
                if (options.idempotencyKey) {
                    hash = computeRequestHash(ref, messages, options);
                    const existingRequest = await client.query(
                        `SELECT request_hash, result_payload
                         FROM chat_write_requests
                         WHERE chat_id = $1 AND idempotency_key = $2`,
                        [session.id, options.idempotencyKey],
                    );
                    if (existingRequest.rowCount > 0) {
                        const row = existingRequest.rows[0];
                        if (row.request_hash !== hash) {
                            throw new ChatDuplicateRequestError('idempotencyKey was already used with a different payload');
                        }
                        return { duplicate: true, result: row.result_payload, sessionId: session.id };
                    }
                }
                if (expectedVersion !== null && Number(session.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while appending messages');
                }

                const startSequence = Number(session.next_sequence);
                await this.#insertMessages(client, session.id, messages, startSequence, now);
                const nextSequence = startSequence + messages.length;
                const messageCount = Number(session.message_count) + messages.length;
                const lastMessageAt = this.#resolveLastMessageAt(messages) ?? session.last_message_at;
                const updateResult = await client.query(
                    `UPDATE chat_sessions
                     SET next_sequence = $2,
                         message_count = $3,
                         last_message_at = $4,
                         updated_at = $5,
                         version = version + 1
                     WHERE id = $1
                     RETURNING version`,
                    [session.id, nextSequence, messageCount, lastMessageAt, now],
                );

                const resultPayload = {
                    version: String(updateResult.rows[0].version),
                    messageCount,
                    nextSequence,
                    appendedMessages: messages.map(message => structuredClone(message)),
                    duplicate: false,
                };
                if (options.idempotencyKey) {
                    const inserted = await client.query(
                        `INSERT INTO chat_write_requests (
                            chat_id, idempotency_key, operation, request_hash, result_payload, created_at
                         ) VALUES ($1, $2, $3, $4, $5, $6)
                         ON CONFLICT (chat_id, idempotency_key) DO NOTHING
                         RETURNING request_hash, result_payload`,
                        [session.id, options.idempotencyKey, APPEND_OPERATION, hash, JSON.stringify(resultPayload), now],
                    );
                    if (inserted.rowCount === 0) {
                        const existingRequest = await client.query(
                            `SELECT request_hash, result_payload
                             FROM chat_write_requests
                             WHERE chat_id = $1 AND idempotency_key = $2`,
                            [session.id, options.idempotencyKey],
                        );
                        const row = existingRequest.rows[0];
                        if (!row || row.request_hash !== hash) {
                            throw new ChatDuplicateRequestError('idempotencyKey was already used with a different payload');
                        }
                        return { duplicate: true, result: row.result_payload, sessionId: session.id };
                    }
                }
                if (options.returnSnapshot) {
                    const snapshotSession = {
                        ...session,
                        metadata: session.metadata,
                        integrity_token: session.integrity_token ?? session.metadata?.chat_metadata?.integrity,
                        version: resultPayload.version,
                        next_sequence: resultPayload.nextSequence,
                        message_count: resultPayload.messageCount,
                    };
                    const snapshot = await this.#buildSnapshot(client, ref, snapshotSession);
                    return { duplicate: false, result: resultPayload, sessionId: session.id, snapshot };
                }
                return { duplicate: false, result: resultPayload, sessionId: session.id };
            }, { maxRetries: this.transactionRetries, sleep: this.sleep ?? undefined });

            if (options.returnSnapshot) {
                return { ...writeResult.result, duplicate: writeResult.duplicate, snapshot: writeResult.snapshot };
            }
            return { ...writeResult.result, duplicate: writeResult.duplicate };
        } catch (error) {
            throw translatePostgresError(error, { operation: 'append' });
        }
    }

    async saveSnapshot(ref, snapshot, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : null;
        if (!messages) {
            throw new ChatValidationError('snapshot.messages must be an array');
        }
        const expectedVersion = normalizeVersion(options.expectedVersion);
        const now = new Date();

        try {
            return await withRetryingTransaction(this.pool, async (client) => {
                const session = await this.#loadSession(client, ref, { forUpdate: true });
                if (!session) {
                    if (options.createIfMissing !== true) {
                        throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                    }
                    const insertResult = await client.query(
                        `INSERT INTO chat_sessions (
                            owner_handle, scope, scope_id, external_chat_id, metadata, integrity_token,
                            version, message_count, next_sequence, last_message_at, created_at, updated_at
                         ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $10)
                         ON CONFLICT (owner_handle, scope, scope_id, external_chat_id) DO NOTHING
                         RETURNING id, version`,
                        [
                            ref.handle,
                            ref.scope,
                            ref.scopeId,
                            ref.chatId,
                            JSON.stringify(snapshot.header),
                            snapshot.header?.chat_metadata?.integrity ?? null,
                            messages.length,
                            messages.length,
                            this.#resolveLastMessageAt(messages),
                            now,
                        ],
                    );
                    if (insertResult.rowCount === 1) {
                        const created = insertResult.rows[0];
                        await this.#insertMessages(client, created.id, messages, 0, now);
                        return {
                            header: structuredClone(snapshot.header),
                            messages: messages.map(message => structuredClone(message)),
                            integrityToken: snapshot.header?.chat_metadata?.integrity ?? null,
                            version: String(created.version),
                        };
                    }
                    const existingAfterRace = await this.#loadSession(client, ref, { forUpdate: true });
                    if (!existingAfterRace) {
                        throw new ChatConflictError('Concurrent create conflict while saving snapshot');
                    }
                    if (expectedVersion !== null && Number(existingAfterRace.version) !== expectedVersion) {
                        throw new ChatConflictError('Version conflict while creating missing snapshot');
                    }
                    await client.query('DELETE FROM chat_messages WHERE chat_id = $1', [existingAfterRace.id]);
                    await this.#insertMessages(client, existingAfterRace.id, messages, 0, now);
                    const replaced = await client.query(
                        `UPDATE chat_sessions
                         SET metadata = $2,
                             integrity_token = $3,
                             message_count = $4,
                             next_sequence = $5,
                             last_message_at = $6,
                             updated_at = $7,
                             version = version + 1
                         WHERE id = $1
                         RETURNING version`,
                        [existingAfterRace.id, JSON.stringify(snapshot.header), snapshot.header?.chat_metadata?.integrity ?? null, messages.length, messages.length, this.#resolveLastMessageAt(messages), now],
                    );
                    return {
                        header: structuredClone(snapshot.header),
                        messages: messages.map(message => structuredClone(message)),
                        integrityToken: snapshot.header?.chat_metadata?.integrity ?? null,
                        version: String(replaced.rows[0].version),
                    };
                }
                if (expectedVersion !== null && Number(session.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while replacing snapshot');
                }
                await client.query('DELETE FROM chat_messages WHERE chat_id = $1', [session.id]);
                await this.#insertMessages(client, session.id, messages, 0, now);
                const updated = await client.query(
                    `UPDATE chat_sessions
                     SET metadata = $2,
                         integrity_token = $3,
                         message_count = $4,
                         next_sequence = $5,
                         last_message_at = $6,
                         updated_at = $7,
                         version = version + 1
                     WHERE id = $1
                     RETURNING version`,
                    [session.id, JSON.stringify(snapshot.header), snapshot.header?.chat_metadata?.integrity ?? null, messages.length, messages.length, this.#resolveLastMessageAt(messages), now],
                );
                return {
                    header: structuredClone(snapshot.header),
                    messages: messages.map(message => structuredClone(message)),
                    integrityToken: snapshot.header?.chat_metadata?.integrity ?? null,
                    version: String(updated.rows[0].version),
                };
            }, { maxRetries: this.transactionRetries, sleep: this.sleep ?? undefined });
        } catch (error) {
            throw translatePostgresError(error, { operation: 'saveSnapshot' });
        }
    }

    async getChatInfo(ref, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        return this.#withConsistentRead('info', async (client) => {
            const session = await this.#loadSession(client, ref);
            if (!session) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }
            const summary = await client.query(
                `SELECT s.message_count, s.last_message_at, s.updated_at, s.metadata, lm.raw_payload
                 FROM chat_sessions s
                 LEFT JOIN LATERAL (
                    SELECT raw_payload
                    FROM chat_messages
                    WHERE chat_id = s.id
                    ORDER BY sequence DESC
                    LIMIT 1
                 ) lm ON TRUE
                 WHERE s.id = $1`,
                [session.id],
            );
            const row = summary.rows[0];
            return {
                file_name: `${ref.chatId}.jsonl`,
                file_id: ref.chatId,
                chat_items: Number(row.message_count),
                last_mes: row.last_message_at?.toISOString?.() ?? row.updated_at?.toISOString?.() ?? new Date().toISOString(),
                mes: row.raw_payload?.mes ?? '',
                ...(options.withMetadata ? { chat_metadata: row.metadata?.chat_metadata ?? {} } : {}),
                file_size: null,
            };
        });
    }

    async listChats(ref, options = {}) {
        this.#assertOpen();
        this.#assertScopeRef(ref);
        const limit = this.#normalizeLimit(options.limit);
        const cursor = this.#decodeCursor(options.cursor);
        const client = await this.#connectClient('list');
        try {
            const rows = await client.query(
                `SELECT external_chat_id, metadata, message_count, last_message_at, updated_at, id
                 FROM chat_sessions
                 WHERE owner_handle = $1 AND scope = $2 AND scope_id = $3 AND deleted_at IS NULL
                   AND ($4::timestamptz IS NULL OR (updated_at, id) < ($4::timestamptz, $5::uuid))
                 ORDER BY updated_at DESC, id DESC
                 LIMIT $6`,
                [ref.handle, ref.scope, ref.scopeId, cursor?.updatedAt ?? null, cursor?.id ?? null, limit + 1],
            );
            const hasMore = rows.rows.length > limit;
            const items = rows.rows.slice(0, limit).map((row) => ({
                file_name: `${row.external_chat_id}.jsonl`,
                file_id: row.external_chat_id,
                chat_items: Number(row.message_count),
                last_mes: row.last_message_at?.toISOString?.() ?? row.updated_at?.toISOString?.() ?? new Date().toISOString(),
                ...(options.withMetadata ? { chat_metadata: row.metadata?.chat_metadata ?? {} } : {}),
            }));
            return {
                items,
                nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(rows.rows[items.length - 1]) : null,
            };
        } catch (error) {
            throw translatePostgresError(error, { operation: 'list' });
        } finally {
            client.release();
        }
    }

    async searchChats(ref, options = {}) {
        this.#assertOpen();
        this.#assertScopeRef(ref);
        const query = String(options.query ?? '').trim();
        const chatIds = Array.isArray(options.chatIds) ? options.chatIds.map(String) : null;
        if (!query) {
            if (ref.scope === 'group' && chatIds !== null) {
                if (chatIds.length === 0) {
                    return { items: [], nextCursor: null };
                }
                const limit = this.#normalizeLimit(options.limit);
                const cursor = this.#decodeCursor(options.cursor);
                const client = await this.#connectClient('search');
                try {
                    const result = await client.query(
                        `SELECT external_chat_id, metadata, message_count, last_message_at, updated_at, id
                         FROM chat_sessions
                         WHERE owner_handle = $1
                           AND scope = $2
                           AND scope_id = $3
                           AND deleted_at IS NULL
                           AND external_chat_id = ANY($4::text[])
                           AND ($5::timestamptz IS NULL OR (updated_at, id) < ($5::timestamptz, $6::uuid))
                         ORDER BY updated_at DESC, id DESC
                         LIMIT $7`,
                        [
                            ref.handle,
                            ref.scope,
                            ref.scopeId,
                            chatIds,
                            cursor?.updatedAt ?? null,
                            cursor?.id ?? null,
                            limit + 1,
                        ],
                    );
                    const hasMore = result.rows.length > limit;
                    const items = result.rows.slice(0, limit).map((row) => ({
                        file_name: `${row.external_chat_id}.jsonl`,
                        file_id: row.external_chat_id,
                        chat_items: Number(row.message_count),
                        last_mes: row.last_message_at?.toISOString?.() ?? row.updated_at?.toISOString?.() ?? new Date().toISOString(),
                    }));
                    return {
                        items,
                        nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(result.rows[items.length - 1]) : null,
                    };
                } catch (error) {
                    throw translatePostgresError(error, { operation: 'search' });
                } finally {
                    client.release();
                }
            }
            return this.listChats(ref, { limit: options.limit, cursor: options.cursor });
        }
        const limit = this.#normalizeLimit(options.limit);
        const cursor = this.#decodeCursor(options.cursor);
        const client = await this.#connectClient('search');
        try {
            const groupFilterClause = chatIds ? 'AND s.external_chat_id = ANY($9::text[])' : '';
            const sql =
                `WITH matched AS (
                    SELECT DISTINCT s.id, s.external_chat_id, s.metadata, s.message_count, s.last_message_at, s.updated_at
                    FROM chat_sessions s
                    LEFT JOIN chat_messages m ON m.chat_id = s.id
                    WHERE s.owner_handle = $1
                      AND s.scope = $2
                      AND s.scope_id = $3
                      AND s.deleted_at IS NULL
                      ${groupFilterClause}
                      AND (
                        s.external_chat_id ILIKE $4
                        OR m.content_tsv @@ plainto_tsquery('simple', $5)
                      )
                )
                SELECT * FROM matched
                WHERE ($6::timestamptz IS NULL OR (updated_at, id) < ($6::timestamptz, $7::uuid))
                ORDER BY updated_at DESC, id DESC
                LIMIT $8`;
            const params = [ref.handle, ref.scope, ref.scopeId, `%${query}%`, query, cursor?.updatedAt ?? null, cursor?.id ?? null, limit + 1];
            if (chatIds) {
                params.push(chatIds);
            }
            const result = await client.query(sql, params);
            const hasMore = result.rows.length > limit;
            const items = result.rows.slice(0, limit).map((row) => ({
                file_name: `${row.external_chat_id}.jsonl`,
                file_id: row.external_chat_id,
                chat_items: Number(row.message_count),
                last_mes: row.last_message_at?.toISOString?.() ?? row.updated_at?.toISOString?.() ?? new Date().toISOString(),
            }));
            return {
                items,
                nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(result.rows[items.length - 1]) : null,
            };
        } catch (error) {
            throw translatePostgresError(error, { operation: 'search' });
        } finally {
            client.release();
        }
    }

    async renameChat(ref, options) {
        this.#assertOpen();
        this.#assertRef(ref);
        if (!options || typeof options.newChatId !== 'string' || !options.newChatId.trim()) {
            throw new ChatValidationError('newChatId is required');
        }
        const expectedVersion = normalizeVersion(options.expectedVersion);
        const now = new Date();
        try {
            return await withRetryingTransaction(this.pool, async (client) => {
                const source = await this.#loadSession(client, ref, { forUpdate: true });
                if (!source) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                if (expectedVersion !== null && Number(source.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while renaming chat');
                }
                const destination = await client.query(
                    `SELECT id FROM chat_sessions
                     WHERE owner_handle = $1 AND scope = $2 AND scope_id = $3 AND external_chat_id = $4 AND deleted_at IS NULL
                     FOR UPDATE`,
                    [ref.handle, ref.scope, ref.scopeId, options.newChatId],
                );
                if (destination.rowCount > 0) {
                    throw new ChatAlreadyExistsError(`Chat already exists: ${options.newChatId}`);
                }
                await client.query(
                    `UPDATE chat_sessions
                     SET external_chat_id = $2, version = version + 1, updated_at = $3
                     WHERE id = $1`,
                    [source.id, options.newChatId, now],
                );
                return { chatId: options.newChatId };
            }, { maxRetries: this.transactionRetries, sleep: this.sleep ?? undefined });
        } catch (error) {
            throw translatePostgresError(error, { operation: 'rename' });
        }
    }

    async deleteChat(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        try {
            await withRetryingTransaction(this.pool, async (client) => {
                const session = await this.#loadSession(client, ref, { forUpdate: true });
                if (!session) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                await client.query('DELETE FROM chat_sessions WHERE id = $1', [session.id]);
            }, { maxRetries: this.transactionRetries, sleep: this.sleep ?? undefined });
        } catch (error) {
            throw translatePostgresError(error, { operation: 'delete' });
        }
    }

    async #insertMessages(client, chatId, messages, startSequence, timestamp) {
        if (messages.length === 0) {
            return;
        }
        const batchSize = 200;
        for (let offset = 0; offset < messages.length; offset += batchSize) {
            const batch = messages.slice(offset, offset + batchSize);
            const params = [];
            const values = [];
            for (let index = 0; index < batch.length; index++) {
                const message = structuredClone(batch[index]);
                const sequence = startSequence + offset + index;
                const derived = deriveMessageColumns(message);
                const base = index * 11;
                values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7}, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`);
                params.push(
                    chatId,
                    sequence,
                    derived.role,
                    derived.name,
                    derived.content,
                    derived.isUser,
                    derived.isSystem,
                    derived.sendDate,
                    JSON.stringify(message),
                    timestamp,
                    timestamp,
                );
            }
            await client.query(
                `INSERT INTO chat_messages (
                    chat_id, sequence, role, name, content, is_user, is_system, send_date,
                    raw_payload, created_at, updated_at
                 ) VALUES ${values.join(',')}`,
                params,
            );
        }
    }

    #resolveLastMessageAt(messages) {
        for (let index = messages.length - 1; index >= 0; index--) {
            const candidate = messages[index]?.send_date ?? messages[index]?.sendDate;
            if (!candidate) {
                continue;
            }
            const parsed = new Date(candidate);
            if (!Number.isNaN(parsed.getTime())) {
                return parsed;
            }
        }
        return null;
    }
}
