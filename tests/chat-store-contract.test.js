import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';

import {
    registerSharedContractTests,
    registerImporterContractTest,
} from './chat-store-contract-cases.js';
import {
    assertSafeTestDatabaseUrl,
    createIsolatedPostgresSchema,
    createSchemaName,
    dropIsolatedPostgresSchema,
} from './helpers/postgres-isolated-schema.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(repoRoot, 'tests/fixtures/chat-storage-postgres');
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

if (testDatabaseUrl) {
    assertSafeTestDatabaseUrl(testDatabaseUrl);
}

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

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
    /** @type {import('pg').Pool | null} */
    let adminPool;
    /** @type {import('pg').Pool | null} */
    let testPool;
    /** @type {import('../src/chat-storage/providers/postgres-chat-store.js').PostgresChatStore | null} */
    let store;
    /** @type {string} */
    let schemaName;

    beforeEach(async () => {
        schemaName = createSchemaName('chat_contract');
        const resources = await createIsolatedPostgresSchema(testDatabaseUrl, schemaName);
        adminPool = resources.adminPool;
        testPool = resources.pool;

        const { PostgresChatStore } = await import('../src/chat-storage/providers/postgres-chat-store.js');
        store = new PostgresChatStore({ pool: testPool });
    });

    afterEach(async () => {
        if (store && typeof store.shutdown === 'function') {
            await store.shutdown();
            store = null;
        }
        await dropIsolatedPostgresSchema({ adminPool, pool: testPool, schemaName });
        adminPool = null;
        testPool = null;
        schemaName = '';
    });

    registerSharedContractTests(() => /** @type {import('../src/chat-storage/chat-store.js').ChatStore} */ (store), 'postgres');
    registerImporterContractTest(
        () => /** @type {import('../src/chat-storage/chat-store.js').ChatStore} */ (store),
        async () => testPool,
        'postgres',
        fixtureRoot,
    );
});

if (!testDatabaseUrl) {
    test('postgres contract suite skipped without TEST_DATABASE_URL', () => {
        expect(testDatabaseUrl).toBeUndefined();
    });
}

const testMongoUrl = process.env.TEST_MONGODB_URL;

const describeMongoContract = testMongoUrl ? describe : describe.skip;

describeMongoContract('chat store contract (mongo)', () => {
    /** @type {import('mongodb').MongoClient | null} */
    let client;
    /** @type {import('mongodb').Db | null} */
    let db;
    /** @type {import('../src/chat-storage/providers/mongo-chat-store.js').MongoChatStore | null} */
    let store;
    /** @type {string} */
    let databaseName;

    beforeEach(async () => {
        const { assertSafeTestMongoUrl, createIsolatedMongoDatabase, createMongoDatabaseName } = await import('./helpers/mongo-isolated-database.js');
        assertSafeTestMongoUrl(testMongoUrl);
        databaseName = createMongoDatabaseName('chat_contract');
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
        const { dropIsolatedMongoDatabase } = await import('./helpers/mongo-isolated-database.js');
        await dropIsolatedMongoDatabase({ client, databaseName });
        client = null;
        db = null;
        databaseName = '';
    });

    registerSharedContractTests(() => /** @type {import('../src/chat-storage/chat-store.js').ChatStore} */ (store), 'mongo');
});

if (!testMongoUrl) {
    test('mongo contract suite skipped without TEST_MONGODB_URL', () => {
        expect(testMongoUrl).toBeUndefined();
    });
}
