import { describe, test, expect, jest } from '@jest/globals';

import { PostgresChatStore } from '../src/chat-storage/providers/postgres-chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../src/chat-storage/chat-storage-errors.js';
import {
    CONSTRAINT_MAP,
    translatePostgresError,
} from '../src/chat-storage/postgres/postgres-error-translation.js';
import { withRetryingTransaction } from '../src/chat-storage/postgres/postgres-transaction.js';

function makePool(handler) {
    const sql = [];
    let released = 0;
    const client = {
        query: async (text, params = []) => {
            sql.push({ text: String(text), params });
            return handler(String(text), params);
        },
        release: () => {
            released++;
        },
    };
    return {
        sql,
        released: () => released,
        connect: async () => client,
        end: async () => {},
    };
}

const ref = { handle: 'u', scope: 'character', scopeId: 'c', chatId: 'chat-a' };

describe('PostgresChatStore unit', () => {
    test('maps logical reference and returns preserved raw payload', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: '1', metadata: { chat_metadata: { integrity: 't' } }, integrity_token: 't', version: 3 }] };
            }
            if (sql.includes('FROM chat_messages')) {
                return { rows: [{ raw_payload: { mes: 'x', swipes: ['x'], extra: { foo: 1 }, unknown: true } }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        const snapshot = await store.getChat(ref);
        expect(snapshot.header.chat_metadata.integrity).toBe('t');
        expect(snapshot.messages[0].swipes).toEqual(['x']);
        expect(snapshot.messages[0].unknown).toBe(true);
        expect(pool.released()).toBe(1);
    });

    test('translates rename destination conflict to already exists', async () => {
        const pool = makePool((sql, params) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions') && sql.includes('external_chat_id = $4') && sql.includes('FOR UPDATE')) {
                if (params[3] === 'chat-a') {
                    return { rows: [{ id: '1', version: 1 }] };
                }
                return { rows: [{ id: '2' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        });
        const store = new PostgresChatStore({ pool });
        await expect(store.renameChat(ref, { newChatId: 'taken' })).rejects.toBeInstanceOf(ChatAlreadyExistsError);
    });

    test('delete missing chat returns ChatNotFoundError', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'ROLLBACK') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await expect(store.deleteChat(ref)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('append idempotency key reused with different payload conflicts', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'ROLLBACK') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: 's1', version: 1, next_sequence: 0, message_count: 0, last_message_at: null }] };
            }
            if (sql.includes('FROM chat_write_requests')) {
                return { rowCount: 1, rows: [{ request_hash: 'different', result_payload: {} }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await expect(store.appendMessages(ref, [{ mes: 'hi', is_user: true }], { idempotencyKey: 'k1' }))
            .rejects.toBeInstanceOf(ChatDuplicateRequestError);
    });

    test('append with expectedVersion mismatch returns conflict', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'ROLLBACK') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: 's1', version: 4, next_sequence: 0, message_count: 0, last_message_at: null }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await expect(store.appendMessages(ref, [{ mes: 'x' }], { expectedVersion: 3 }))
            .rejects.toBeInstanceOf(ChatConflictError);
    });

    test('append does not read full history by default', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: 's1', version: 1, next_sequence: 0, message_count: 0, last_message_at: null, metadata: {}, integrity_token: null }] };
            }
            if (sql.includes('FROM chat_write_requests')) {
                return { rows: [], rowCount: 0 };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 2 }] };
            }
            if (sql.includes('SELECT raw_payload') && sql.includes('FROM chat_messages')) {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_messages')) {
                return { rows: [] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 2 }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        const result = await store.appendMessages(ref, [{ mes: 'x', is_user: true }], { idempotencyKey: 'k1' });
        expect(result.appendedMessages).toHaveLength(1);
        const normalized = pool.sql.map(entry => entry.text.replace(/\s+/g, ' ').trim());
        const selectHistory = normalized.filter(sqlText => sqlText.includes('SELECT raw_payload FROM chat_messages'));
        expect(selectHistory).toHaveLength(0);
    });

    test('append returns snapshot only when explicitly requested', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return {
                    rows: [{ id: 's1', version: 2, next_sequence: 0, message_count: 0, last_message_at: null, metadata: {}, integrity_token: null, updated_at: new Date() }],
                };
            }
            if (sql.includes('FROM chat_write_requests')) {
                return { rowCount: 0, rows: [] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 3 }] };
            }
            if (sql.includes('SELECT raw_payload')) {
                return { rows: [{ raw_payload: { mes: 'x' } }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        const result = await store.appendMessages(ref, [{ mes: 'x', is_user: true }], { returnSnapshot: true });
        expect(result.snapshot.messages).toHaveLength(1);
        const normalized = pool.sql.map(entry => entry.text.replace(/\s+/g, ' ').trim());
        expect(normalized.filter(sql => sql.includes('SELECT raw_payload FROM chat_messages')).length).toBe(1);
    });

    test('search query is parameterized', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('WITH matched AS')) {
                return { rows: [] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await store.searchChats(ref, { query: 'x\' OR 1=1 --' });
        const call = pool.sql.find(entry => entry.text.includes('WITH matched AS'));
        expect(call.params[3]).toBe('%x\' OR 1=1 --%');
        expect(call.text).toContain('ILIKE $4');
    });

    test('getChatHeader does not query chat_messages', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: '1', metadata: { user_name: 'unused' }, version: 1 }] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await store.getChatHeader(ref);
        expect(pool.sql.some(entry => entry.text.includes('chat_messages'))).toBe(false);
    });

    test('same-key duplicate append ignores stale expectedVersion and returns original result', async () => {
        let phase = 0;
        /** @type {{ request_hash: string, result_payload: any } | null} */
        let storedRequest = null;
        const pool = makePool((sql, params) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                const version = phase === 0 ? 1 : 10;
                return { rows: [{ id: 's1', version, next_sequence: 0, message_count: 0, last_message_at: null, metadata: {}, integrity_token: null, updated_at: new Date() }] };
            }
            if (sql.includes('FROM chat_write_requests')) {
                return storedRequest ? { rowCount: 1, rows: [storedRequest] } : { rowCount: 0, rows: [] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: phase === 0 ? 2 : 11 }] };
            }
            if (sql.includes('INSERT INTO chat_write_requests')) {
                storedRequest = { request_hash: params[3], result_payload: JSON.parse(params[4]) };
                return { rows: [] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        const first = await store.appendMessages(ref, [{ mes: 'x' }], { idempotencyKey: 'dup', expectedVersion: 1 });
        phase = 1;
        const duplicate = await store.appendMessages(ref, [{ mes: 'x' }], { idempotencyKey: 'dup', expectedVersion: 1 });
        expect(first.duplicate).toBe(false);
        expect(duplicate.duplicate).toBe(true);
        expect(duplicate.version).toBe(first.version);
    });

    test('invalid cursor produces ChatValidationError', async () => {
        const pool = makePool(() => ({ rows: [] }));
        const store = new PostgresChatStore({ pool });
        await expect(store.listChats({ handle: 'u', scope: 'character', scopeId: 'c' }, { cursor: 'not-base64' }))
            .rejects.toBeInstanceOf(ChatValidationError);
    });

    test('list/search validate limits before SQL', async () => {
        const pool = makePool(() => ({ rows: [] }));
        const store = new PostgresChatStore({ pool });
        const scopeRef = { handle: 'u', scope: 'character', scopeId: 'c' };
        await expect(store.listChats(scopeRef, { limit: 0 })).rejects.toBeInstanceOf(ChatValidationError);
        await expect(store.searchChats(scopeRef, { query: 'x', limit: -1 })).rejects.toBeInstanceOf(ChatValidationError);
        await expect(store.listChats(scopeRef, { limit: 1.5 })).rejects.toBeInstanceOf(ChatValidationError);
        await expect(store.searchChats(scopeRef, { query: 'x', limit: 'abc' })).rejects.toBeInstanceOf(ChatValidationError);
        expect(pool.sql).toHaveLength(0);
    });

    test('create forced replacement avoids post-write history reload', async () => {
        const pool = makePool((sql, params) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: 's1', version: 1, metadata: {}, integrity_token: null }] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 2 }] };
            }
            if (sql.includes('SELECT raw_payload FROM chat_messages')) {
                throw new Error('unexpected history read');
            }
            if (sql.includes('INSERT INTO chat_messages')) {
                return { rows: [] };
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await store.createChat(ref, { chat_metadata: {} }, { force: true, initialMessages: [{ mes: 'm1' }] });
    });

    test('saveSnapshot avoids post-write history reload', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                return { rows: [{ id: 's1', version: 1 }] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 2 }] };
            }
            if (sql.includes('SELECT raw_payload FROM chat_messages')) {
                throw new Error('unexpected history read');
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await store.saveSnapshot(ref, { header: { chat_metadata: {} }, messages: [{ mes: 'm1' }] });
    });
});

describe('Postgres helper translation and retries', () => {
    test('error translation maps duplicate key to already exists', () => {
        const error = Object.assign(new Error('dup'), { code: '23505' });
        expect(translatePostgresError(error)).toBeInstanceOf(ChatAlreadyExistsError);
    });

    test('error translation maps constraint-specific failures', () => {
        expect(translatePostgresError(Object.assign(new Error('dup1'), { code: '23505', constraint: CONSTRAINT_MAP.writeRequestKey })))
            .toBeInstanceOf(ChatDuplicateRequestError);
        expect(translatePostgresError(Object.assign(new Error('dup2'), { code: '23505', constraint: CONSTRAINT_MAP.messageSequence })))
            .toBeInstanceOf(ChatConflictError);
        expect(translatePostgresError(Object.assign(new Error('bad'), { code: '23502' })))
            .toBeInstanceOf(ChatValidationError);
    });

    test('client release occurs after operation failure', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('FROM chat_sessions')) {
                throw Object.assign(new Error('connection lost'), { code: '08006' });
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        await expect(store.getChat(ref)).rejects.toThrow();
        expect(pool.released()).toBe(1);
    });

    test('retries transient 40001 in transaction helper path', async () => {
        let attempts = 0;
        const pool = makePool((sql) => {
            if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.includes('FROM chat_sessions')) {
                attempts++;
                if (attempts === 1) {
                    throw Object.assign(new Error('serialization failure'), { code: '40001' });
                }
                return { rows: [{ id: '1', metadata: {}, integrity_token: null, version: 1 }] };
            }
            if (sql.includes('FROM chat_messages')) {
                return { rows: [] };
            }
            if (sql.includes('UPDATE chat_sessions')) {
                return { rows: [{ version: 2 }] };
            }
            return { rows: [] };
        });
        const sleep = jest.fn(async () => {});
        const store = new PostgresChatStore({ pool, transactionRetries: 2, sleep });
        await store.saveSnapshot(ref, { header: {}, messages: [] });
        expect(sleep).toHaveBeenCalledTimes(1);
    });

    test('retries transient 40P01 and then fails after exhaustion', async () => {
        const pool = makePool((sql) => {
            if (sql === 'BEGIN') {
                throw Object.assign(new Error('deadlock'), { code: '40P01' });
            }
            return { rows: [] };
        });
        const sleep = jest.fn(async () => {});
        await expect(withRetryingTransaction(pool, async () => ({}), { maxRetries: 2, sleep }))
            .rejects.toThrow('deadlock');
        expect(sleep).toHaveBeenCalledTimes(1);
        expect(pool.released()).toBe(2);
    });

    test('does not retry non-transient errors', async () => {
        let attempts = 0;
        const pool = makePool((sql) => {
            if (sql === 'BEGIN') {
                attempts++;
                throw Object.assign(new Error('invalid payload'), { code: '22P02' });
            }
            return { rows: [] };
        });
        await expect(withRetryingTransaction(pool, async () => ({}), { maxRetries: 3 })).rejects.toThrow('invalid payload');
        expect(attempts).toBe(1);
    });

    test('store-owned pool closes exactly once', async () => {
        const pool = makePool(() => ({ rows: [] }));
        let endCalls = 0;
        pool.end = async () => { endCalls++; };
        const store = new PostgresChatStore({ pool, ownPool: true });
        await store.close();
        await store.close();
        expect(endCalls).toBe(1);
    });

    test('caller-owned pool is not closed by store.close', async () => {
        const pool = makePool(() => ({ rows: [] }));
        let endCalls = 0;
        pool.end = async () => { endCalls++; };
        const store = new PostgresChatStore({ pool, ownPool: false });
        await store.close();
        expect(endCalls).toBe(0);
    });

    test('pool connection failure becomes unavailable error', async () => {
        const pool = {
            connect: async () => {
                throw Object.assign(new Error('cannot connect'), { code: '08001' });
            },
            end: async () => {},
        };
        const store = new PostgresChatStore({ pool });
        await expect(store.getChat(ref)).rejects.toBeInstanceOf(ChatStorageUnavailableError);
    });

    test('empty group search honors chatIds with pagination', async () => {
        const pool = makePool((sql, params) => {
            if (sql.includes('external_chat_id = ANY') && sql.includes('LIMIT')) {
                return {
                    rows: [
                        { external_chat_id: 'gc1', message_count: 1, last_message_at: new Date('2026-01-02T00:00:00.000Z'), updated_at: new Date('2026-01-02T00:00:00.000Z'), id: '2' },
                        { external_chat_id: 'gc2', message_count: 1, last_message_at: new Date('2026-01-01T00:00:00.000Z'), updated_at: new Date('2026-01-01T00:00:00.000Z'), id: '1' },
                    ],
                };
            }
            if (sql.includes('FROM chat_sessions') && sql.includes('LIMIT') && !sql.includes('ANY')) {
                throw new Error('listChats should not be called for empty group chatIds search');
            }
            return { rows: [] };
        });
        const store = new PostgresChatStore({ pool });
        const scopeRef = { handle: 'u', scope: 'group', scopeId: 'g1' };
        const empty = await store.searchChats(scopeRef, { query: '', chatIds: [] });
        expect(empty.items).toEqual([]);
        const page = await store.searchChats(scopeRef, { query: '', chatIds: ['gc1', 'gc2'], limit: 2 });
        expect(page.items.map(item => item.file_id)).toEqual(['gc1', 'gc2']);
        const paginatedQuery = pool.sql.find(entry => entry.text.includes('ANY') && entry.text.includes('LIMIT'));
        expect(paginatedQuery?.params?.[6]).toBe(3);
        expect(pool.released()).toBeGreaterThan(0);
    });
});
