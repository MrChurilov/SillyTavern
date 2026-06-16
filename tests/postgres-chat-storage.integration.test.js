import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';

import { sanitizePostgresErrorMessage } from '../src/chat-storage/postgres/postgres-config.js';
import { assertMigrationsApplied, runMigrations } from '../src/chat-storage/postgres/migration-runner.js';
import { buildGroupChatIndex, discoverCharacterChats, discoverGroupChats } from '../src/chat-storage/postgres/jsonl-discovery.js';
import { parseChatJsonlForImport } from '../src/chat-storage/postgres/jsonl-import-core.js';
import { importOneChatFile, runJsonlImport } from '../src/chat-storage/postgres/jsonl-importer.js';
import { PostgresChatStore } from '../src/chat-storage/providers/postgres-chat-store.js';

const { Pool } = pg;

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(repoRoot, 'tests/fixtures/chat-storage-postgres');
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const runtimeDatabaseUrl = process.env.DATABASE_URL;

const describeIfDb = testDatabaseUrl ? describe : describe.skip;

if (!testDatabaseUrl) {
    // eslint-disable-next-line no-console
    console.warn('[postgres integration] Skipping: TEST_DATABASE_URL is not set');
}

if (testDatabaseUrl && runtimeDatabaseUrl && testDatabaseUrl === runtimeDatabaseUrl) {
    throw new Error(sanitizePostgresErrorMessage(
        new Error('TEST_DATABASE_URL must not equal DATABASE_URL'),
    ));
}

/**
 * @returns {string}
 */
function createSchemaName() {
    const suffix = Math.random().toString(36).slice(2, 10);
    return `chat_storage_test_${suffix}`;
}

describeIfDb('PostgreSQL chat storage integration', () => {
    /** @type {import('pg').Pool} */
    let adminPool;
    /** @type {import('pg').Pool} */
    let testPool;
    /** @type {string} */
    let schemaName;

    beforeAll(async () => {
        adminPool = new Pool({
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

        testPool = new Pool({
            connectionString: testDatabaseUrl,
            max: 5,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
            options: `-c search_path=${schemaName},public`,
        });
    });

    afterEach(async () => {
        try {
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
        } finally {
            schemaName = '';
        }
    });

    afterAll(async () => {
        if (adminPool) {
            await adminPool.end();
        }
    });

    test('migrations apply to an empty database', async () => {
        const before = await testPool.query(
            'SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_name LIKE \'chat_%\'',
            [schemaName],
        );
        expect(before.rows).toHaveLength(0);

        const result = await runMigrations(testPool);
        expect(result.applied).toContain('001_create_chat_storage');
        expect(await assertMigrationsApplied(testPool)).toBe(true);
    });

    test('migrations are repeatable', async () => {
        const first = await runMigrations(testPool);
        const second = await runMigrations(testPool);
        expect(second.applied).toHaveLength(0);
        expect(second.skipped).toContain('001_create_chat_storage');
        expect(first.skipped.length + first.applied.length).toBeGreaterThan(0);
    });

    test('migration tables are created in test schema only', async () => {
        await runMigrations(testPool);

        const scoped = await adminPool.query(
            `SELECT table_schema, table_name
             FROM information_schema.tables
             WHERE table_name IN ('chat_storage_migrations', 'chat_sessions', 'chat_messages')
             ORDER BY table_name, table_schema`,
        );

        const inSchema = scoped.rows.filter(row => row.table_schema === schemaName).map(row => row.table_name).sort();
        const inPublic = scoped.rows.filter(row => row.table_schema === 'public').map(row => row.table_name);

        expect(inSchema).toEqual(['chat_messages', 'chat_sessions', 'chat_storage_migrations']);
        expect(inPublic).toEqual([]);
    });

    test('sequential test schemas do not see prior sessions', async () => {
        await runMigrations(testPool);
        const sessionCount = await testPool.query('SELECT COUNT(*)::int AS count FROM chat_sessions');
        expect(sessionCount.rows[0].count).toBe(0);
    });

    test('imports in this test do not leak to the next test schema', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile, { replaceExisting: false });
        const sessionCount = await testPool.query('SELECT COUNT(*)::int AS count FROM chat_sessions');
        expect(sessionCount.rows[0].count).toBe(1);
    });

    test('imports one character chat successfully', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');

        const outcome = await importOneChatFile(testPool, chatFile, { replaceExisting: false });
        expect(outcome).toBe('imported');

        const sessions = await testPool.query(
            'SELECT * FROM chat_sessions WHERE external_chat_id = $1',
            ['synthetic-char-chat'],
        );
        expect(sessions.rows).toHaveLength(1);
    });

    test('imports one group chat successfully', async () => {
        await runMigrations(testPool);
        const groupIndex = buildGroupChatIndex(path.join(fixtureRoot, 'default-user/groups'));
        const [chatFile] = discoverGroupChats(fixtureRoot, 'default-user', groupIndex)
            .filter(entry => entry.externalChatId === 'synthetic-group-chat' && !entry.unresolvedGroup);

        const outcome = await importOneChatFile(testPool, chatFile);
        expect(outcome).toBe('imported');

        const sessions = await testPool.query(
            'SELECT scope, scope_id FROM chat_sessions WHERE external_chat_id = $1',
            ['synthetic-group-chat'],
        );
        expect(sessions.rows[0].scope).toBe('group');
        expect(sessions.rows[0].scope_id).toBe('synthetic-group-42');
    });

    test('preserves session metadata and message raw_payload', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        const parsed = parseChatJsonlForImport(chatFile.absolutePath);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }

        await importOneChatFile(testPool, chatFile);

        const session = await testPool.query('SELECT metadata FROM chat_sessions WHERE external_chat_id = $1', ['synthetic-char-chat']);
        expect(session.rows[0].metadata.chat_metadata.integrity).toBe('synthetic-char-001');

        const messages = await testPool.query(
            'SELECT raw_payload, sequence FROM chat_messages WHERE chat_id = $1 ORDER BY sequence',
            [session.rows[0].id],
        );
        expect(messages.rows).toHaveLength(parsed.value.messages.length);
        expect(messages.rows[0].raw_payload.mes).toBe('[synthetic user message alpha]');
        expect(messages.rows.at(-1).raw_payload.custom_extension_field).toBe('fixture-value');
    });

    test('preserves message sequence order', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile);

        const session = await testPool.query('SELECT id FROM chat_sessions WHERE external_chat_id = $1', ['synthetic-char-chat']);
        const messages = await testPool.query(
            'SELECT sequence FROM chat_messages WHERE chat_id = $1 ORDER BY sequence',
            [session.rows[0].id],
        );
        expect(messages.rows.map(row => Number(row.sequence))).toEqual([0, 1, 2, 3]);
    });

    test('rerunning unchanged import creates no duplicates', async () => {
        await runMigrations(testPool);
        const reportFirst = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(reportFirst.chatsImported).toBeGreaterThan(0);

        const reportSecond = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(reportSecond.chatsSkippedUnchanged).toBeGreaterThan(0);

        const sessionCount = await testPool.query('SELECT COUNT(*)::int AS count FROM chat_sessions');
        const messageCount = await testPool.query('SELECT COUNT(*)::int AS count FROM chat_messages');
        expect(sessionCount.rows[0].count).toBe(reportFirst.chatsImported);
        expect(messageCount.rows[0].count).toBe(reportFirst.messagesImported);
    });

    test('changed source conflicts without replace-existing', async () => {
        await runMigrations(testPool);

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pg-conflict-'));
        const userDir = path.join(tmpDir, 'default-user/chats/SyntheticChar');
        fs.mkdirSync(userDir, { recursive: true });
        const chatPath = path.join(userDir, 'synthetic-char-chat.jsonl');
        fs.copyFileSync(
            path.join(fixtureRoot, 'default-user/chats/SyntheticChar/synthetic-char-chat.jsonl'),
            chatPath,
        );

        const first = await runJsonlImport({
            mode: 'apply',
            dataRoot: tmpDir,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(first.chatsImported).toBe(1);

        fs.appendFileSync(chatPath, '{"name":"SyntheticUser","is_user":true,"mes":"[synthetic conflict marker]"}\n');

        const second = await runJsonlImport({
            mode: 'apply',
            dataRoot: tmpDir,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(second.chatsConflicted).toBe(1);

        const messages = await testPool.query(
            `SELECT COUNT(*)::int AS count
             FROM chat_messages m
             JOIN chat_sessions s ON s.id = m.chat_id
             WHERE s.external_chat_id = 'synthetic-char-chat'`,
        );
        expect(messages.rows[0].count).toBe(4);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('changed source is transactionally replaced with replace-existing', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile);

        const sessionBefore = await testPool.query(
            'SELECT id, version, source_checksum FROM chat_sessions WHERE external_chat_id = $1',
            ['synthetic-char-chat'],
        );
        const oldChecksum = sessionBefore.rows[0].source_checksum;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pg-replace-'));
        const userDir = path.join(tmpDir, 'default-user/chats/SyntheticChar');
        fs.mkdirSync(userDir, { recursive: true });
        const modifiedPath = path.join(userDir, 'synthetic-char-chat.jsonl');
        const content = fs.readFileSync(chatFile.absolutePath, 'utf8');
        fs.writeFileSync(modifiedPath, `${content}{"name":"SyntheticUser","is_user":true,"mes":"[synthetic appended for replace test]"}\n`);

        const report = await runJsonlImport({
            mode: 'apply',
            dataRoot: tmpDir,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: true,
            pool: testPool,
        });
        expect(report.chatsReplaced).toBe(1);

        const sessionAfter = await testPool.query(
            'SELECT version, source_checksum FROM chat_sessions WHERE external_chat_id = $1',
            ['synthetic-char-chat'],
        );
        expect(Number(sessionAfter.rows[0].version)).toBe(Number(sessionBefore.rows[0].version) + 1);
        expect(sessionAfter.rows[0].source_checksum).not.toBe(oldChecksum);

        const messages = await testPool.query(
            'SELECT COUNT(*)::int AS count FROM chat_messages WHERE chat_id = $1',
            [sessionBefore.rows[0].id],
        );
        expect(messages.rows[0].count).toBe(5);

        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('failure in later batch rolls back full chat transaction', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');

        await expect(importOneChatFile(testPool, chatFile, {
            testOptions: { batchSize: 2, failOnMessageIndex: 3 },
        })).rejects.toThrow('Simulated message insert failure');

        const sessions = await testPool.query(
            'SELECT COUNT(*)::int AS count FROM chat_sessions WHERE external_chat_id = $1',
            ['synthetic-char-chat'],
        );
        expect(sessions.rows[0].count).toBe(0);

        const messages = await testPool.query('SELECT COUNT(*)::int AS count FROM chat_messages');
        expect(messages.rows[0].count).toBe(0);
    });

    test('two different chats import independently', async () => {
        await runMigrations(testPool);
        const report = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });

        expect(report.chatsImported).toBeGreaterThanOrEqual(2);
        const sessions = await testPool.query('SELECT external_chat_id FROM chat_sessions ORDER BY external_chat_id');
        const ids = sessions.rows.map(row => row.external_chat_id);
        expect(ids).toContain('synthetic-char-chat');
        expect(ids).toContain('synthetic-group-chat');
    });

    test('database credentials are not printed in failures', async () => {
        const sanitized = sanitizePostgresErrorMessage(
            new Error('connection failed: postgres://user:secret@localhost:5432/testdb'),
        );
        expect(sanitized).not.toContain('secret');
        expect(sanitized).toContain('[redacted');
    });

    test('runtime migration backfills counters for imported chats', async () => {
        await runMigrations(testPool, { versions: ['001_create_chat_storage'] });
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile, { replaceExisting: false });

        await runMigrations(testPool, { versions: ['002_add_postgres_chat_runtime_support'] });
        const session = await testPool.query(
            `SELECT message_count, next_sequence
             FROM chat_sessions
             WHERE external_chat_id = 'synthetic-char-chat'`,
        );
        expect(Number(session.rows[0].message_count)).toBe(4);
        expect(Number(session.rows[0].next_sequence)).toBe(4);
    });

    test('PostgresChatStore create/read/append/info/list/search/rename/delete flow', async () => {
        await runMigrations(testPool);
        const store = new PostgresChatStore({ pool: testPool });
        const flowRef = { handle: 'default-user', scope: 'character', scopeId: 'SyntheticChar', chatId: 'flow-chat' };

        const created = await store.createChat(flowRef, {
            chat_metadata: { integrity: 'flow-1' },
            user_name: 'unused',
            character_name: 'unused',
        }, {
            initialMessages: [{ mes: 'hello', is_user: true, send_date: '2026-01-01T00:00:00.000Z' }],
        });
        expect(created.messages).toHaveLength(1);

        const header = await store.getChatHeader(flowRef);
        expect(header.chat_metadata.integrity).toBe('flow-1');

        const appended = await store.appendMessages(flowRef, [
            { mes: 'assistant one', is_user: false, send_date: '2026-01-01T00:00:01.000Z' },
            { mes: 'assistant two', is_user: false, send_date: '2026-01-01T00:00:02.000Z' },
        ], { expectedVersion: created.version });
        expect(appended.appendedMessages).toHaveLength(2);
        expect(appended.messageCount).toBe(3);

        const info = await store.getChatInfo(flowRef);
        expect(info.chat_items).toBe(3);
        expect(info.mes).toBe('assistant two');

        const listed = await store.listChats({ handle: flowRef.handle, scope: flowRef.scope, scopeId: flowRef.scopeId });
        expect(listed.items.some(entry => entry.file_id === 'flow-chat')).toBe(true);

        const searched = await store.searchChats({ handle: flowRef.handle, scope: flowRef.scope, scopeId: flowRef.scopeId }, { query: 'assistant' });
        expect(searched.items.some(entry => entry.file_id === 'flow-chat')).toBe(true);

        const renamed = await store.renameChat(flowRef, { newChatId: 'flow-chat-renamed', expectedVersion: appended.version });
        expect(renamed.chatId).toBe('flow-chat-renamed');

        const renamedRef = { ...flowRef, chatId: 'flow-chat-renamed' };
        const loaded = await store.getChat(renamedRef);
        expect(loaded.messages.map(message => message.mes)).toEqual(['hello', 'assistant one', 'assistant two']);

        await store.deleteChat(renamedRef);
        await expect(store.getChat(renamedRef)).rejects.toThrow('Chat not found');
    });

    test('PostgresChatStore append is operation-level idempotent', async () => {
        await runMigrations(testPool);
        const store = new PostgresChatStore({ pool: testPool });
        const idemRef = { handle: 'default-user', scope: 'character', scopeId: 'SyntheticChar', chatId: 'idem-chat' };
        await store.createChat(idemRef, { chat_metadata: {}, user_name: 'unused', character_name: 'unused' });

        const first = await store.appendMessages(idemRef, [{ mes: 'once', is_user: true }], { idempotencyKey: 'k-1' });
        const duplicate = await store.appendMessages(idemRef, [{ mes: 'once', is_user: true }], { idempotencyKey: 'k-1', expectedVersion: 1 });
        expect(first.messageCount).toBe(1);
        expect(duplicate.messageCount).toBe(1);
        expect(duplicate.duplicate).toBe(true);

        await expect(store.appendMessages(idemRef, [{ mes: 'DIFFERENT', is_user: true }], { idempotencyKey: 'k-1' }))
            .rejects.toThrow('different payload');
    });

    test('PostgresChatStore concurrent appends maintain continuous sequence', async () => {
        await runMigrations(testPool);
        const store = new PostgresChatStore({ pool: testPool });
        const concRef = { handle: 'default-user', scope: 'character', scopeId: 'SyntheticChar', chatId: 'concurrency-chat' };
        await store.createChat(concRef, { chat_metadata: {}, user_name: 'unused', character_name: 'unused' });

        await Promise.all([...Array(20)].map((_, index) => store.appendMessages(concRef, [{
            mes: `m-${index}`,
            is_user: index % 2 === 0,
            send_date: new Date(Date.now() + index).toISOString(),
        }])));

        const rows = await testPool.query(
            `SELECT sequence
             FROM chat_messages m
             JOIN chat_sessions s ON s.id = m.chat_id
             WHERE s.external_chat_id = 'concurrency-chat'
             ORDER BY sequence ASC`,
        );
        expect(rows.rows).toHaveLength(20);
        expect(rows.rows.map(r => Number(r.sequence))).toEqual([...Array(20)].map((_, i) => i));
    });

    test('import after 002 sets counters and append continues sequence', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile, { replaceExisting: false });

        const imported = await testPool.query(
            `SELECT id, message_count, next_sequence, version
             FROM chat_sessions
             WHERE external_chat_id = 'synthetic-char-chat'`,
        );
        expect(Number(imported.rows[0].message_count)).toBe(4);
        expect(Number(imported.rows[0].next_sequence)).toBe(4);

        const store = new PostgresChatStore({ pool: testPool });
        const importedRef = { handle: 'default-user', scope: 'character', scopeId: 'SyntheticChar', chatId: 'synthetic-char-chat' };
        const appendResult = await store.appendMessages(importedRef, [{ mes: '[appended after import]', is_user: false }]);
        expect(appendResult.nextSequence).toBe(5);

        const sequences = await testPool.query(
            'SELECT sequence FROM chat_messages WHERE chat_id = $1 ORDER BY sequence',
            [imported.rows[0].id],
        );
        expect(sequences.rows.map(r => Number(r.sequence))).toEqual([0, 1, 2, 3, 4]);
    });

    test('replace import after 002 updates counters and keeps sequence continuity', async () => {
        await runMigrations(testPool);
        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        await importOneChatFile(testPool, chatFile, { replaceExisting: false });

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pg-replace-002-'));
        try {
            const userDir = path.join(tmpDir, 'default-user/chats/SyntheticChar');
            fs.mkdirSync(userDir, { recursive: true });
            const modifiedPath = path.join(userDir, 'synthetic-char-chat.jsonl');
            const content = fs.readFileSync(chatFile.absolutePath, 'utf8');
            fs.writeFileSync(modifiedPath, `${content}{"name":"SyntheticUser","is_user":true,"mes":"[replacement line]"}\n`);
            const report = await runJsonlImport({
                mode: 'apply',
                dataRoot: tmpDir,
                handles: ['default-user'],
                batchSize: 50,
                replaceExisting: true,
                pool: testPool,
            });
            expect(report.chatsReplaced).toBe(1);
            const session = await testPool.query(
                'SELECT message_count, next_sequence FROM chat_sessions WHERE external_chat_id = \'synthetic-char-chat\'',
            );
            expect(Number(session.rows[0].message_count)).toBe(5);
            expect(Number(session.rows[0].next_sequence)).toBe(5);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('list/search cursor pagination returns all rows without skips or duplicates', async () => {
        await runMigrations(testPool);
        const store = new PostgresChatStore({ pool: testPool });
        const scopeRef = { handle: 'default-user', scope: 'character', scopeId: 'SyntheticChar' };

        for (const chatId of ['page-a', 'page-b', 'page-c', 'page-d', 'page-e']) {
            await store.createChat({ ...scopeRef, chatId }, {
                chat_metadata: {},
                user_name: 'unused',
                character_name: 'unused',
            }, {
                initialMessages: [{ mes: `content ${chatId}`, is_user: true }],
            });
        }

        const allListed = [];
        let listCursor = null;
        do {
            const page = await store.listChats(scopeRef, { limit: 2, cursor: listCursor ?? undefined });
            allListed.push(...page.items.map(item => item.file_id));
            listCursor = page.nextCursor;
        } while (listCursor);
        expect(allListed).toHaveLength(5);
        expect(new Set(allListed).size).toBe(5);

        const allSearched = [];
        let searchCursor = null;
        do {
            const page = await store.searchChats(scopeRef, { query: 'content', limit: 2, cursor: searchCursor ?? undefined });
            allSearched.push(...page.items.map(item => item.file_id));
            searchCursor = page.nextCursor;
        } while (searchCursor);
        expect(allSearched).toHaveLength(5);
        expect(new Set(allSearched).size).toBe(5);

        await expect(store.listChats(scopeRef, { cursor: 'invalid-cursor' })).rejects.toThrow('Invalid pagination cursor');
    });
});
