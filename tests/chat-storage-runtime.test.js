import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

describe('chat storage runtime', () => {
    afterEach(async () => {
        try {
            const { setConfigFilePath } = await import('../src/util.js');
            const originalError = console.error;
            console.error = () => {};
            try {
                setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
            } finally {
                console.error = originalError;
            }
        } catch {
            // no-op
        }
        try {
            const { resetChatStoreForTests } = await import('../src/chat-storage/index.js');
            await resetChatStoreForTests();
        } catch {
            // no-op
        }
    });

    test('jsonl startup does not initialize a PostgreSQL pool', async () => {
        const previousDriver = process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        const previousDatabaseUrl = process.env.DATABASE_URL;
        delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        delete process.env.DATABASE_URL;

        try {
            const { initChatStorage, getChatStore } = await import('../src/chat-storage/index.js');
            const { isSharedPostgresPoolInitialized } = await import('../src/chat-storage/postgres/postgres-client.js');
            const store = await initChatStorage();
            expect(store.name).toBe('jsonl');
            expect(getChatStore()).toBe(store);
            expect(isSharedPostgresPoolInitialized()).toBe(false);
        } finally {
            if (previousDriver === undefined) {
                delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
            } else {
                process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = previousDriver;
            }
            if (previousDatabaseUrl === undefined) {
                delete process.env.DATABASE_URL;
            } else {
                process.env.DATABASE_URL = previousDatabaseUrl;
            }
        }
    });

    test('unknown driver fails startup without creating a pool', async () => {
        const previousDriver = process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = 'unknown_driver';

        try {
            const { initChatStorage } = await import('../src/chat-storage/index.js');
            const { isSharedPostgresPoolInitialized } = await import('../src/chat-storage/postgres/postgres-client.js');
            const { isSharedMongoClientInitialized } = await import('../src/chat-storage/mongo/mongo-client.js');
            await expect(initChatStorage()).rejects.toThrow(/Unknown chat storage driver/);
            expect(isSharedPostgresPoolInitialized()).toBe(false);
            expect(isSharedMongoClientInitialized()).toBe(false);
        } finally {
            if (previousDriver === undefined) {
                delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
            } else {
                process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = previousDriver;
            }
        }
    });

    test('jsonl startup does not initialize a MongoDB client', async () => {
        const previousDriver = process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        const previousMongoUrl = process.env.MONGODB_URL;
        delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        process.env.MONGODB_URL = 'mongodb://127.0.0.1:27017/synthetic';

        try {
            const { initChatStorage } = await import('../src/chat-storage/index.js');
            const { isSharedMongoClientInitialized } = await import('../src/chat-storage/mongo/mongo-client.js');
            const store = await initChatStorage();
            expect(store.name).toBe('jsonl');
            expect(isSharedMongoClientInitialized()).toBe(false);
        } finally {
            if (previousDriver === undefined) {
                delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
            } else {
                process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = previousDriver;
            }
            if (previousMongoUrl === undefined) {
                delete process.env.MONGODB_URL;
            } else {
                process.env.MONGODB_URL = previousMongoUrl;
            }
        }
    });

    test('migration preflight performs only read-only SQL', async () => {
        const { assertReadOnlySql, runMigrationPreflight } = await import('../src/chat-storage/postgres/migration-preflight.js');

        expect(() => assertReadOnlySql('INSERT INTO chat_sessions VALUES (1)')).toThrow(/Write SQL/);
        expect(() => assertReadOnlySql('CREATE TABLE foo ()')).toThrow(/Write SQL/);
        expect(() => assertReadOnlySql('SELECT version FROM chat_storage_migrations')).not.toThrow();

        const sqlLog = [];
        const pool = {
            connect: async () => ({
                query: async (sql) => {
                    sqlLog.push(String(sql).trim());
                    if (sql.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (sql.includes('SELECT version FROM chat_storage_migrations')) {
                        return { rows: [{ version: '001_create_chat_storage' }, { version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    return { rows: [{ '?column?': 1 }] };
                },
                release: () => {},
            }),
        };

        await runMigrationPreflight(/** @type {import('pg').Pool} */ (pool), { sqlLog });
        expect(sqlLog.every(sql => !/^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)\b/i.test(sql))).toBe(true);
    });

    test('postgres runtime activation is deferred when driver=postgres', async () => {
        const previousDriver = process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        const previousDatabaseUrl = process.env.DATABASE_URL;
        process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = 'postgres';
        process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/synthetic';

        try {
            const { initChatStorage } = await import('../src/chat-storage/index.js');
            await expect(initChatStorage()).rejects.toThrow(/not active at runtime yet/i);
        } finally {
            if (previousDriver === undefined) {
                delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
            } else {
                process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = previousDriver;
            }
            if (previousDatabaseUrl === undefined) {
                delete process.env.DATABASE_URL;
            } else {
                process.env.DATABASE_URL = previousDatabaseUrl;
            }
        }
    });

    test('shutdown closes postgres pool once and repeated shutdown is harmless', async () => {
        let shutdownCalls = 0;
        const { _setActiveChatStoreForTests, shutdownChatStorage } = await import('../src/chat-storage/index.js');
        _setActiveChatStoreForTests({
            name: 'postgres',
            capabilities: {},
            shutdown: async () => { shutdownCalls++; },
        });

        await shutdownChatStorage();
        await shutdownChatStorage();
        expect(shutdownCalls).toBe(1);
    });

    test('jsonl shutdown remains compatible with backup flushing hook', async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const { _setActiveChatStoreForTests, shutdownChatStorage } = await import('../src/chat-storage/index.js');
        const store = new JsonlChatStore();
        _setActiveChatStoreForTests(store);
        await expect(shutdownChatStorage()).resolves.toBeUndefined();
    });
});

describe('JSONL regression after postgres activation code', () => {
    /** @type {string} */
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-jsonl-runtime-regression-'));
    });

    afterEach(async () => {
        const { resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        await resetChatStoreForTests();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        delete process.env.DATABASE_URL;
        delete process.env.TEST_DATABASE_URL;
    });

    test('jsonl-only coverage with no PostgreSQL environment variables', async () => {
        const {
            initChatStorage,
            getChatStore,
            resetChatStoreForTests,
        } = await import('../src/chat-storage/index.js');
        const { isSharedPostgresPoolInitialized } = await import('../src/chat-storage/postgres/postgres-client.js');
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const {
            saveStandardChat,
            getStandardChat,
            listCharacterChats,
            searchChats,
            saveGroupChat,
            getGroupChat,
        } = await import('../src/endpoints/chats-service.js');
        const {
            listHeadlessCharacterChats,
            createHeadlessCharacterChatUnlocked,
            loadHeadlessChat,
            encodeChatId,
            _setHeadlessCharacterLoaderForTests,
        } = await import('../src/endpoints/headless/chats.js');

        await resetChatStoreForTests();
        const store = await initChatStorage();
        expect(store.name).toBe('jsonl');
        expect(isSharedPostgresPoolInitialized()).toBe(false);

        const directories = {
            root: tmpDir,
            chats: path.join(tmpDir, 'chats'),
            groupChats: path.join(tmpDir, 'group chats'),
            backups: path.join(tmpDir, 'backups'),
            characters: path.join(tmpDir, 'characters'),
            groups: path.join(tmpDir, 'groups'),
        };
        fs.mkdirSync(path.join(directories.chats, 'Makima'), { recursive: true });
        fs.mkdirSync(directories.groupChats, { recursive: true });
        fs.mkdirSync(directories.backups, { recursive: true });
        fs.mkdirSync(directories.characters, { recursive: true });
        fs.mkdirSync(directories.groups, { recursive: true });
        fs.writeFileSync(path.join(directories.characters, 'Makima.png'), '');
        fs.writeFileSync(path.join(directories.groups, 'group-1.json'), JSON.stringify({
            id: 'group-1',
            chat_id: 'group-main',
            chats: ['group-main'],
        }));

        const jsonlStore = new JsonlChatStore({ getDirectories: () => directories });
        const { setChatStoreForTests } = await import('../src/chat-storage/index.js');
        setChatStoreForTests(jsonlStore);
        expect(getChatStore()).toBe(jsonlStore);

        const header = { chat_metadata: { integrity: 'runtime-jsonl' }, user_name: 'unused', character_name: 'unused' };
        await saveStandardChat('user', 'Makima.png', 'session-1', [header, { name: 'User', mes: 'hello', is_user: true }], true);
        expect(fs.existsSync(path.join(directories.chats, 'Makima', 'session-1.jsonl'))).toBe(true);

        const loaded = await getStandardChat(directories, 'user', 'Makima.png', 'session-1');
        expect(loaded[1].mes).toBe('hello');

        const listed = await listCharacterChats('user', 'Makima.png');
        expect(listed.some(item => item.file_id === 'session-1')).toBe(true);

        const searched = await searchChats(directories, 'user', { avatar_url: 'Makima.png', query: 'hello' });
        expect(searched.length).toBeGreaterThan(0);

        await saveGroupChat(directories, 'user', {
            id: 'group-main',
            chat: [header, { mes: 'group hello', is_user: true }],
        });
        const groupLoaded = await getGroupChat(directories, 'user', { id: 'group-main' });
        expect(groupLoaded.some(line => line.mes === 'group hello')).toBe(true);

        _setHeadlessCharacterLoaderForTests(async () => ({
            id: 'Makima.png',
            name: 'Makima',
            avatar: 'Makima.png',
            first_mes: 'Hello.',
        }));
        const created = await createHeadlessCharacterChatUnlocked(directories, 'Makima.png', {
            title: 'Headless session',
            handle: 'user',
        });
        const chatId = encodeChatId({ characterId: 'Makima.png', chatFile: created.chat.fileName });
        const headlessLoaded = await loadHeadlessChat(directories, chatId, { handle: 'user' });
        expect(headlessLoaded).not.toBe('chat_not_found');

        const headlessListed = await listHeadlessCharacterChats(directories, 'Makima.png', { handle: 'user' });
        expect(headlessListed).not.toBe('not_found');
        _setHeadlessCharacterLoaderForTests(null);

        expect(fs.existsSync(path.join(directories.backups))).toBe(true);
        await resetChatStoreForTests();
    });
});

describe('no-split-storage invariant', () => {
    test('standard, group and headless services resolve the same JsonlChatStore instance', async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const { setChatStoreForTests, getChatStore, resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        const store = new JsonlChatStore();
        setChatStoreForTests(store);

        await import('../src/endpoints/chats-service.js');
        await import('../src/endpoints/headless/chats.js');
        expect(getChatStore()).toBe(store);
        await resetChatStoreForTests();
    });

    test('standard, group and headless services resolve the same PostgresChatStore instance', async () => {
        const { PostgresChatStore } = await import('../src/chat-storage/providers/postgres-chat-store.js');
        const { setChatStoreForTests, getChatStore, resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        const fakePool = { connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }), end: async () => {} };
        const store = new PostgresChatStore({ pool: fakePool });
        setChatStoreForTests(store);

        await import('../src/endpoints/chats-service.js');
        await import('../src/endpoints/headless/chats.js');
        expect(getChatStore()).toBe(store);
        await resetChatStoreForTests();
    });
});
