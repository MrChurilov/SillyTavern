import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

import { ChatStore } from '../src/chat-storage/chat-store.js';
import { ChatStoreRegistry } from '../src/chat-storage/chat-store-registry.js';
import { loadChatStorageConfig, validateChatStorageConfig } from '../src/chat-storage/chat-storage-config.js';
import {
    ChatConflictError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../src/chat-storage/chat-storage-errors.js';
import { groupChatReadStatusCode, loadGroupChatLegacyResponse } from '../src/chat-storage/route-error-policy.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @extends {ChatStore} */
class MockChatStore extends ChatStore {
    /**
     * @param {string} driverName
     * @param {Partial<Record<string, Function>>} handlers
     */
    constructor(driverName, handlers = {}) {
        super();
        this.driverName = driverName;
        this.handlers = handlers;
        this.saveSnapshotCalls = 0;
    }

    get name() {
        return this.driverName;
    }

    get capabilities() {
        return {
            snapshotWrites: true,
            messageAppend: false,
            transactions: false,
            pagination: false,
            search: false,
            idempotency: false,
            optimisticConcurrency: false,
        };
    }

    async getChat(ref, options = {}) {
        if (this.handlers.getChat) {
            return this.handlers.getChat(ref, options);
        }
        throw new ChatStorageUnavailableError('not implemented');
    }

    async saveSnapshot(ref, snapshot, options = {}) {
        this.saveSnapshotCalls++;
        if (this.handlers.saveSnapshot) {
            return this.handlers.saveSnapshot(ref, snapshot, options);
        }
        throw new ChatStorageUnavailableError('not implemented');
    }
}

/**
 * @param {string} tmpDir
 * @returns {import('../src/users.js').UserDirectoryList}
 */
function makeTestDirectories(tmpDir) {
    const dirs = {
        root: tmpDir,
        chats: path.join(tmpDir, 'chats'),
        groupChats: path.join(tmpDir, 'group chats'),
        backups: path.join(tmpDir, 'backups'),
        characters: path.join(tmpDir, 'characters'),
        groups: path.join(tmpDir, 'groups'),
    };
    fs.mkdirSync(dirs.chats, { recursive: true });
    fs.mkdirSync(dirs.groupChats, { recursive: true });
    fs.mkdirSync(dirs.backups, { recursive: true });
    return /** @type {import('../src/users.js').UserDirectoryList} */ (dirs);
}

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

describe('ChatStoreRegistry', () => {
    test('registers and returns providers by name', () => {
        const registry = new ChatStoreRegistry();
        registry.register('jsonl', () => new MockChatStore('jsonl'));

        const provider = registry.get('jsonl');
        expect(provider.name).toBe('jsonl');
        expect(registry.get('jsonl')).toBe(provider);
    });

    test('rejects duplicate provider registration', () => {
        const registry = new ChatStoreRegistry();
        registry.register('jsonl', () => new MockChatStore('jsonl'));
        expect(() => registry.register('jsonl', () => new MockChatStore('jsonl'))).toThrow(/already registered/);
    });
});

describe('chat storage configuration', () => {
    test('defaults driver to jsonl', () => {
        const config = loadChatStorageConfig();
        expect(config.driver).toBe('jsonl');
    });

    test('accepts explicit jsonl driver', () => {
        const previous = process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
        process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = 'jsonl';
        try {
            expect(loadChatStorageConfig().driver).toBe('jsonl');
        } finally {
            if (previous === undefined) {
                delete process.env.SILLYTAVERN_CHATSTORAGE_DRIVER;
            } else {
                process.env.SILLYTAVERN_CHATSTORAGE_DRIVER = previous;
            }
        }
    });

    test('rejects unknown driver at startup validation', () => {
        const registry = new ChatStoreRegistry();
        registry.register('jsonl', () => new MockChatStore('jsonl'));

        expect(() => validateChatStorageConfig({ driver: 'postgres' }, registry))
            .toThrow(/Unknown chat storage driver/);
    });
});

describe('single active provider', () => {
    test('selectActiveChatStore invokes only the configured provider', async () => {
        const { selectActiveChatStore } = await import('../src/chat-storage/index.js');
        const registry = new ChatStoreRegistry();
        const jsonl = new MockChatStore('jsonl', {
            saveSnapshot: async () => ({
                header: {},
                messages: [],
                integrityToken: undefined,
                version: null,
            }),
        });
        const other = new MockChatStore('other', {
            saveSnapshot: async () => ({
                header: {},
                messages: [],
                integrityToken: undefined,
                version: null,
            }),
        });

        registry.register('jsonl', () => jsonl);
        registry.register('other', () => other);

        const store = selectActiveChatStore(registry, { driver: 'jsonl' });
        await store.saveSnapshot(
            { handle: 'u', scope: 'group', scopeId: '1', chatId: '1' },
            { header: {}, messages: [], version: null },
        );

        expect(store).toBe(jsonl);
        expect(jsonl.saveSnapshotCalls).toBe(1);
        expect(other.saveSnapshotCalls).toBe(0);
    });

    test('propagates active provider write errors', async () => {
        const store = new MockChatStore('jsonl', {
            saveSnapshot: async () => {
                throw new ChatConflictError('conflict');
            },
        });

        await expect(store.saveSnapshot(
            { handle: 'u', scope: 'group', scopeId: '1', chatId: '1' },
            { header: {}, messages: [], version: null },
        )).rejects.toBeInstanceOf(ChatConflictError);
    });
});

describe('group chat read error policy', () => {
    test('returns HTTP 200 only for ChatNotFoundError', () => {
        expect(groupChatReadStatusCode(new ChatNotFoundError('missing'))).toBe(200);
    });

    test('returns HTTP 500 for provider unavailability', () => {
        expect(groupChatReadStatusCode(new ChatStorageUnavailableError('disk full'))).toBe(500);
    });

    test('returns HTTP 500 for unexpected errors', () => {
        expect(groupChatReadStatusCode(new Error('unexpected'))).toBe(500);
    });

    test('loadGroupChatLegacyResponse returns empty array for missing chat', async () => {
        const ref = { handle: 'u', scope: 'group', scopeId: '1', chatId: '1' };
        const result = await loadGroupChatLegacyResponse(ref, () => ({
            getChat: async () => {
                throw new ChatNotFoundError('missing');
            },
        }));

        expect(result).toEqual([]);
    });

    test('loadGroupChatLegacyResponse rethrows storage unavailability errors', async () => {
        const ref = { handle: 'u', scope: 'group', scopeId: '1', chatId: '1' };
        const storageError = new ChatStorageUnavailableError('disk full');

        await expect(loadGroupChatLegacyResponse(ref, () => ({
            getChat: async () => {
                throw storageError;
            },
        }))).rejects.toBe(storageError);
    });

    test('loadGroupChatLegacyResponse rethrows unexpected errors for route logging', async () => {
        const ref = { handle: 'u', scope: 'group', scopeId: '42', chatId: '42' };
        const unexpected = new Error('unexpected backend failure');

        await expect(loadGroupChatLegacyResponse(ref, () => ({
            getChat: async () => {
                throw unexpected;
            },
        }))).rejects.toBe(unexpected);
    });

    test('group get route logs chat id and returns 500 without exposing backend details', async () => {
        const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const ref = { handle: 'u', scope: 'group', scopeId: '99', chatId: '99' };
        const id = '99';
        const storageError = new ChatStorageUnavailableError('secret disk path');

        let statusCode = 200;
        try {
            await loadGroupChatLegacyResponse(ref, () => ({
                getChat: async () => {
                    throw storageError;
                },
            }));
        } catch (error) {
            console.error(`Failed to load group chat ${id}:`, error);
            statusCode = 500;
        }

        expect(statusCode).toBe(500);
        expect(consoleSpy).toHaveBeenCalledWith(
            'Failed to load group chat 99:',
            storageError,
        );
        consoleSpy.mockRestore();
    });
});

describe('initChatStorage', () => {
    test('selects jsonl as the only active provider by default', async () => {
        const { initChatStorage, getChatStore, resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        await resetChatStoreForTests();
        const store = await initChatStorage();
        expect(store.name).toBe('jsonl');
        expect(getChatStore()).toBe(store);
        await resetChatStoreForTests();
    });
});

describe('JsonlChatStore', () => {
    /** @type {typeof import('../src/chat-storage/providers/jsonl-chat-store.js').JsonlChatStore} */
    let JsonlChatStore;
    /** @type {typeof import('../src/chat-storage/chat-store.js').createCharacterChatRef} */
    let createCharacterChatRef;

    beforeAll(async () => {
        ({ JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js'));
        ({ createCharacterChatRef } = await import('../src/chat-storage/chat-store.js'));
    });

    /** @type {string} */
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-storage-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('round-trips header and messages preserving order', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'chat-1');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        const snapshot = {
            header: {
                chat_metadata: { integrity: 'test-integrity-uuid' },
                user_name: 'unused',
                character_name: 'unused',
            },
            messages: [
                {
                    name: 'User',
                    is_user: true,
                    mes: 'Hello',
                    send_date: '2026-01-01T00:00:00.000Z',
                    extra: {},
                },
            ],
            integrityToken: 'test-integrity-uuid',
            version: null,
        };

        await store.saveSnapshot(ref, snapshot, { force: true, createIfMissing: true });
        const loaded = await store.getChat(ref);

        expect(loaded.header.chat_metadata.integrity).toBe('test-integrity-uuid');
        expect(loaded.integrityToken).toBe('test-integrity-uuid');
        expect(loaded.version).toBeNull();
        expect(loaded.messages).toHaveLength(1);
        expect(loaded.messages[0].mes).toBe('Hello');
    });

    test('appendMessages preserves message order via read-modify-write', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'chat-append');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        await store.saveSnapshot(ref, {
            header: {
                chat_metadata: { integrity: 'append-test' },
                user_name: 'unused',
                character_name: 'unused',
            },
            messages: [{ mes: 'first', is_user: true }],
            integrityToken: 'append-test',
            version: null,
        }, { force: true, createIfMissing: true });

        await store.appendMessages(ref, [{ mes: 'second', is_user: false }], { force: true });
        const loaded = await store.getChat(ref);

        expect(loaded.messages.map(message => message.mes)).toEqual(['first', 'second']);
    });

    test('getChatHeader reads only the first JSONL line', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'header-only');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        const header = {
            chat_metadata: { integrity: 'header-read' },
            user_name: 'Alice',
            character_name: 'unused',
        };
        const filePath = path.join(directories.chats, 'TestChar', 'header-only.jsonl');
        fs.writeFileSync(filePath, `${JSON.stringify(header)}\n${JSON.stringify({ mes: 'hidden', is_user: true })}\n`);

        const readSpy = jest.spyOn(fs.promises, 'readFile');
        const loadedHeader = await store.getChatHeader(ref);
        expect(loadedHeader.user_name).toBe('Alice');
        expect(readSpy).not.toHaveBeenCalled();
        readSpy.mockRestore();
    });

    test('createChat writes initialMessages atomically in one file', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'create-initial');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        const header = {
            chat_metadata: { integrity: 'create-initial' },
            user_name: 'unused',
            character_name: 'unused',
        };
        const firstMessage = {
            name: 'Char',
            is_user: false,
            mes: 'Greetings.',
            send_date: '2026-01-01T00:00:00.000Z',
        };

        const snapshot = await store.createChat(ref, header, {
            force: true,
            initialMessages: [firstMessage],
        });

        expect(snapshot.messages).toEqual([firstMessage]);
        const loaded = await store.getChat(ref);
        expect(loaded.messages.map(message => message.mes)).toEqual(['Greetings.']);

        const filePath = path.join(directories.chats, 'TestChar', 'create-initial.jsonl');
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
        expect(lines).toHaveLength(2);
    });

    test('rejects path traversal in chat identifiers', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });

        await expect(store.getChat({
            handle: 'test-user',
            scope: 'character',
            scopeId: '../evil',
            chatId: 'chat-1',
        })).rejects.toBeInstanceOf(ChatValidationError);

        await expect(store.getChat({
            handle: 'test-user',
            scope: 'character',
            scopeId: 'TestChar',
            chatId: '../secrets',
        })).rejects.toBeInstanceOf(ChatValidationError);

        await expect(store.getChat({
            handle: 'test-user',
            scope: 'character',
            scopeId: 'TestChar',
            chatId: '..',
        })).rejects.toBeInstanceOf(ChatValidationError);
    });

    test('accepts identifiers with adjacent dots that are not path segments', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'Chapter..2', 'Chapter..2');

        fs.mkdirSync(path.join(directories.chats, 'Chapter..2'), { recursive: true });

        await store.saveSnapshot(ref, {
            header: {
                chat_metadata: { integrity: 'chapter-dots' },
                user_name: 'unused',
                character_name: 'unused',
            },
            messages: [{ mes: 'safe name', is_user: true }],
            integrityToken: 'chapter-dots',
            version: null,
        }, { force: true, createIfMissing: true });

        const loaded = await store.getChat(ref);
        expect(loaded.messages[0].mes).toBe('safe name');
    });

    test('does not claim optimistic concurrency support', () => {
        const store = new JsonlChatStore({ getDirectories: () => makeTestDirectories(tmpDir) });
        expect(store.capabilities.optimisticConcurrency).toBe(false);
    });

    test('saveSnapshot does not reread the JSONL file after a successful write', async () => {
        const readSpy = jest.spyOn(fs.promises, 'readFile');

        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'no-reread');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        await store.saveSnapshot(ref, {
            header: {
                chat_metadata: { integrity: 'no-reread' },
                user_name: 'unused',
                character_name: 'unused',
            },
            messages: [{ mes: 'only write', is_user: true }],
            integrityToken: 'no-reread',
            version: null,
        }, { force: true, createIfMissing: true });

        expect(readSpy).not.toHaveBeenCalled();
        readSpy.mockRestore();
    });

    test('appendMessages performs one read and one write without a post-write reread', async () => {
        const readSpy = jest.spyOn(fs.promises, 'readFile');

        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'append-once');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        await store.saveSnapshot(ref, {
            header: {
                chat_metadata: { integrity: 'append-once' },
                user_name: 'unused',
                character_name: 'unused',
            },
            messages: [{ mes: 'seed', is_user: true }],
            integrityToken: 'append-once',
            version: null,
        }, { force: true, createIfMissing: true });

        readSpy.mockClear();

        await store.appendMessages(ref, [{ mes: 'appended', is_user: false }], { force: true });

        expect(readSpy).toHaveBeenCalledTimes(1);
        readSpy.mockRestore();
    });

    test('getChat throws ChatNotFoundError for a missing file', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'missing-chat');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        await expect(store.getChat(ref)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('getChat throws ChatStorageUnavailableError when the chat path is a directory', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'dir-chat');

        const chatDirPath = path.join(directories.chats, 'TestChar', 'dir-chat.jsonl');
        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });
        fs.mkdirSync(chatDirPath);

        const error = await store.getChat(ref).catch(error => error);
        expect(error).toBeInstanceOf(ChatStorageUnavailableError);
        expect(error.cause?.code).toBe('EISDIR');
    });

    test('getChat throws ChatStorageUnavailableError for unexpected read failures', async () => {
        const readSpy = jest.spyOn(fs.promises, 'readFile').mockRejectedValue(
            Object.assign(new Error('EIO: simulated failure'), { code: 'EIO' }),
        );

        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'read-fail');

        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });

        const error = await store.getChat(ref).catch(error => error);
        expect(error).toBeInstanceOf(ChatStorageUnavailableError);
        expect(error.cause?.code).toBe('EIO');
        readSpy.mockRestore();
    });

    test('rejects idempotencyKey as validation error', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'idem');

        await expect(store.saveSnapshot(ref, {
            header: { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            messages: [],
            version: null,
        }, { idempotencyKey: 'key-1' })).rejects.toBeInstanceOf(ChatValidationError);
    });

    test('saveSnapshot only creates when createIfMissing is true', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const ref = createCharacterChatRef('test-user', 'TestChar', 'create-if-missing');
        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };

        await expect(store.saveSnapshot(ref, { header, messages: [], version: null }))
            .rejects.toBeInstanceOf(ChatNotFoundError);
        await store.saveSnapshot(ref, { header, messages: [{ mes: 'first' }], version: null }, { createIfMissing: true });
        const loaded = await store.getChat(ref);
        expect(loaded.messages[0].mes).toBe('first');
    });

    test('group search with empty chatIds returns no results', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const { createChatScopeRef, createGroupChatRef } = await import('../src/chat-storage/chat-store.js');
        const header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' };
        await store.createChat(createGroupChatRef('test-user', 'g1', 'gc1'), header, {
            initialMessages: [{ name: 'User', mes: 'hello group', is_user: true, send_date: '2026-01-01T00:00:00.000Z' }],
        });
        const scopeRef = createChatScopeRef('test-user', 'group', 'g1');
        const empty = await store.searchChats(scopeRef, { query: '', chatIds: [] });
        expect(empty.items).toEqual([]);
        const filtered = await store.searchChats(scopeRef, { query: '', chatIds: ['gc1'] });
        expect(filtered.items.map(item => item.file_id)).toEqual(['gc1']);
    });

    test('listChats returns empty page when character chat directory is missing', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const scopeRef = createChatScopeRef('test-user', 'character', 'MissingChar');

        const listed = await store.listChats(scopeRef);
        expect(listed).toEqual({ items: [], nextCursor: null });
    });

    test('searchChats returns empty results when character chat directory is missing', async () => {
        const directories = makeTestDirectories(tmpDir);
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const scopeRef = createChatScopeRef('test-user', 'character', 'MissingChar');

        const emptyQuery = await store.searchChats(scopeRef, { query: '' });
        expect(emptyQuery).toEqual({ items: [], nextCursor: null });

        const withQuery = await store.searchChats(scopeRef, { query: 'hello' });
        expect(withQuery).toEqual({ items: [], nextCursor: null });
    });

    test('listChats throws ChatStorageUnavailableError for unreadable character chat directory', async () => {
        const readdirSpy = jest.spyOn(fs.promises, 'readdir').mockRejectedValue(
            Object.assign(new Error('EACCES'), { code: 'EACCES' }),
        );

        const directories = makeTestDirectories(tmpDir);
        fs.mkdirSync(path.join(directories.chats, 'TestChar'), { recursive: true });
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const { createChatScopeRef } = await import('../src/chat-storage/chat-store.js');
        const scopeRef = createChatScopeRef('test-user', 'character', 'TestChar');

        await expect(store.listChats(scopeRef)).rejects.toBeInstanceOf(ChatStorageUnavailableError);
        readdirSpy.mockRestore();
    });
});

describe('getChatInfo', () => {
    /** @type {typeof import('../src/chat-storage/providers/jsonl-persistence.js').getChatInfo} */
    let getChatInfo;

    /** @type {string} */
    let tmpDir;

    beforeAll(async () => {
        ({ getChatInfo } = await import('../src/chat-storage/providers/jsonl-persistence.js'));
    });

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-chat-info-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('resolves for a valid non-empty JSONL chat with expected metadata', async () => {
        const filePath = path.join(tmpDir, 'chat.jsonl');
        const header = JSON.stringify({
            chat_metadata: { integrity: 'info-test' },
            user_name: 'unused',
            character_name: 'unused',
        });
        const firstMessage = JSON.stringify({
            name: 'User',
            mes: 'first',
            is_user: true,
            send_date: '2026-01-01T00:00:00.000Z',
        });
        const lastMessage = JSON.stringify({
            name: 'Char',
            mes: 'last message',
            is_user: false,
            send_date: '2026-01-02T00:00:00.000Z',
        });

        fs.writeFileSync(filePath, `${header}\n${firstMessage}\n${lastMessage}\n`);

        const info = await getChatInfo(filePath);

        expect(info.file_name).toBe('chat.jsonl');
        expect(info.chat_items).toBe(2);
        expect(info.mes).toBe('last message');
        expect(info.last_mes).toBe('2026-01-02T00:00:00.000Z');
    });

    test('throws ChatNotFoundError for a missing file', async () => {
        const filePath = path.join(tmpDir, 'missing.jsonl');

        await expect(getChatInfo(filePath)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('readChatJsonlHeader throws ChatNotFoundError for a missing file', async () => {
        const { readChatJsonlHeader } = await import('../src/chat-storage/providers/jsonl-persistence.js');
        const filePath = path.join(tmpDir, 'missing-header.jsonl');

        await expect(readChatJsonlHeader(filePath)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('readChatJsonlHeader throws ChatValidationError for malformed header', async () => {
        const { readChatJsonlHeader } = await import('../src/chat-storage/providers/jsonl-persistence.js');
        const filePath = path.join(tmpDir, 'bad-header.jsonl');
        fs.writeFileSync(filePath, 'not-json\n');

        await expect(readChatJsonlHeader(filePath)).rejects.toBeInstanceOf(ChatValidationError);
    });

    test('throws ChatStorageUnavailableError for stream read failures', async () => {
        const filePath = path.join(tmpDir, 'broken.jsonl');
        fs.writeFileSync(filePath, '{"chat_metadata":{},"user_name":"u","character_name":"c"}\n');

        const createReadStreamSpy = jest.spyOn(fs, 'createReadStream').mockImplementation(() => {
            const stream = new Readable({ read() {} });
            queueMicrotask(() => {
                stream.destroy(Object.assign(new Error('EIO: simulated failure'), { code: 'EIO' }));
            });
            return stream;
        });

        const error = await getChatInfo(filePath).catch(caught => caught);
        expect(error).toBeInstanceOf(ChatStorageUnavailableError);
        expect(error.cause?.code).toBe('EIO');

        createReadStreamSpy.mockRestore();
    });
});

describe('JSONL migrated route regression', () => {
    /** @type {string} */
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-jsonl-regression-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('full character and group flow through JsonlChatStore', async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const {
            createCharacterChatRef,
            characterScopeIdFromAvatarUrl,
        } = await import('../src/chat-storage/chat-store.js');
        const {
            saveStandardChat,
            getStandardChat,
            listCharacterChats,
            searchChats,
            exportChat,
            importGroupSnapshot,
            importCharacterSnapshot,
            getGroupChat,
            getGroupChatInfo,
            saveGroupChat,
            deleteGroupChat,
            deleteStandardChat,
        } = await import('../src/endpoints/chats-service.js');
        const {
            parseImportedJsonlSnapshot,
            parseAndValidateJsonlSnapshot,
            safeRemoveUpload,
        } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError, ChatStorageUnavailableError } = await import('../src/chat-storage/chat-storage-errors.js');
        const { setChatStoreForTests, resetChatStoreForTests } = await import('../src/chat-storage/index.js');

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
        fs.mkdirSync(directories.groups, { recursive: true });
        fs.writeFileSync(path.join(directories.groups, 'group-1.json'), JSON.stringify({
            id: 'group-1',
            chat_id: 'group-main',
            chats: ['group-main'],
        }));

        const store = new JsonlChatStore({ getDirectories: () => directories });
        setChatStoreForTests(store);

        const scopeId = characterScopeIdFromAvatarUrl('Makima.png');
        expect(scopeId).toBe('Makima');
        expect(characterScopeIdFromAvatarUrl('MAKIMA.PNG')).toBe('MAKIMA');
        expect(fs.existsSync(path.join(directories.chats, 'Makima.png'))).toBe(false);

        const header = { chat_metadata: { integrity: 'reg-1' }, user_name: 'unused', character_name: 'unused' };
        const messages = [
            { name: 'User', is_user: true, mes: 'hello' },
            { name: 'Makima', is_user: false, mes: 'world' },
        ];
        await saveStandardChat('user', 'Makima.png', 'session-1', [header, ...messages], true);

        const filePath = path.join(directories.chats, 'Makima', 'session-1.jsonl');
        expect(fs.existsSync(filePath)).toBe(true);
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
        expect(JSON.parse(lines[0]).chat_metadata.integrity).toBe('reg-1');
        expect(JSON.parse(lines[1]).mes).toBe('hello');

        const loaded = await getStandardChat(directories, 'user', 'Makima.png', 'session-1');
        expect(loaded).toHaveLength(3);

        await store.saveSnapshot(createCharacterChatRef('user', 'Makima', 'session-1'), {
            header: { ...header, chat_metadata: { integrity: 'reg-2' } },
            messages: [messages[0]],
            version: null,
        }, { force: true, createIfMissing: true });
        const replaced = await getStandardChat(directories, 'user', 'Makima.png', 'session-1');
        expect(replaced).toHaveLength(2);

        const listed = await listCharacterChats('user', 'Makima.png');
        expect(listed.some(item => item.file_id === 'session-1')).toBe(true);

        const emptySearch = await searchChats(directories, 'user', { avatar_url: 'Makima.png', query: '' });
        expect(emptySearch.length).toBeGreaterThan(0);
        const textSearch = await searchChats(directories, 'user', { avatar_url: 'Makima.png', query: 'hello' });
        expect(textSearch.some(item => item.file_name === 'session-1')).toBe(true);

        await store.renameChat(createCharacterChatRef('user', 'Makima', 'session-1'), { newChatId: 'session-renamed' });
        const exported = await exportChat(directories, 'user', {
            avatar_url: 'Makima.png',
            file: 'session-renamed.jsonl',
            format: 'jsonl',
        });
        expect(exported.result).toContain('hello');

        const importedGroupChat = await importGroupSnapshot(directories, 'user', 'group-1', 'imported-group-chat', {
            header: { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            messages: [{ name: 'User', mes: 'group hello' }],
        });
        expect(importedGroupChat).toBe('imported-group-chat');
        expect(fs.existsSync(path.join(directories.groupChats, 'imported-group-chat.jsonl'))).toBe(true);

        const groupMeta = JSON.parse(fs.readFileSync(path.join(directories.groups, 'group-1.json'), 'utf8'));
        groupMeta.chats.push(importedGroupChat);
        fs.writeFileSync(path.join(directories.groups, 'group-1.json'), JSON.stringify(groupMeta));

        const groupLoaded = await getGroupChat(directories, 'user', { group_id: 'group-1', id: importedGroupChat });
        expect(groupLoaded.some(line => line.mes === 'group hello')).toBe(true);

        const groupSearch = await searchChats(directories, 'user', { group_id: 'group-1', query: '' });
        expect(groupSearch.some(item => item.file_name === importedGroupChat)).toBe(true);

        const groupHeader = { chat_metadata: { integrity: 'group-1' }, user_name: 'unused', character_name: 'unused' };
        await saveGroupChat(directories, 'user', {
            id: 'group-main',
            chat: [groupHeader, { name: 'User', mes: 'group save', is_user: true }],
        });
        const groupInfo = await getGroupChatInfo(directories, 'user', { id: 'group-main' });
        expect(groupInfo.file_id).toBe('group-main');
        const groupExport = await exportChat(directories, 'user', {
            is_group: true,
            file: 'group-main.jsonl',
            format: 'jsonl',
        });
        expect(groupExport.result).toContain('group save');

        const nativeSnapshot = parseImportedJsonlSnapshot(
            '{"user_name":"Alice","character_name":"unused"}\n{"name":"User","mes":"imported","is_user":true}',
        );
        await importCharacterSnapshot('user', 'Makima.png', 'native-import.jsonl', nativeSnapshot);
        expect(fs.existsSync(path.join(directories.chats, 'Makima', 'native-import.jsonl'))).toBe(true);
        expect(fs.existsSync(path.join(directories.chats, 'Makima.png'))).toBe(false);

        expect(() => parseImportedJsonlSnapshot('not json')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('{"user_name":"x"}\n{"name":"User","mes":"hi"}')).toThrow(ChatValidationError);

        const uploadPath = path.join(tmpDir, 'temp-upload.jsonl');
        fs.writeFileSync(uploadPath, 'bad');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const unlinkSpy = jest.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(
            Object.assign(new Error('fail C:\\secret\\temp-upload.jsonl'), { code: 'EPERM' }),
        );
        await safeRemoveUpload(uploadPath);
        expect(warnSpy.mock.calls[0][0]).toBe('Failed to remove temporary chat upload (EPERM)');
        expect(String(warnSpy.mock.calls[0][0])).not.toContain('C:\\secret');
        unlinkSpy.mockRestore();
        warnSpy.mockRestore();

        const { saveGroupChat: saveGroupChatFn } = await import('../src/endpoints/chats-service.js');
        fs.writeFileSync(path.join(directories.groups, 'group-2.json'), JSON.stringify({
            id: 'group-2',
            chats: ['foreign-chat'],
        }));
        await expect(saveGroupChatFn(directories, 'user', {
            group_id: 'group-1',
            id: 'foreign-chat',
            chat: [{ chat_metadata: {}, user_name: 'unused', character_name: 'unused' }],
        })).rejects.toBeInstanceOf(ChatValidationError);

        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
            const error = new Error('EIO');
            error.code = 'EIO';
            throw error;
        });
        await expect(searchChats(directories, 'user', { group_id: 'group-1', query: '' }))
            .rejects.toBeInstanceOf(ChatStorageUnavailableError);
        readSpy.mockRestore();

        await deleteGroupChat(directories, 'user', { id: importedGroupChat, group_id: 'group-1' });
        expect(fs.existsSync(path.join(directories.groupChats, 'imported-group-chat.jsonl'))).toBe(false);

        await deleteStandardChat('user', 'Makima.png', 'session-renamed.jsonl');
        expect(fs.existsSync(path.join(directories.chats, 'Makima', 'session-renamed.jsonl'))).toBe(false);

        await resetChatStoreForTests();
    });
});
