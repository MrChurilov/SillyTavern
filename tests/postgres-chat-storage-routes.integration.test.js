import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';

import {
    assertSafeTestDatabaseUrl,
    createIsolatedPostgresSchema,
    createSchemaName,
    dropIsolatedPostgresSchema,
} from './helpers/postgres-isolated-schema.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(repoRoot, 'tests/fixtures/chat-storage-postgres');
const testDatabaseUrl = process.env.TEST_DATABASE_URL;

const describeIfDb = testDatabaseUrl ? describe : describe.skip;

if (testDatabaseUrl) {
    assertSafeTestDatabaseUrl(testDatabaseUrl);
}

/**
 * @param {string} tmp
 */
function makeDirectories(tmp) {
    const directories = {
        root: tmp,
        chats: path.join(tmp, 'chats'),
        groupChats: path.join(tmp, 'group chats'),
        backups: path.join(tmp, 'backups'),
        characters: path.join(tmp, 'characters'),
        groups: path.join(tmp, 'groups'),
    };
    fs.mkdirSync(directories.chats, { recursive: true });
    fs.mkdirSync(directories.groupChats, { recursive: true });
    fs.mkdirSync(directories.backups, { recursive: true });
    fs.mkdirSync(directories.groups, { recursive: true });
    return directories;
}

/**
 * @param {ReturnType<typeof makeDirectories>} directories
 * @param {object} group
 */
function writeGroup(directories, group) {
    fs.writeFileSync(path.join(directories.groups, `${group.id}.json`), JSON.stringify(group));
}

describeIfDb('PostgreSQL cross-route integration', () => {
    /** @type {import('pg').Pool | null} */
    let adminPool;
    /** @type {import('pg').Pool | null} */
    let testPool;
    /** @type {string} */
    let schemaName;
    /** @type {string} */
    let tmpDir;
    /** @type {ReturnType<typeof makeDirectories>} */
    let directories;

    beforeAll(async () => {
        const { setConfigFilePath } = await import('../src/util.js');
        setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
    });

    beforeEach(async () => {
        schemaName = createSchemaName('chat_routes');
        const resources = await createIsolatedPostgresSchema(testDatabaseUrl, schemaName);
        adminPool = resources.adminPool;
        testPool = resources.pool;

        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pg-routes-'));
        directories = makeDirectories(tmpDir);
        fs.mkdirSync(path.join(directories.chats, 'Makima'), { recursive: true });
        writeGroup(directories, {
            id: 'group-a',
            chat_id: 'chat-a',
            chats: ['chat-a', 'chat-b'],
        });

        const { PostgresChatStore } = await import('../src/chat-storage/providers/postgres-chat-store.js');
        const { setChatStoreForTests } = await import('../src/chat-storage/index.js');
        setChatStoreForTests(new PostgresChatStore({ pool: testPool }));
    });

    afterEach(async () => {
        const { resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        await resetChatStoreForTests();
        fs.rmSync(tmpDir, { recursive: true, force: true });
        await dropIsolatedPostgresSchema({ adminPool, pool: testPool, schemaName });
        adminPool = null;
        testPool = null;
        schemaName = '';
    });

    test('standard to headless visibility', async () => {
        const {
            saveStandardChat,
            listCharacterChats,
            getStandardChat,
        } = await import('../src/endpoints/chats-service.js');
        const {
            loadHeadlessChat,
            appendHeadlessUserMessageUnlocked,
            encodeChatId,
            _setHeadlessCharacterLoaderForTests,
        } = await import('../src/endpoints/headless/chats.js');

        _setHeadlessCharacterLoaderForTests(async () => ({
            id: 'Makima.png',
            name: 'Makima',
            avatar: 'Makima.png',
            first_mes: 'Hello.',
        }));

        const header = { chat_metadata: { integrity: 'cross-1' }, user_name: 'unused', character_name: 'unused' };
        await saveStandardChat('route-user', 'Makima.png', 'cross-chat', [
            header,
            { mes: 'from standard', is_user: true, send_date: '2026-01-01T00:00:00.000Z' },
        ], true);

        const listed = await listCharacterChats('route-user', 'Makima.png');
        expect(listed.some(item => item.file_id === 'cross-chat')).toBe(true);
        expect(fs.existsSync(path.join(directories.chats, 'Makima', 'cross-chat.jsonl'))).toBe(false);

        const chatId = encodeChatId({ characterId: 'Makima.png', chatFile: 'cross-chat.jsonl' });
        const headlessLoaded = await loadHeadlessChat(directories, chatId, { handle: 'route-user' });
        expect(headlessLoaded).not.toBe('chat_not_found');
        expect(headlessLoaded.chat.messages[0].content).toBe('from standard');

        await appendHeadlessUserMessageUnlocked(directories, chatId, {
            message: 'from headless',
            handle: 'route-user',
        });

        const standardLoaded = await getStandardChat(directories, 'route-user', 'Makima.png', 'cross-chat');
        expect(standardLoaded.some(line => line.mes === 'from headless')).toBe(true);
        _setHeadlessCharacterLoaderForTests(null);
    });

    test('headless to standard visibility', async () => {
        const {
            listCharacterChats,
            getStandardChat,
        } = await import('../src/endpoints/chats-service.js');
        const {
            createHeadlessCharacterChatUnlocked,
            appendHeadlessUserMessageUnlocked,
            appendHeadlessAssistantMessageUnlocked,
            encodeChatId,
            _setHeadlessCharacterLoaderForTests,
        } = await import('../src/endpoints/headless/chats.js');

        _setHeadlessCharacterLoaderForTests(async () => ({
            id: 'Makima.png',
            name: 'Makima',
            avatar: 'Makima.png',
            first_mes: 'Hello.',
        }));

        const created = await createHeadlessCharacterChatUnlocked(directories, 'Makima.png', {
            title: 'Headless create',
            handle: 'route-user',
        });
        const chatId = encodeChatId({ characterId: 'Makima.png', chatFile: created.chat.fileName });
        await appendHeadlessUserMessageUnlocked(directories, chatId, {
            message: 'user says hi',
            handle: 'route-user',
        });
        await appendHeadlessAssistantMessageUnlocked(directories, chatId, {
            content: 'assistant replies',
            characterName: 'Makima',
            model: 'test',
            genStarted: '2026-01-01T00:00:01.000Z',
            genFinished: '2026-01-01T00:00:02.000Z',
            handle: 'route-user',
        });

        const listed = await listCharacterChats('route-user', 'Makima.png');
        const chatFile = path.parse(created.chat.fileName).name;
        expect(listed.some(item => item.file_id === chatFile)).toBe(true);

        const standardLoaded = await getStandardChat(directories, 'route-user', 'Makima.png', chatFile);
        expect(standardLoaded[0].chat_metadata).toBeTruthy();
        expect(standardLoaded[1].mes).toBe('user says hi');
        expect(standardLoaded[2].mes).toBe('assistant replies');
        _setHeadlessCharacterLoaderForTests(null);
    });

    test('group flow with search, rename, export and delete', async () => {
        const {
            saveGroupChat,
            getGroupChat,
            searchChats,
            exportChat,
            renameStandardOrGroupChat,
            deleteGroupChat,
        } = await import('../src/endpoints/chats-service.js');

        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await saveGroupChat(directories, 'route-user', {
            group_id: 'group-a',
            id: 'chat-a',
            chat: [header, { mes: 'alpha group', is_user: true }],
        });
        await saveGroupChat(directories, 'route-user', {
            group_id: 'group-a',
            id: 'chat-b',
            chat: [header, { mes: 'beta group', is_user: true }],
        });

        const loadedA = await getGroupChat(directories, 'route-user', { group_id: 'group-a', id: 'chat-a' });
        const loadedB = await getGroupChat(directories, 'route-user', { group_id: 'group-a', id: 'chat-b' });
        expect(loadedA.some(line => line.mes === 'alpha group')).toBe(true);
        expect(loadedB.some(line => line.mes === 'beta group')).toBe(true);

        const searched = await searchChats(directories, 'route-user', { group_id: 'group-a', query: 'beta' });
        expect(searched.some(item => item.file_name === 'chat-b')).toBe(true);
        expect(searched.some(item => item.file_name === 'chat-a')).toBe(false);

        await renameStandardOrGroupChat(directories, 'route-user', {
            is_group: true,
            group_id: 'group-a',
            original_file: 'chat-a.jsonl',
            renamed_file: 'chat-a-renamed.jsonl',
        });

        const exported = await exportChat(directories, 'route-user', {
            is_group: true,
            group_id: 'group-a',
            file: 'chat-a-renamed.jsonl',
            format: 'jsonl',
        });
        expect(exported.result).toContain('alpha group');
        expect(fs.existsSync(path.join(directories.groupChats, 'chat-a-renamed.jsonl'))).toBe(false);

        await deleteGroupChat(directories, 'route-user', { group_id: 'group-a', id: 'chat-a-renamed' });
        const remaining = await getGroupChat(directories, 'route-user', { group_id: 'group-a', id: 'chat-b' });
        expect(remaining.some(line => line.mes === 'beta group')).toBe(true);
    });

    test('import/export round trip stores only in PostgreSQL', async () => {
        const {
            importCharacterSnapshot,
            exportChat,
            getStandardChat,
        } = await import('../src/endpoints/chats-service.js');
        const { parseImportedJsonlSnapshot } = await import('../src/chat-storage/route-helpers.js');

        const nativeJsonl = [
            '{"chat_metadata":{"integrity":"import-roundtrip"},"user_name":"unused","character_name":"unused"}',
            '{"name":"User","is_user":true,"mes":"imported line","swipes":["imported line"],"extra":{"k":1},"unknown_field":true}',
            '{"name":"Makima","is_user":false,"mes":"assistant line","swipe_info":[{"send_date":"2026-01-01T00:00:00.000Z"}]}',
        ].join('\n');
        const snapshot = parseImportedJsonlSnapshot(nativeJsonl);

        await importCharacterSnapshot('route-user', 'Makima.png', 'imported-chat.jsonl', snapshot);
        expect(fs.existsSync(path.join(directories.chats, 'Makima', 'imported-chat.jsonl'))).toBe(false);

        const exported = await exportChat(directories, 'route-user', {
            avatar_url: 'Makima.png',
            file: 'imported-chat.jsonl',
            format: 'jsonl',
        });
        const lines = exported.result.split('\n').filter(Boolean).map(line => JSON.parse(line));
        expect(lines[0].chat_metadata.integrity).toBe('import-roundtrip');
        expect(lines[1].mes).toBe('imported line');
        expect(lines[1].swipes).toEqual(['imported line']);
        expect(lines[1].unknown_field).toBe(true);
        expect(lines[2].swipe_info).toHaveLength(1);

        const loaded = await getStandardChat(directories, 'route-user', 'Makima.png', 'imported-chat');
        expect(loaded.map(line => line.mes)).toEqual(['imported line', 'assistant line']);
    });

    test('import dry-run apply rerun workflow on synthetic data root', async () => {
        const { runJsonlImport } = await import('../src/chat-storage/postgres/jsonl-importer.js');
        const { PostgresChatStore } = await import('../src/chat-storage/providers/postgres-chat-store.js');
        const { discoverCharacterChats } = await import('../src/chat-storage/postgres/jsonl-discovery.js');

        const dryRun = await runJsonlImport({
            mode: 'dry-run',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(dryRun.chatsImported).toBeGreaterThan(0);

        const firstApply = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(firstApply.chatsImported).toBeGreaterThan(0);

        const secondApply = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: testPool,
        });
        expect(secondApply.chatsSkippedUnchanged).toBeGreaterThan(0);

        const store = new PostgresChatStore({ pool: testPool });
        const importedRef = {
            handle: 'default-user',
            scope: 'character',
            scopeId: 'SyntheticChar',
            chatId: 'synthetic-char-chat',
        };
        const loaded = await store.getChat(importedRef);
        expect(loaded.messages.length).toBeGreaterThan(0);

        const appendResult = await store.appendMessages(importedRef, [{ mes: '[post-import append]', is_user: false }]);
        expect(appendResult.nextSequence).toBeGreaterThan(loaded.messages.length - 1);

        const [chatFile] = discoverCharacterChats(fixtureRoot, 'default-user')
            .filter(entry => entry.externalChatId === 'synthetic-char-chat');
        expect(chatFile).toBeDefined();
    });
});

if (!testDatabaseUrl) {
    test('postgres cross-route integration skipped without TEST_DATABASE_URL', () => {
        expect(testDatabaseUrl).toBeUndefined();
    });
}
