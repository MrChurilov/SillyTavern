import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;

if (testDatabaseUrl && runtimeDatabaseUrl && testDatabaseUrl === runtimeDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
}

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

/**
 * @returns {string}
 */
function createSchemaName() {
    return `chat_contract_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {string} tmp
 */
function makeJsonlDirectories(tmp) {
    const directories = {
        root: tmp,
        chats: path.join(tmp, 'chats'),
        groupChats: path.join(tmp, 'group chats'),
        backups: path.join(tmp, 'backups'),
        characters: path.join(tmp, 'characters'),
        groups: path.join(tmp, 'groups'),
    };
    fs.mkdirSync(path.join(directories.chats, 'Makima'), { recursive: true });
    fs.mkdirSync(directories.groupChats, { recursive: true });
    fs.mkdirSync(directories.backups, { recursive: true });
    return directories;
}

/**
 * @param {() => import('../src/chat-storage/chat-store.js').ChatStore} getStore
 * @param {string} label
 */
function registerSharedContractTests(getStore, label) {
    test('create/get/replace/delete lifecycle preserves raw fields', async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const ref = createCharacterChatRef('contract-user', 'Makima', `session-${label}-${Date.now()}`);
        const header = {
            chat_metadata: { integrity: 'x-1', unknown: { a: 1 } },
            user_name: 'unused',
            character_name: 'unused',
        };
        const messages = [
            { name: 'User', is_user: true, mes: 'hello', swipes: ['hello'] },
            { name: 'Makima', is_user: false, mes: 'world', extra: { x: 1 } },
        ];

        await store.createChat(ref, header, { initialMessages: messages });
        const loaded = await store.getChat(ref);
        expect(loaded.header.chat_metadata.unknown.a).toBe(1);
        expect(loaded.messages[0].swipes).toEqual(['hello']);

        await store.saveSnapshot(ref, {
            header: { ...header, chat_metadata: { ...header.chat_metadata, integrity: 'x-2' } },
            messages: [messages[0]],
            version: loaded.version ?? null,
        }, { createIfMissing: true, force: true });

        const replaced = await store.getChat(ref);
        expect(replaced.messages).toHaveLength(1);
        expect(replaced.header.chat_metadata.integrity).toBe('x-2');

        await store.deleteChat(ref);
        const { ChatNotFoundError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(store.getChat(ref)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('saveSnapshot requires explicit createIfMissing for first save upsert', async () => {
        const store = getStore();
        const { createCharacterChatRef } = await import('../src/chat-storage/chat-store.js');
        const { ChatNotFoundError } = await import('../src/chat-storage/chat-storage-errors.js');
        const ref = createCharacterChatRef('contract-user', 'Makima', `missing-${label}-${Date.now()}`);
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await expect(store.saveSnapshot(ref, { header, messages: [], version: null }))
            .rejects.toBeInstanceOf(ChatNotFoundError);
        await store.saveSnapshot(ref, { header, messages: [], version: null }, { createIfMissing: true });
        await expect(store.getChat(ref)).resolves.toBeTruthy();
    });

    test('group scope search honors authoritative chatIds', async () => {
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
    });
}

describe('chat store contract (jsonl)', () => {
    /** @type {import('../src/chat-storage/chat-store.js').ChatStore & { __tmpDir?: string }} */
    let store;

    beforeAll(async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-contract-jsonl-'));
        const directories = makeJsonlDirectories(tmpDir);
        store = new JsonlChatStore({ getDirectories: () => directories });
        store.__tmpDir = tmpDir;
    });

    afterAll(() => {
        if (store.__tmpDir) {
            fs.rmSync(store.__tmpDir, { recursive: true, force: true });
        }
    });

    registerSharedContractTests(() => store, 'jsonl');
});

const describePostgresContract = testDatabaseUrl ? describe : describe.skip;

describePostgresContract('chat store contract (postgres)', () => {
    /** @type {import('pg').Pool} */
    let adminPool;
    /** @type {import('pg').Pool} */
    let testPool;
    /** @type {import('../src/chat-storage/providers/postgres-chat-store.js').PostgresChatStore} */
    let store;
    /** @type {string} */
    let schemaName;

    beforeAll(async () => {
        const pg = await import('pg');
        adminPool = new pg.Pool({
            connectionString: testDatabaseUrl,
            max: 2,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
        });
    });

    beforeEach(async () => {
        schemaName = createSchemaName();
        const adminClient = await adminPool.connect();
        try {
            await adminClient.query(`CREATE SCHEMA "${schemaName}"`);
        } finally {
            adminClient.release();
        }

        const pg = await import('pg');
        testPool = new pg.Pool({
            connectionString: testDatabaseUrl,
            max: 5,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
            options: `-c search_path=${schemaName},public`,
        });

        const { runMigrations } = await import('../src/chat-storage/postgres/migration-runner.js');
        await runMigrations(testPool);

        const { PostgresChatStore } = await import('../src/chat-storage/providers/postgres-chat-store.js');
        store = new PostgresChatStore({ pool: testPool });
        await store.initialize();
    });

    afterEach(async () => {
        if (store && typeof store.shutdown === 'function') {
            await store.shutdown();
            store = null;
        }
        if (testPool) {
            await testPool.end();
            testPool = null;
        }
        if (adminPool && schemaName) {
            const adminClient = await adminPool.connect();
            try {
                await adminClient.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            } finally {
                adminClient.release();
            }
        }
        schemaName = '';
    });

    afterAll(async () => {
        if (adminPool) {
            await adminPool.end();
        }
    });

    registerSharedContractTests(() => store, 'postgres');
});

if (!testDatabaseUrl) {
    test('postgres contract suite skipped without TEST_DATABASE_URL', () => {
        expect(testDatabaseUrl).toBeUndefined();
    });
}
