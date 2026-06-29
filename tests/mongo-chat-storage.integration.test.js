import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';

import {
    assertSafeTestMongoUrl,
    createIsolatedMongoDatabase,
    createMongoDatabaseName,
    dropIsolatedMongoDatabase,
} from './helpers/mongo-isolated-database.js';

const testMongoUrl = process.env.TEST_MONGODB_URL;

if (testMongoUrl) {
    assertSafeTestMongoUrl(testMongoUrl);
}

const describeMongoIntegration = testMongoUrl ? describe : describe.skip;

describeMongoIntegration('mongo chat storage integration', () => {
    /** @type {import('mongodb').MongoClient | null} */
    let client;
    /** @type {import('mongodb').Db | null} */
    let db;
    /** @type {import('../src/chat-storage/providers/mongo-chat-store.js').MongoChatStore | null} */
    let store;
    /** @type {string} */
    let databaseName;

    beforeEach(async () => {
        databaseName = createMongoDatabaseName('chat_mongo_int');
        const resources = await createIsolatedMongoDatabase(testMongoUrl, databaseName);
        client = resources.client;
        db = resources.db;
        const { MongoChatStore } = await import('../src/chat-storage/providers/mongo-chat-store.js');
        store = new MongoChatStore({ client, db });
    });

    afterEach(async () => {
        if (store && typeof store.shutdown === 'function') {
            await store.shutdown();
            store = null;
        }
        await dropIsolatedMongoDatabase({ client, databaseName });
        client = null;
        db = null;
        databaseName = '';
    });

    test('owner isolation prevents cross-handle reads', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const refA = createCharacterChatRef('owner-a', 'Makima', `iso-${Date.now()}`);
        const refB = createCharacterChatRef('owner-b', 'Makima', refA.chatId);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(refA, header, { initialMessages: [{ mes: 'secret', is_user: true }] });
        const { ChatNotFoundError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(store.getChat(refB)).rejects.toBeInstanceOf(ChatNotFoundError);
        await store.deleteChat(refA);
    });

    test('concurrent append preserves all messages with unique sequences', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('conc-user', 'Makima', `conc-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        const results = await Promise.all([...Array(10)].map((_, index) => store.appendMessages(ref, [{
            name: index % 2 === 0 ? 'User' : 'Makima',
            mes: `m-${index}`,
            is_user: index % 2 === 0,
            send_date: new Date(Date.now() + index).toISOString(),
        }])));
        expect(results).toHaveLength(10);
        expect(results.every(result => result.duplicate === false)).toBe(true);

        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(10);
        const messageTexts = loaded.messages.map(message => message.mes).sort();
        expect(messageTexts).toEqual([...Array(10)].map((_, index) => `m-${index}`).sort());

        const session = await db.collection('chat_sessions').findOne({
            owner_handle: ref.handle,
            external_chat_id: ref.chatId,
        });
        expect(session.message_count).toBe(10);
        expect(session.next_sequence).toBe(10);

        const messageRows = await db.collection('chat_messages').find({ chat_session_id: session._id }).toArray();
        const sequences = messageRows.map(row => row.sequence).sort((a, b) => a - b);
        expect(sequences).toEqual([...Array(10)].map((_, index) => index));
        expect(new Set(sequences).size).toBe(10);

        await store.deleteChat(ref);
    });

    test('sequential same-key idempotency replays stored result', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('idem-user', 'Makima', `idem-seq-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        const message = [{ mes: 'once', is_user: true }];
        const first = await store.appendMessages(ref, message, { idempotencyKey: 'idem-1' });
        const second = await store.appendMessages(ref, message, { idempotencyKey: 'idem-1' });
        expect(second.duplicate).toBe(true);
        expect(second.messageCount).toBe(first.messageCount);
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(1);
        await store.deleteChat(ref);
    });

    test('concurrent same-key idempotency stores messages only once', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('idem-user', 'Makima', `idem-conc-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        const message = [{ mes: 'parallel-once', is_user: true }];
        const results = await Promise.all([...Array(5)].map(() => store.appendMessages(ref, message, { idempotencyKey: 'idem-conc' })));
        expect(results.some(result => result.duplicate === false)).toBe(true);
        expect(results.filter(result => result.duplicate === true).length).toBeGreaterThanOrEqual(1);
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(1);
        expect(loaded.messages[0].mes).toBe('parallel-once');
        await store.deleteChat(ref);
    });

    test('same idempotency key with different payload conflicts', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const { ChatDuplicateRequestError } = await import('../src/chat-storage/chat-storage-errors.js');
        const ref = createCharacterChatRef('idem-user', 'Makima', `idem-diff-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        await store.appendMessages(ref, [{ mes: 'first', is_user: true }], { idempotencyKey: 'idem-diff' });
        await expect(store.appendMessages(ref, [{ mes: 'second', is_user: true }], { idempotencyKey: 'idem-diff' }))
            .rejects.toBeInstanceOf(ChatDuplicateRequestError);
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(1);
        expect(loaded.messages[0].mes).toBe('first');
        await store.deleteChat(ref);
    });

    test('same idempotency key with returnSnapshot returns snapshot on replay', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('idem-user', 'Makima', `idem-snap-${Date.now()}`);
        const header = { chat_metadata: { integrity: 'snap-token' }, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        const message = [{ mes: 'snapshot', is_user: true }];
        const first = await store.appendMessages(ref, message, { idempotencyKey: 'idem-snap', returnSnapshot: true });
        expect(first.snapshot).toBeDefined();
        expect(first.snapshot.messages).toHaveLength(1);

        const replay = await store.appendMessages(ref, message, { idempotencyKey: 'idem-snap', returnSnapshot: true });
        expect(replay.duplicate).toBe(true);
        expect(replay.snapshot).toBeDefined();
        expect(replay.snapshot.messages).toHaveLength(1);
        expect(replay.snapshot.messages[0].mes).toBe('snapshot');
        await store.deleteChat(ref);
    });

    test('concurrent createIfMissing saveSnapshot keeps a single coherent snapshot', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const { ChatAlreadyExistsError, ChatConflictError } = await import('../src/chat-storage/chat-storage-errors.js');
        const ref = createCharacterChatRef('snap-race', 'Makima', `snap-race-${Date.now()}`);
        const snapshotA = {
            header: { chat_metadata: { integrity: 'snap-a' }, user_name: 'unused', character_name: 'unused' },
            messages: [
                { mes: 'alpha-one', is_user: true },
                { mes: 'alpha-two', is_user: false },
            ],
            version: null,
        };
        const snapshotB = {
            header: { chat_metadata: { integrity: 'snap-b' }, user_name: 'unused', character_name: 'unused' },
            messages: [
                { mes: 'beta-one', is_user: true },
                { mes: 'beta-two', is_user: false },
            ],
            version: null,
        };

        const outcomes = await Promise.allSettled([
            store.saveSnapshot(ref, snapshotA, { createIfMissing: true }),
            store.saveSnapshot(ref, snapshotB, { createIfMissing: true }),
        ]);

        for (const outcome of outcomes) {
            if (outcome.status === 'rejected') {
                const error = outcome.reason;
                expect(
                    error instanceof ChatConflictError
                    || error instanceof ChatAlreadyExistsError,
                ).toBe(true);
                expect(String(error)).not.toMatch(/MongoServerError|E11000|MongoError/i);
            }
        }

        const fulfilled = outcomes.filter(outcome => outcome.status === 'fulfilled');
        expect(fulfilled.length).toBeGreaterThanOrEqual(1);

        const activeSessions = await db.collection('chat_sessions').find({
            owner_handle: ref.handle,
            scope: ref.scope,
            scope_id: ref.scopeId,
            external_chat_id: ref.chatId,
            deleted_at: null,
        }).toArray();
        expect(activeSessions).toHaveLength(1);

        const loaded = await store.getChat(ref);
        const texts = loaded.messages.map(message => message.mes);
        const snapshotATexts = snapshotA.messages.map(message => message.mes);
        const snapshotBTexts = snapshotB.messages.map(message => message.mes);
        const matchesA = texts.length === snapshotATexts.length
            && texts.every((text, index) => text === snapshotATexts[index]);
        const matchesB = texts.length === snapshotBTexts.length
            && texts.every((text, index) => text === snapshotBTexts[index]);
        expect(matchesA || matchesB).toBe(true);
        expect(!(matchesA && matchesB)).toBe(true);

        await store.deleteChat(ref);
    });

    test('search finds full word matches', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('search-user', 'Makima', `search-full-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [{ mes: 'needle in haystack', is_user: true }] });
        const scopeRef = { handle: ref.handle, scope: ref.scope, scopeId: ref.scopeId };
        const results = await store.searchChats(scopeRef, { query: 'needle' });
        expect(results.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });

    test('search finds partial word matches', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('search-user', 'Makima', `search-part-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [{ mes: 'supercalifragilistic', is_user: true }] });
        const scopeRef = { handle: ref.handle, scope: ref.scope, scopeId: ref.scopeId };
        const results = await store.searchChats(scopeRef, { query: 'fragil' });
        expect(results.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });

    test('search finds Cyrillic substring matches', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('search-user', 'Makima', `search-cyr-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [{ mes: 'Привет мир', is_user: true }] });
        const scopeRef = { handle: ref.handle, scope: ref.scope, scopeId: ref.scopeId };
        const results = await store.searchChats(scopeRef, { query: 'мир' });
        expect(results.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });

    test('search respects chatIds filter for group scope', async () => {
        const { createGroupChatRef, createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = Date.now();
        const refA = createGroupChatRef('search-user', `group-${suffix}`, `g-a-${suffix}`);
        const refB = createGroupChatRef('search-user', `group-${suffix}`, `g-b-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(refA, header, { initialMessages: [{ mes: 'alpha keyword', is_user: true }] });
        await store.createChat(refB, header, { initialMessages: [{ mes: 'beta keyword', is_user: true }] });
        const scopeRef = createChatScopeRef('search-user', 'group', `group-${suffix}`);
        const filtered = await store.searchChats(scopeRef, { query: 'keyword', chatIds: [refA.chatId] });
        expect(filtered.items.some(item => item.file_id === refA.chatId)).toBe(true);
        expect(filtered.items.some(item => item.file_id === refB.chatId)).toBe(false);
        await store.deleteChat(refA);
        await store.deleteChat(refB);
    });

    test('search stop words still match via substring', async () => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('search-user', 'Makima', `search-stop-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [{ mes: 'the quick brown fox', is_user: true }] });
        const scopeRef = { handle: ref.handle, scope: ref.scope, scopeId: ref.scopeId };
        const results = await store.searchChats(scopeRef, { query: 'the' });
        expect(results.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });
});

if (!testMongoUrl) {
    test('mongo integration suite skipped without TEST_MONGODB_URL', () => {
        expect(testMongoUrl).toBeUndefined();
    });
}
