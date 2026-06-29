import crypto from 'node:crypto';

import { ObjectId } from 'mongodb';

import { ChatStore } from '../chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatValidationError,
} from '../chat-storage-errors.js';
import { messageTextFromPayload } from '../message-projection.js';
import {
    COLLECTION_MESSAGES,
    COLLECTION_SESSIONS,
    COLLECTION_WRITE_REQUESTS,
} from '../mongo/mongo-indexes.js';
import { shutdownMongoClient } from '../mongo/mongo-client.js';
import {
    translateMongoError,
    getMongoErrorCode,
} from '../mongo/mongo-error-translation.js';
import { withTransaction } from '../mongo/mongo-transaction.js';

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

function computeRequestHash(ref, messages) {
    const normalized = {
        operation: APPEND_OPERATION,
        handle: ref.handle,
        scope: ref.scope,
        scopeId: ref.scopeId,
        chatId: ref.chatId,
        messages,
    };
    return crypto.createHash('sha256').update(stableStringify(normalized), 'utf8').digest('hex');
}

function sessionIdentityFilter(ref) {
    return {
        owner_handle: ref.handle,
        scope: ref.scope,
        scope_id: ref.scopeId,
        external_chat_id: ref.chatId,
        deleted_at: null,
    };
}

function scopeIdentityFilter(ref) {
    return {
        owner_handle: ref.handle,
        scope: ref.scope,
        scope_id: ref.scopeId,
        deleted_at: null,
    };
}

function resolveLastMessageAt(messages) {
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

function resolveIntegrityToken(snapshotOrHeader) {
    if (snapshotOrHeader && typeof snapshotOrHeader === 'object' && 'integrityToken' in snapshotOrHeader) {
        const explicit = snapshotOrHeader.integrityToken;
        if (explicit !== undefined && explicit !== null) {
            return explicit;
        }
    }
    const header = snapshotOrHeader?.header ?? snapshotOrHeader;
    return header?.chat_metadata?.integrity ?? null;
}

export class MongoChatStore extends ChatStore {
    /**
     * @param {object} [options]
     * @param {import('mongodb').MongoClient} [options.client]
     * @param {import('mongodb').Db} [options.db]
     * @param {boolean} [options.manageSharedClient]
     */
    constructor({ client = null, db = null, manageSharedClient = false } = {}) {
        super();
        if (!db) {
            throw new Error('MongoChatStore requires an explicit db');
        }
        const resolvedClient = client ?? db.client;
        if (!resolvedClient || typeof resolvedClient.startSession !== 'function') {
            throw new Error('MongoChatStore requires a MongoClient with startSession support');
        }
        this.client = resolvedClient;
        this.db = db;
        this.manageSharedClient = manageSharedClient;
        this.closed = false;
        this._shutdownComplete = false;
    }

    get name() {
        return 'mongo';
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
        if (this.manageSharedClient) {
            await shutdownMongoClient();
        }
    }

    #assertOpen() {
        if (this.closed) {
            throw new Error('MongoChatStore is closed');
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
            if (id.length === 0 || Number.isNaN(updatedAt.getTime()) || !ObjectId.isValid(id)) {
                throw new Error('invalid');
            }
            return { updatedAt, id: new ObjectId(id) };
        } catch {
            throw new ChatValidationError('Invalid pagination cursor');
        }
    }

    #encodeCursor(row) {
        return Buffer.from(JSON.stringify({
            updatedAt: row.updated_at.toISOString(),
            id: row._id.toString(),
        }), 'utf8').toString('base64url');
    }

    async #loadSession(session, ref) {
        return this.db.collection(COLLECTION_SESSIONS).findOne(sessionIdentityFilter(ref), { session });
    }

    async #loadMessages(session, chatSessionId) {
        const rows = await this.db.collection(COLLECTION_MESSAGES)
            .find({ chat_session_id: chatSessionId }, { session })
            .sort({ sequence: 1 })
            .toArray();
        return rows.map(row => row.raw_payload);
    }

    async #buildSnapshot(mongoSession, sessionRow) {
        const messages = await this.#loadMessages(mongoSession, sessionRow._id);
        return {
            header: sessionRow.metadata,
            messages,
            integrityToken: sessionRow.integrity_token ?? sessionRow.metadata?.chat_metadata?.integrity,
            version: String(sessionRow.version),
        };
    }

    #mapSessionToListItem(sessionRow, options = {}) {
        return {
            file_name: `${sessionRow.external_chat_id}.jsonl`,
            file_id: sessionRow.external_chat_id,
            chat_items: Number(sessionRow.message_count),
            last_mes: sessionRow.last_message_at?.toISOString?.()
                ?? sessionRow.updated_at?.toISOString?.()
                ?? new Date().toISOString(),
            ...(options.withMetadata ? { chat_metadata: sessionRow.metadata?.chat_metadata ?? {} } : {}),
        };
    }

    async #insertMessages(mongoSession, chatSessionId, messages, startSequence, timestamp) {
        if (messages.length === 0) {
            return;
        }
        const docs = messages.map((message, index) => {
            const cloned = structuredClone(message);
            return {
                chat_session_id: chatSessionId,
                sequence: startSequence + index,
                raw_payload: cloned,
                message_text: messageTextFromPayload(cloned),
                created_at: timestamp,
            };
        });
        await this.db.collection(COLLECTION_MESSAGES).insertMany(docs, { session: mongoSession });
    }

    async #replaceMessages(mongoSession, chatSessionId, messages, timestamp) {
        await this.db.collection(COLLECTION_MESSAGES).deleteMany({ chat_session_id: chatSessionId }, { session: mongoSession });
        await this.#insertMessages(mongoSession, chatSessionId, messages, 0, timestamp);
    }

    #listCursorFilter(cursor) {
        if (!cursor) {
            return {};
        }
        return {
            $or: [
                { updated_at: { $lt: cursor.updatedAt } },
                { updated_at: cursor.updatedAt, _id: { $lt: cursor.id } },
            ],
        };
    }

    /**
     * @param {import('mongodb').Document | null} updateResult
     * @param {string} conflictMessage
     */
    #requireUpdatedSession(updateResult, conflictMessage) {
        if (!updateResult) {
            throw new ChatConflictError(conflictMessage);
        }
        return updateResult;
    }

    /**
     * @param {import('mongodb').ClientSession} mongoSession
     * @param {{ _id: import('mongodb').ObjectId, version: number }} sessionRow
     * @param {Record<string, unknown>} fields
     * @param {string} conflictMessage
     */
    async #updateSessionWithVersion(mongoSession, sessionRow, fields, conflictMessage) {
        const updateResult = await this.db.collection(COLLECTION_SESSIONS).findOneAndUpdate(
            { _id: sessionRow._id, deleted_at: null, version: Number(sessionRow.version) },
            {
                $set: fields,
                $inc: { version: 1 },
            },
            { session: mongoSession, returnDocument: 'after' },
        );
        return this.#requireUpdatedSession(updateResult, conflictMessage);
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
        const integrityToken = resolveIntegrityToken({ header });

        try {
            return await withTransaction(this.client, async (mongoSession) => {
                const existing = await this.#loadSession(mongoSession, ref);
                if (existing && !options.force) {
                    throw new ChatAlreadyExistsError(`Chat already exists: ${ref.chatId}`);
                }
                if (existing && expectedVersion !== null && Number(existing.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while replacing existing chat');
                }

                if (existing) {
                    await this.#replaceMessages(mongoSession, existing._id, initialMessages, now);
                    const updated = await this.#updateSessionWithVersion(mongoSession, existing, {
                        metadata: header,
                        integrity_token: integrityToken,
                        message_count: initialMessages.length,
                        next_sequence: initialMessages.length,
                        last_message_at: resolveLastMessageAt(initialMessages),
                        updated_at: now,
                    }, 'Version conflict while replacing existing chat');
                    return {
                        header: structuredClone(header),
                        messages: initialMessages.map(message => structuredClone(message)),
                        integrityToken,
                        version: String(updated.version),
                    };
                }

                const sessionDoc = {
                    owner_handle: ref.handle,
                    scope: ref.scope,
                    scope_id: ref.scopeId,
                    external_chat_id: ref.chatId,
                    metadata: header,
                    integrity_token: integrityToken,
                    version: 1,
                    message_count: initialMessages.length,
                    next_sequence: initialMessages.length,
                    last_message_at: resolveLastMessageAt(initialMessages),
                    created_at: now,
                    updated_at: now,
                    deleted_at: null,
                };

                const insertResult = await this.db.collection(COLLECTION_SESSIONS).insertOne(sessionDoc, { session: mongoSession });
                await this.#insertMessages(mongoSession, insertResult.insertedId, initialMessages, 0, now);
                return {
                    header: structuredClone(header),
                    messages: initialMessages.map(message => structuredClone(message)),
                    integrityToken,
                    version: '1',
                };
            });
        } catch (error) {
            throw translateMongoError(error, { operation: 'create' });
        }
    }

    async getChat(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        try {
            return await withTransaction(this.client, async (mongoSession) => {
                const session = await this.#loadSession(mongoSession, ref);
                if (!session) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                return await this.#buildSnapshot(mongoSession, session);
            });
        } catch (error) {
            throw translateMongoError(error, { operation: 'read' });
        }
    }

    async getChatHeader(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        try {
            const session = await this.#loadSession(undefined, ref);
            if (!session) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }
            return session.metadata;
        } catch (error) {
            throw translateMongoError(error, { operation: 'read' });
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
            const writeResult = await withTransaction(this.client, async (mongoSession) => {
                const session = await this.#loadSession(mongoSession, ref);
                if (!session) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }

                let hash = null;
                if (options.idempotencyKey) {
                    hash = computeRequestHash(ref, messages);
                    const existingRequest = await this.db.collection(COLLECTION_WRITE_REQUESTS).findOne({
                        chat_session_id: session._id,
                        idempotency_key: options.idempotencyKey,
                    }, { session: mongoSession });
                    if (existingRequest) {
                        if (existingRequest.payload_hash !== hash) {
                            throw new ChatDuplicateRequestError('idempotencyKey was already used with a different payload');
                        }
                        const duplicateResult = {
                            duplicate: true,
                            result: existingRequest.result_payload,
                        };
                        if (options.returnSnapshot) {
                            duplicateResult.snapshot = await this.#buildSnapshot(mongoSession, session);
                        }
                        return duplicateResult;
                    }
                }

                if (expectedVersion !== null && Number(session.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while appending messages');
                }

                const startSequence = Number(session.next_sequence);
                const messageCount = Number(session.message_count) + messages.length;
                const nextSequence = startSequence + messages.length;
                const lastMessageAt = resolveLastMessageAt(messages) ?? session.last_message_at;
                const versionFilter = { version: Number(session.version) };

                const updateResult = await this.db.collection(COLLECTION_SESSIONS).findOneAndUpdate(
                    { _id: session._id, deleted_at: null, ...versionFilter },
                    {
                        $set: {
                            next_sequence: nextSequence,
                            message_count: messageCount,
                            last_message_at: lastMessageAt,
                            updated_at: now,
                        },
                        $inc: { version: 1 },
                    },
                    { session: mongoSession, returnDocument: 'after' },
                );

                const reservedSession = this.#requireUpdatedSession(
                    updateResult,
                    'Version conflict while appending messages',
                );

                await this.#insertMessages(mongoSession, session._id, messages, startSequence, now);

                const resultPayload = {
                    version: String(reservedSession.version),
                    messageCount,
                    nextSequence,
                    appendedMessages: messages.map(message => structuredClone(message)),
                    duplicate: false,
                };

                if (options.idempotencyKey) {
                    await this.db.collection(COLLECTION_WRITE_REQUESTS).insertOne({
                        chat_session_id: session._id,
                        idempotency_key: options.idempotencyKey,
                        operation: APPEND_OPERATION,
                        payload_hash: hash,
                        result_payload: resultPayload,
                        created_at: now,
                    }, { session: mongoSession });
                }

                const successResult = { duplicate: false, result: resultPayload };
                if (options.returnSnapshot) {
                    successResult.snapshot = await this.#buildSnapshot(mongoSession, reservedSession);
                }
                return successResult;
            });

            if (options.returnSnapshot) {
                return { ...writeResult.result, duplicate: writeResult.duplicate, snapshot: writeResult.snapshot };
            }
            return { ...writeResult.result, duplicate: writeResult.duplicate };
        } catch (error) {
            throw translateMongoError(error, { operation: 'append' });
        }
    }

    async #saveSnapshotInTransaction(mongoSession, ref, snapshot, options, now) {
        const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : null;
        if (!messages) {
            throw new ChatValidationError('snapshot.messages must be an array');
        }
        const expectedVersion = normalizeVersion(options.expectedVersion);
        const integrityToken = resolveIntegrityToken(snapshot);
        const session = await this.#loadSession(mongoSession, ref);

        if (!session) {
            if (options.createIfMissing !== true) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }

            const sessionDoc = {
                owner_handle: ref.handle,
                scope: ref.scope,
                scope_id: ref.scopeId,
                external_chat_id: ref.chatId,
                metadata: snapshot.header,
                integrity_token: integrityToken,
                version: 1,
                message_count: messages.length,
                next_sequence: messages.length,
                last_message_at: resolveLastMessageAt(messages),
                created_at: now,
                updated_at: now,
                deleted_at: null,
            };

            const insertResult = await this.db.collection(COLLECTION_SESSIONS).insertOne(sessionDoc, { session: mongoSession });
            await this.#insertMessages(mongoSession, insertResult.insertedId, messages, 0, now);
            return {
                header: structuredClone(snapshot.header),
                messages: messages.map(message => structuredClone(message)),
                integrityToken,
                version: '1',
            };
        }

        if (expectedVersion !== null && Number(session.version) !== expectedVersion) {
            throw new ChatConflictError('Version conflict while replacing snapshot');
        }

        await this.#replaceMessages(mongoSession, session._id, messages, now);
        const updated = await this.#updateSessionWithVersion(mongoSession, session, {
            metadata: snapshot.header,
            integrity_token: integrityToken,
            message_count: messages.length,
            next_sequence: messages.length,
            last_message_at: resolveLastMessageAt(messages),
            updated_at: now,
        }, 'Version conflict while replacing snapshot');

        return {
            header: structuredClone(snapshot.header),
            messages: messages.map(message => structuredClone(message)),
            integrityToken,
            version: String(updated.version),
        };
    }

    async saveSnapshot(ref, snapshot, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        const messages = Array.isArray(snapshot?.messages) ? snapshot.messages : null;
        if (!messages) {
            throw new ChatValidationError('snapshot.messages must be an array');
        }
        const now = new Date();

        const runOnce = () => withTransaction(this.client, (mongoSession) =>
            this.#saveSnapshotInTransaction(mongoSession, ref, snapshot, options, now));

        try {
            return await runOnce();
        } catch (error) {
            if (options.createIfMissing === true && getMongoErrorCode(error) === 11000) {
                try {
                    return await runOnce();
                } catch (retryError) {
                    throw translateMongoError(retryError, { operation: 'saveSnapshot' });
                }
            }
            throw translateMongoError(error, { operation: 'saveSnapshot' });
        }
    }

    async getChatInfo(ref, options = {}) {
        this.#assertOpen();
        this.#assertRef(ref);
        try {
            const session = await this.#loadSession(undefined, ref);
            if (!session) {
                throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
            }
            const lastMessage = await this.db.collection(COLLECTION_MESSAGES)
                .find({ chat_session_id: session._id })
                .sort({ sequence: -1 })
                .limit(1)
                .toArray();
            const rawPayload = lastMessage[0]?.raw_payload;
            return {
                file_name: `${ref.chatId}.jsonl`,
                file_id: ref.chatId,
                chat_items: Number(session.message_count),
                last_mes: session.last_message_at?.toISOString?.()
                    ?? session.updated_at?.toISOString?.()
                    ?? new Date().toISOString(),
                mes: rawPayload?.mes ?? '',
                ...(options.withMetadata ? { chat_metadata: session.metadata?.chat_metadata ?? {} } : {}),
                file_size: null,
            };
        } catch (error) {
            throw translateMongoError(error, { operation: 'info' });
        }
    }

    async listChats(ref, options = {}) {
        this.#assertOpen();
        this.#assertScopeRef(ref);
        const limit = this.#normalizeLimit(options.limit);
        const cursor = this.#decodeCursor(options.cursor);

        try {
            const rows = await this.db.collection(COLLECTION_SESSIONS)
                .find({
                    ...scopeIdentityFilter(ref),
                    ...this.#listCursorFilter(cursor),
                })
                .sort({ updated_at: -1, _id: -1 })
                .limit(limit + 1)
                .toArray();

            const hasMore = rows.length > limit;
            const items = rows.slice(0, limit).map(row => this.#mapSessionToListItem(row, options));
            return {
                items,
                nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(rows[items.length - 1]) : null,
            };
        } catch (error) {
            throw translateMongoError(error, { operation: 'list' });
        }
    }

    async searchChats(ref, options = {}) {
        this.#assertOpen();
        this.#assertScopeRef(ref);
        const query = String(options.query ?? '').trim();
        const chatIds = Array.isArray(options.chatIds) ? options.chatIds.map(String) : null;

        try {
            if (!query) {
                if (ref.scope === 'group' && chatIds !== null) {
                    if (chatIds.length === 0) {
                        return { items: [], nextCursor: null };
                    }
                    const limit = this.#normalizeLimit(options.limit);
                    const cursor = this.#decodeCursor(options.cursor);
                    const rows = await this.db.collection(COLLECTION_SESSIONS)
                        .find({
                            ...scopeIdentityFilter(ref),
                            external_chat_id: { $in: chatIds },
                            ...this.#listCursorFilter(cursor),
                        })
                        .sort({ updated_at: -1, _id: -1 })
                        .limit(limit + 1)
                        .toArray();
                    const hasMore = rows.length > limit;
                    const items = rows.slice(0, limit).map(row => this.#mapSessionToListItem(row, options));
                    return {
                        items,
                        nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(rows[items.length - 1]) : null,
                    };
                }
                return this.listChats(ref, { limit: options.limit, cursor: options.cursor, withMetadata: options.withMetadata });
            }

            const limit = this.#normalizeLimit(options.limit);
            const cursor = this.#decodeCursor(options.cursor);
            const scopeFilter = scopeIdentityFilter(ref);
            const escapedQuery = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const messageRegex = new RegExp(escapedQuery, 'i');

            const candidateSessions = await this.db.collection(COLLECTION_SESSIONS).find({
                ...scopeFilter,
                ...(chatIds ? { external_chat_id: { $in: chatIds } } : {}),
            }).project({ _id: 1 }).toArray();
            const candidateSessionIds = candidateSessions.map(row => row._id);

            /** @type {import('mongodb').Document[]} */
            let messageMatches = [];
            if (candidateSessionIds.length > 0) {
                messageMatches = await this.db.collection(COLLECTION_MESSAGES).aggregate([
                    {
                        $match: {
                            chat_session_id: { $in: candidateSessionIds },
                            message_text: messageRegex,
                        },
                    },
                    {
                        $lookup: {
                            from: COLLECTION_SESSIONS,
                            localField: 'chat_session_id',
                            foreignField: '_id',
                            as: 'session',
                        },
                    },
                    { $unwind: '$session' },
                    { $group: { _id: '$session._id', session: { $first: '$session' } } },
                ]).toArray();
            }

            const idQuery = {
                ...scopeFilter,
                external_chat_id: { $regex: escapedQuery, $options: 'i' },
            };
            if (chatIds) {
                const matchingIds = chatIds.filter(id => id.toLowerCase().includes(query.toLowerCase()));
                idQuery.external_chat_id = { $in: matchingIds };
            }
            const idMatches = await this.db.collection(COLLECTION_SESSIONS).find(idQuery).toArray();

            const merged = new Map();
            for (const entry of messageMatches) {
                merged.set(entry.session._id.toString(), entry.session);
            }
            for (const session of idMatches) {
                merged.set(session._id.toString(), session);
            }

            let rows = [...merged.values()].sort((a, b) => {
                const timeDiff = b.updated_at.getTime() - a.updated_at.getTime();
                if (timeDiff !== 0) {
                    return timeDiff;
                }
                return b._id.toString().localeCompare(a._id.toString());
            });

            if (cursor) {
                rows = rows.filter((row) => {
                    if (row.updated_at < cursor.updatedAt) {
                        return true;
                    }
                    if (row.updated_at.getTime() === cursor.updatedAt.getTime()) {
                        return row._id.toString() < cursor.id.toString();
                    }
                    return false;
                });
            }

            const hasMore = rows.length > limit;
            const page = rows.slice(0, limit);
            const items = page.map(row => this.#mapSessionToListItem(row, options));
            return {
                items,
                nextCursor: hasMore && items.length > 0 ? this.#encodeCursor(page[page.length - 1]) : null,
            };
        } catch (error) {
            throw translateMongoError(error, { operation: 'search' });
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
            return await withTransaction(this.client, async (mongoSession) => {
                const source = await this.#loadSession(mongoSession, ref);
                if (!source) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                if (expectedVersion !== null && Number(source.version) !== expectedVersion) {
                    throw new ChatConflictError('Version conflict while renaming chat');
                }

                const destination = await this.db.collection(COLLECTION_SESSIONS).findOne({
                    owner_handle: ref.handle,
                    scope: ref.scope,
                    scope_id: ref.scopeId,
                    external_chat_id: options.newChatId,
                    deleted_at: null,
                }, { session: mongoSession });
                if (destination) {
                    throw new ChatAlreadyExistsError(`Chat already exists: ${options.newChatId}`);
                }

                const updateResult = await this.db.collection(COLLECTION_SESSIONS).updateOne(
                    { _id: source._id, deleted_at: null, version: Number(source.version) },
                    {
                        $set: { external_chat_id: options.newChatId, updated_at: now },
                        $inc: { version: 1 },
                    },
                    { session: mongoSession },
                );
                if (updateResult.matchedCount !== 1) {
                    throw new ChatConflictError('Version conflict while renaming chat');
                }
                return { chatId: options.newChatId };
            });
        } catch (error) {
            throw translateMongoError(error, { operation: 'rename' });
        }
    }

    async deleteChat(ref) {
        this.#assertOpen();
        this.#assertRef(ref);
        const now = new Date();
        try {
            await withTransaction(this.client, async (mongoSession) => {
                const session = await this.#loadSession(mongoSession, ref);
                if (!session) {
                    throw new ChatNotFoundError(`Chat not found: ${ref.chatId}`);
                }
                const updateResult = await this.db.collection(COLLECTION_SESSIONS).updateOne(
                    { _id: session._id, deleted_at: null, version: Number(session.version) },
                    {
                        $set: { deleted_at: now, updated_at: now },
                        $inc: { version: 1 },
                    },
                    { session: mongoSession },
                );
                if (updateResult.matchedCount !== 1) {
                    throw new ChatConflictError('Version conflict while deleting chat');
                }
            });
        } catch (error) {
            throw translateMongoError(error, { operation: 'delete' });
        }
    }
}
