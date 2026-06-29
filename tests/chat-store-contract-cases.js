import { expect } from '@jest/globals';

/**
 * @typedef {import('../src/chat-storage/chat-store.js').ChatStore} ChatStore
 */

const user = (mes, extra = {}) => ({ name: 'User', is_user: true, mes, ...extra });
const assistant = (mes, extra = {}) => ({ name: 'Makima', is_user: false, mes, ...extra });

/**
 * @param {() => ChatStore} getStore
 * @param {string} label
 * @param {(suffix: string) => Promise<import('../src/chat-storage/chat-store.js').ChatRef>} buildRef
 */
export function registerCharacterContractTests(getStore, label, buildRef) {
    test(`[${label}] 1. create empty character chat`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `empty-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const created = await store.createChat(ref, header);
        expect(created.messages).toEqual([]);
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toEqual([]);
        await store.deleteChat(ref);
    });

    test(`[${label}] 2. create with initial messages`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-initial`);
        const header = { chat_metadata: { integrity: 'init-1' }, user_name: 'unused', character_name: 'unused' };
        const messages = [
            { name: 'User', is_user: true, mes: 'hello' },
            { name: 'Makima', is_user: false, mes: 'world' },
        ];
        await store.createChat(ref, header, { initialMessages: messages });
        const loaded = await store.getChat(ref);
        expect(loaded.messages.map(message => message.mes)).toEqual(['hello', 'world']);
        await store.deleteChat(ref);
    });

    test(`[${label}] 3. legacy first save with createIfMissing true`, async () => {
        const store = getStore();
        const { ChatNotFoundError } = await import('../src/chat-storage/chat-storage-errors.js');
        const ref = await buildRef(`${label}-legacy`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await expect(store.saveSnapshot(ref, { header, messages: [], version: null }))
            .rejects.toBeInstanceOf(ChatNotFoundError);
        await store.saveSnapshot(ref, { header, messages: [], version: null }, { createIfMissing: true });
        await expect(store.getChat(ref)).resolves.toBeTruthy();
        await store.deleteChat(ref);
    });

    test(`[${label}] 4. complete chat load`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-load`);
        const header = { chat_metadata: { integrity: 'load-1' }, user_name: 'unused', character_name: 'unused' };
        const messages = [{ name: 'User', is_user: true, mes: 'alpha' }];
        await store.createChat(ref, header, { initialMessages: messages });
        const loaded = await store.getChat(ref);
        expect(loaded.header.chat_metadata.integrity).toBe('load-1');
        expect(loaded.messages[0].mes).toBe('alpha');
        await store.deleteChat(ref);
    });

    test(`[${label}] 5. lightweight header load`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-header`);
        const header = { chat_metadata: { integrity: 'hdr-1' }, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [user('hidden')] });
        const headerOnly = await store.getChatHeader(ref);
        expect(headerOnly.chat_metadata.integrity).toBe('hdr-1');
        await store.deleteChat(ref);
    });

    test(`[${label}] 6. snapshot replacement`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-replace`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const created = await store.createChat(ref, header, {
            initialMessages: [user('one'), assistant('two')],
        });
        await store.saveSnapshot(ref, {
            header,
            messages: [user('only')],
            version: created.version ?? null,
        }, { force: true });
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(1);
        expect(loaded.messages[0].mes).toBe('only');
        await store.deleteChat(ref);
    });

    test(`[${label}] 7. efficient append`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-append`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const created = await store.createChat(ref, header, {
            initialMessages: [user('seed')],
        });
        const appended = await store.appendMessages(ref, [assistant('added')], {
            expectedVersion: created.version,
        });
        expect(appended.messageCount).toBe(2);
        const loaded = await store.getChat(ref);
        expect(loaded.messages.map(message => message.mes)).toEqual(['seed', 'added']);
        await store.deleteChat(ref);
    });

    test(`[${label}] 8. chat info`, async () => {
        const store = getStore();
        const ref = await buildRef(`${label}-info`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, {
            initialMessages: [user('preview text')],
        });
        const info = await store.getChatInfo(ref);
        expect(info.file_id).toBe(ref.chatId);
        expect(info.chat_items).toBe(1);
        expect(info.mes).toBe('preview text');
        await store.deleteChat(ref);
    });

    test(`[${label}] 9. character listing`, async () => {
        const store = getStore();
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const scopeRef = createChatScopeRef('contract-user', 'character', 'Makima');
        const ref = await buildRef(`list-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [user('listed')] });
        const listed = await store.listChats(scopeRef);
        expect(listed.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });

    test(`[${label}] 10. character search`, async () => {
        const store = getStore();
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const scopeRef = createChatScopeRef('contract-user', 'character', 'Makima');
        const ref = await buildRef(`search-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [user('needle-phrase')] });
        const searched = await store.searchChats(scopeRef, { query: 'needle' });
        expect(searched.items.some(item => item.file_id === ref.chatId)).toBe(true);
        await store.deleteChat(ref);
    });
}

/**
 * @param {() => ChatStore} getStore
 * @param {string} label
 */
export function registerSharedContractTests(getStore, label) {
    registerCharacterContractTests(getStore, label, async (suffix) => {
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        return createCharacterChatRef('contract-user', 'Makima', `${suffix}-${Date.now()}`);
    });

    test(`[${label}] 11. group chat identity with real groupId and chatId`, async () => {
        const store = getStore();
        const { createGroupChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createGroupChatRef('contract-user', `group-${suffix}`, `chat-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, { initialMessages: [user('group msg')] });
        const loaded = await store.getChat(ref);
        expect(loaded.messages[0].mes).toBe('group msg');
        await store.deleteChat(ref);
    });

    test(`[${label}] 12. group listing/search using allowed chat IDs`, async () => {
        const store = getStore();
        const { createGroupChatRef, createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const refA = createGroupChatRef('contract-user', `group-${suffix}`, `g-a-${suffix}`);
        const refB = createGroupChatRef('contract-user', `group-${suffix}`, `g-b-${suffix}`);
        await store.createChat(refA, header, { initialMessages: [{ name: 'User', mes: 'alpha message' }] });
        await store.createChat(refB, header, { initialMessages: [{ name: 'Bot', mes: 'beta message' }] });
        const scopeRef = createChatScopeRef('contract-user', 'group', `group-${suffix}`);
        const empty = await store.searchChats(scopeRef, { query: '', chatIds: [] });
        expect(empty.items).toEqual([]);
        const one = await store.searchChats(scopeRef, { query: '', chatIds: [`g-a-${suffix}`] });
        expect(one.items.map(item => item.file_id)).toEqual([`g-a-${suffix}`]);
        const text = await store.searchChats(scopeRef, {
            query: 'beta',
            chatIds: [`g-a-${suffix}`, `g-b-${suffix}`],
        });
        expect(text.items.map(item => item.file_id)).toEqual([`g-b-${suffix}`]);
        await store.deleteChat(refA);
        await store.deleteChat(refB);
    });

    test(`[${label}] 13. rename`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `rename-src-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const created = await store.createChat(ref, header, { initialMessages: [user('keep')] });
        await store.renameChat(ref, { newChatId: `rename-dst-${suffix}`, expectedVersion: created.version });
        const renamedRef = createCharacterChatRef('contract-user', 'Makima', `rename-dst-${suffix}`);
        const loaded = await store.getChat(renamedRef);
        expect(loaded.messages[0].mes).toBe('keep');
        await store.deleteChat(renamedRef);
    });

    test(`[${label}] 14. delete`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const { ChatNotFoundError } = await import('../src/chat-storage/chat-storage-errors.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `delete-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        await store.deleteChat(ref);
        await expect(store.getChat(ref)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test(`[${label}] 15. cursor pagination`, async () => {
        const store = getStore();
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const scopeRef = createChatScopeRef('contract-user', 'character', 'Makima');
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const chatIds = [];
        for (const id of ['page-a', 'page-b', 'page-c']) {
            const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
            const ref = createCharacterChatRef('contract-user', 'Makima', `${id}-${suffix}`);
            chatIds.push(ref.chatId);
            await store.createChat(ref, header, { initialMessages: [user(`content ${id}`)] });
        }
        const allListed = [];
        let listCursor = null;
        do {
            const page = await store.listChats(scopeRef, { limit: 1, cursor: listCursor ?? undefined });
            allListed.push(...page.items.map(item => item.file_id));
            listCursor = page.nextCursor;
        } while (listCursor);
        expect(allListed.sort()).toEqual(chatIds.sort());
        for (const chatId of chatIds) {
            const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
            await store.deleteChat(createCharacterChatRef('contract-user', 'Makima', chatId));
        }
    });

    test(`[${label}] 16. unknown fields preserved`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `unknown-${suffix}`);
        const header = {
            chat_metadata: { integrity: 'x-1', unknown: { a: 1 } },
            user_name: 'unused',
            character_name: 'unused',
        };
        await store.createChat(ref, header, {
            initialMessages: [user('hello', { custom_field: 42 })],
        });
        const loaded = await store.getChat(ref);
        expect(loaded.header.chat_metadata.unknown.a).toBe(1);
        expect(loaded.messages[0].custom_field).toBe(42);
        await store.deleteChat(ref);
    });

    test(`[${label}] 17. swipes and swipe metadata preserved`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `swipes-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, {
            initialMessages: [{
                mes: 'hello',
                is_user: false,
                swipes: ['hello', 'hi'],
                swipe_info: [{ send_date: '2026-01-01T00:00:00.000Z' }],
            }],
        });
        const loaded = await store.getChat(ref);
        expect(loaded.messages[0].swipes).toEqual(['hello', 'hi']);
        expect(loaded.messages[0].swipe_info).toHaveLength(1);
        await store.deleteChat(ref);
    });

    test(`[${label}] 18. consecutive same-role messages preserved`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `same-role-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, {
            initialMessages: [
                user('user one'),
                user('user two'),
            ],
        });
        const loaded = await store.getChat(ref);
        expect(loaded.messages.map(message => message.mes)).toEqual(['user one', 'user two']);
        await store.deleteChat(ref);
    });

    test(`[${label}] 19. optimistic concurrency`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const { ChatConflictError } = await import('../src/chat-storage/chat-storage-errors.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `version-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const created = await store.createChat(ref, header, { initialMessages: [user('v0')] });
        if (created.version === null || created.version === undefined) {
            await store.deleteChat(ref);
            return;
        }
        await store.appendMessages(ref, [assistant('v1')], { expectedVersion: created.version });
        await expect(store.appendMessages(ref, [assistant('stale')], {
            expectedVersion: created.version,
        })).rejects.toBeInstanceOf(ChatConflictError);
        await store.deleteChat(ref);
    });

    test(`[${label}] 20. idempotency`, async () => {
        const store = getStore();
        if (!store.capabilities.idempotency) {
            return;
        }
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `idem-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        const first = await store.appendMessages(ref, [user('once')], { idempotencyKey: 'k-1' });
        const duplicate = await store.appendMessages(ref, [user('once')], {
            idempotencyKey: 'k-1',
            expectedVersion: first.version,
        });
        expect(first.messageCount).toBe(1);
        expect(duplicate.messageCount).toBe(1);
        expect(duplicate.duplicate).toBe(true);
        await store.deleteChat(ref);
    });

    test(`[${label}] 21. concurrent same-chat appends`, async () => {
        const store = getStore();
        if (store.name === 'jsonl') {
            return;
        }
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const ref = createCharacterChatRef('contract-user', 'Makima', `conc-same-${suffix}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header);
        await Promise.all([...Array(10)].map((_, index) => store.appendMessages(ref, [{
            name: index % 2 === 0 ? 'User' : 'Makima',
            mes: `m-${index}`,
            is_user: index % 2 === 0,
            send_date: new Date(Date.now() + index).toISOString(),
        }])));
        const loaded = await store.getChat(ref);
        expect(loaded.messages).toHaveLength(10);
        await store.deleteChat(ref);
    });

    test(`[${label}] 22. concurrent different-chat appends`, async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const suffix = `${label}-${Date.now()}`;
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        const refs = ['a', 'b', 'c'].map(id =>
            createCharacterChatRef('contract-user', 'Makima', `conc-diff-${id}-${suffix}`),
        );
        await Promise.all(refs.map(ref => store.createChat(ref, header)));
        await Promise.all(refs.map((ref, index) => store.appendMessages(ref, [{
            name: 'User',
            mes: `chat-${index}`,
            is_user: true,
            send_date: new Date(Date.now() + index).toISOString(),
        }])));
        for (const ref of refs) {
            const loaded = await store.getChat(ref);
            expect(loaded.messages).toHaveLength(1);
            await store.deleteChat(ref);
        }
    });
}

/**
 * @param {() => ChatStore} getStore
 * @param {() => Promise<import('pg').Pool | null>} getPool
 * @param {string} label
 * @param {string} fixtureRoot
 */
export function registerImporterContractTest(getStore, getPool, label, fixtureRoot) {
    test(`[${label}] 23. importer-created chat readable by PostgresChatStore`, async () => {
        if (label !== 'postgres') {
            return;
        }
        const pool = await getPool();
        if (!pool) {
            return;
        }
        const { discoverCharacterChats } = await import('../src/chat-storage/postgres/jsonl-discovery.js');
        const { importOneChatFile } = await import('../src/chat-storage/postgres/jsonl-importer.js');
        const store = getStore();
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(pool, chatFile, { replaceExisting: false });
        const importedRef = {
            handle: 'default-user',
            scope: 'character',
            scopeId: 'SyntheticChar',
            chatId: 'synthetic-char-chat',
        };
        const loaded = await store.getChat(importedRef);
        expect(loaded.messages.length).toBeGreaterThan(0);
        expect(loaded.header.chat_metadata.integrity).toBe('synthetic-char-001');
        await store.deleteChat(importedRef);
    });
}
