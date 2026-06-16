import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll, beforeEach, afterEach } from '@jest/globals';

import { ChatStore } from '../src/chat-storage/chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../src/chat-storage/chat-storage-errors.js';
import {
    headlessStorageHttpStatus,
    headlessStorageResultFromError,
} from '../src/endpoints/headless/storage-errors.js';
import { getChatLockKey, withHeadlessLock } from '../src/endpoints/headless/locks.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @extends {ChatStore} */
class RecordingMockChatStore extends ChatStore {
    constructor() {
        super();
        this.calls = [];
        /** @type {Map<string, import('../src/chat-storage/chat-store.js').ChatSnapshot>} */
        this.chats = new Map();
        /** @type {Map<string, object[]>} */
        this.listings = new Map();
        this.delayMs = 0;
        this.getChatImpl = null;
        this.getChatHeaderImpl = null;
        this.appendGate = null;
    }

    get name() {
        return 'mock';
    }

    get capabilities() {
        return {
            snapshotWrites: true,
            messageAppend: true,
            transactions: false,
            pagination: false,
            search: false,
            idempotency: false,
            optimisticConcurrency: false,
        };
    }

    /** @param {import('../src/chat-storage/chat-store.js').ChatRef} ref */
    #key(ref) {
        return `${ref.handle}:${ref.scope}:${ref.scopeId}:${ref.chatId}`;
    }

    /** @param {import('../src/chat-storage/chat-store.js').ChatRef} ref */
    #scopeKey(ref) {
        return `${ref.handle}:${ref.scope}:${ref.scopeId}`;
    }

    async #maybeDelay() {
        if (this.delayMs > 0) {
            await new Promise(resolve => setTimeout(resolve, this.delayMs));
        }
    }

    async createChat(ref, header, options = {}) {
        await this.#maybeDelay();
        this.calls.push({ method: 'createChat', ref, header, options });
        const key = this.#key(ref);
        if (this.chats.has(key)) {
            throw new ChatAlreadyExistsError(`already exists: ${ref.chatId}`);
        }
        const initialMessages = Array.isArray(options.initialMessages) ? options.initialMessages : [];
        const snapshot = {
            header,
            messages: [...initialMessages],
            integrityToken: header?.chat_metadata?.integrity,
            version: null,
        };
        this.chats.set(key, snapshot);
        return structuredClone(snapshot);
    }

    async getChatHeader(ref) {
        await this.#maybeDelay();
        this.calls.push({ method: 'getChatHeader', ref });
        if (this.getChatHeaderImpl) {
            return this.getChatHeaderImpl(ref);
        }
        const snapshot = this.chats.get(this.#key(ref));
        if (!snapshot) {
            throw new ChatNotFoundError(`missing ${ref.chatId}`);
        }
        return structuredClone(snapshot.header);
    }

    async getChat(ref) {
        await this.#maybeDelay();
        this.calls.push({ method: 'getChat', ref });
        if (this.getChatImpl) {
            return this.getChatImpl(ref);
        }
        const snapshot = this.chats.get(this.#key(ref));
        if (!snapshot) {
            throw new ChatNotFoundError(`missing ${ref.chatId}`);
        }
        return structuredClone(snapshot);
    }

    async appendMessages(ref, messages, options = {}) {
        await this.#maybeDelay();
        if (this.appendGate) {
            await this.appendGate();
        }
        this.calls.push({ method: 'appendMessages', ref, messages, options });
        const snapshot = this.chats.get(this.#key(ref));
        if (!snapshot) {
            throw new ChatNotFoundError(`missing ${ref.chatId}`);
        }
        snapshot.messages.push(...messages);
        return structuredClone(snapshot);
    }

    async listChats(ref) {
        await this.#maybeDelay();
        this.calls.push({ method: 'listChats', ref });
        return this.listings.get(this.#scopeKey(ref)) ?? [];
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
    fs.mkdirSync(dirs.characters, { recursive: true });
    return /** @type {import('../src/users.js').UserDirectoryList} */ (dirs);
}

function seedCharacter(directories, characterId) {
    fs.writeFileSync(path.join(directories.characters, characterId), 'placeholder');
}

/** @type {RecordingMockChatStore} */
let mockStore;

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

beforeEach(async () => {
    mockStore = new RecordingMockChatStore();
    const { _setActiveChatStoreForTests } = await import('../src/chat-storage/index.js');
    _setActiveChatStoreForTests(mockStore);
});

afterEach(async () => {
    const { _setActiveChatStoreForTests } = await import('../src/chat-storage/index.js');
    _setActiveChatStoreForTests(null);
});

describe('headless storage HTTP error mapping', () => {
    test('maps ChatValidationError to HTTP 400', () => {
        expect(headlessStorageHttpStatus(new ChatValidationError('bad ref'))).toBe(400);
    });

    test('maps ChatNotFoundError to HTTP 404', () => {
        expect(headlessStorageHttpStatus(new ChatNotFoundError('missing'))).toBe(404);
    });

    test('maps ChatAlreadyExistsError to HTTP 409', () => {
        expect(headlessStorageHttpStatus(new ChatAlreadyExistsError('exists'))).toBe(409);
    });

    test('maps ChatConflictError to HTTP 409', () => {
        expect(headlessStorageHttpStatus(new ChatConflictError('conflict'))).toBe(409);
    });

    test('maps ChatDuplicateRequestError to HTTP 409', () => {
        expect(headlessStorageHttpStatus(new ChatDuplicateRequestError('duplicate'))).toBe(409);
    });

    test('maps ChatStorageUnavailableError to HTTP 503', () => {
        expect(headlessStorageHttpStatus(new ChatStorageUnavailableError('disk full'))).toBe(503);
    });

    test('maps unknown errors to HTTP 500', () => {
        expect(headlessStorageHttpStatus(new Error('unexpected'))).toBe(500);
    });

    test('headlessStorageResultFromError preserves ChatConflictError instance', () => {
        const conflict = new ChatConflictError('integrity mismatch');
        expect(() => headlessStorageResultFromError(conflict)).toThrow(conflict);
    });
});

describe('headless ChatStore orchestration', () => {
    /** @type {string} */
    let tmpDir;
    /** @type {import('../src/users.js').UserDirectoryList} */
    let directories;
    const handle = 'test-user';
    const characterId = 'Seraphina.png';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-headless-store-'));
        directories = makeTestDirectories(tmpDir);
        seedCharacter(directories, characterId);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('chat creation calls createChat once with initialMessages and not appendMessages', async () => {
        const { createHeadlessCharacterChatUnlocked, _setHeadlessCharacterLoaderForTests } = await import('../src/endpoints/headless/chats.js');
        _setHeadlessCharacterLoaderForTests(async () => ({
            id: characterId,
            name: 'Seraphina',
            avatar: characterId,
            first_mes: 'Hello.',
        }));

        try {
            const result = await createHeadlessCharacterChatUnlocked(directories, characterId, {
                title: 'Unit test',
                handle,
            });

            expect(result).not.toBe('not_found');
            expect(mockStore.calls.filter(call => call.method === 'createChat')).toHaveLength(1);
            expect(mockStore.calls.filter(call => call.method === 'appendMessages')).toHaveLength(0);
            expect(mockStore.calls.filter(call => call.method === 'getChat')).toHaveLength(0);
            const createCall = mockStore.calls.find(call => call.method === 'createChat');
            expect(createCall.options.initialMessages).toHaveLength(1);
            expect(result.chat.messages[0].content).toBe('Hello.');
        } finally {
            _setHeadlessCharacterLoaderForTests(null);
        }
    });

    test('failed createChat does not persist a partial chat in the store', async () => {
        const { createHeadlessCharacterChatUnlocked, _setHeadlessCharacterLoaderForTests } = await import('../src/endpoints/headless/chats.js');
        _setHeadlessCharacterLoaderForTests(async () => ({
            id: characterId,
            name: 'Seraphina',
            avatar: characterId,
            first_mes: 'Hello.',
        }));

        mockStore.createChat = async () => {
            throw new ChatStorageUnavailableError('simulated create failure');
        };

        try {
            await expect(createHeadlessCharacterChatUnlocked(directories, characterId, {
                title: 'Fail test',
                handle,
            })).rejects.toBeInstanceOf(ChatStorageUnavailableError);

            expect(mockStore.chats.size).toBe(0);
            expect(mockStore.calls.filter(call => call.method === 'appendMessages')).toHaveLength(0);
        } finally {
            _setHeadlessCharacterLoaderForTests(null);
        }
    });

    test('chat loading uses ChatStore.getChat', async () => {
        const { loadHeadlessChat, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'load-test.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:load-test`, {
            header: { chat_metadata: { integrity: 'x' }, user_name: 'unused', character_name: 'unused' },
            messages: [{ name: 'User', is_user: true, mes: 'hi', send_date: '2026-01-01T00:00:00.000Z' }],
            integrityToken: 'x',
            version: null,
        });

        const result = await loadHeadlessChat(directories, chatId, { handle });
        expect(result).not.toBe('chat_not_found');
        expect(mockStore.calls.filter(call => call.method === 'getChat')).toHaveLength(1);
        expect(result.chat.messages[0].content).toBe('hi');
    });

    test('chat listing uses ChatStore.listChats', async () => {
        const { listHeadlessCharacterChats } = await import('../src/endpoints/headless/chats.js');
        mockStore.listings.set(`${handle}:character:Seraphina`, [
            {
                file_id: 'listed-chat',
                file_name: 'listed-chat.jsonl',
                chat_items: 2,
                last_mes: '2026-01-02T00:00:00.000Z',
            },
        ]);

        const result = await listHeadlessCharacterChats(directories, characterId, { handle });
        expect(result).not.toBe('not_found');
        expect(mockStore.calls.filter(call => call.method === 'listChats')).toHaveLength(1);
        expect(result.chats).toHaveLength(1);
        expect(result.chats[0].fileName).toBe('listed-chat.jsonl');
        expect(result.chats[0].messageCount).toBe(2);
    });

    test('headless listing aggregates multiple paginated pages', async () => {
        const { listHeadlessCharacterChats } = await import('../src/endpoints/headless/chats.js');
        const page1 = {
            items: [
                { file_id: 'a', file_name: 'a.jsonl', chat_items: 1, last_mes: '2026-01-01T00:00:00.000Z' },
                { file_id: 'b', file_name: 'b.jsonl', chat_items: 1, last_mes: '2026-01-02T00:00:00.000Z' },
            ],
            nextCursor: 'cursor-1',
        };
        const page2 = {
            items: [
                { file_id: 'c', file_name: 'c.jsonl', chat_items: 1, last_mes: '2026-01-03T00:00:00.000Z' },
            ],
            nextCursor: 'cursor-2',
        };
        const page3 = { items: [], nextCursor: null };
        const responses = new Map([
            [undefined, page1],
            ['cursor-1', page2],
            ['cursor-2', page3],
        ]);
        mockStore.listChats = async (ref, options = {}) => {
            mockStore.calls.push({ method: 'listChats', ref, options });
            return responses.get(options.cursor);
        };

        const result = await listHeadlessCharacterChats(directories, characterId, { handle });
        expect(result.chats.map(chat => chat.fileName)).toEqual(['c.jsonl', 'b.jsonl', 'a.jsonl']);
        const calls = mockStore.calls.filter(call => call.method === 'listChats');
        expect(calls.map(call => call.options.cursor)).toEqual([undefined, 'cursor-1', 'cursor-2']);
    });

    test('headless listing rejects repeated cursor loops', async () => {
        const { listHeadlessCharacterChats } = await import('../src/endpoints/headless/chats.js');
        mockStore.listChats = async () => ({
            items: [{ file_id: 'a', file_name: 'a.jsonl', chat_items: 1, last_mes: '2026-01-01T00:00:00.000Z' }],
            nextCursor: 'same-cursor',
        });
        await expect(listHeadlessCharacterChats(directories, characterId, { handle })).rejects.toThrow('repeated pagination cursor');
    });

    test('user append uses getChatHeader and does not call getChat', async () => {
        const { appendHeadlessUserMessageUnlocked, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'append-user.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:append-user`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });

        await appendHeadlessUserMessageUnlocked(directories, chatId, {
            message: 'hello',
            handle,
        });

        expect(mockStore.calls.filter(call => call.method === 'getChatHeader')).toHaveLength(1);
        expect(mockStore.calls.filter(call => call.method === 'getChat')).toHaveLength(0);
        expect(mockStore.calls.filter(call => call.method === 'appendMessages')).toHaveLength(1);
        expect(mockStore.calls.find(call => call.method === 'appendMessages').messages[0].mes).toBe('hello');
    });

    test('assistant append calls appendMessages exactly once', async () => {
        const { appendHeadlessAssistantMessageUnlocked, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'append-assistant.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:append-assistant`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [{ mes: 'seed', is_user: true }],
            version: null,
        });

        await appendHeadlessAssistantMessageUnlocked(directories, chatId, {
            content: 'reply',
            characterName: 'Seraphina',
            model: 'gpt-test',
            genStarted: '2026-01-01T00:00:01.000Z',
            genFinished: '2026-01-01T00:00:02.000Z',
            handle,
        });

        const appendCalls = mockStore.calls.filter(call => call.method === 'appendMessages');
        expect(appendCalls).toHaveLength(1);
        expect(appendCalls[0].messages[0].mes).toBe('reply');
    });

    test('generate flow with user message appends user then assistant in order', async () => {
        const {
            appendHeadlessUserMessageUnlocked,
            appendHeadlessAssistantMessageUnlocked,
            encodeChatId,
        } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'generate-order.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:generate-order`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });

        await appendHeadlessUserMessageUnlocked(directories, chatId, { message: 'question', handle });
        await appendHeadlessAssistantMessageUnlocked(directories, chatId, {
            content: 'answer',
            characterName: 'Seraphina',
            model: 'gpt-test',
            genStarted: '2026-01-01T00:00:01.000Z',
            genFinished: '2026-01-01T00:00:02.000Z',
            handle,
        });

        const appendCalls = mockStore.calls.filter(call => call.method === 'appendMessages');
        expect(appendCalls).toHaveLength(2);
        expect(appendCalls[0].messages[0].is_user).toBe(true);
        expect(appendCalls[1].messages[0].is_user).toBe(false);
    });

    test('assistant append helper saves one assistant message', async () => {
        const { appendHeadlessAssistantMessageUnlocked, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'assistant-once.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:assistant-once`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [{ mes: 'user', is_user: true }],
            version: null,
        });

        await appendHeadlessAssistantMessageUnlocked(directories, chatId, {
            content: 'assistant reply',
            characterName: 'Seraphina',
            model: 'gpt-test',
            genStarted: '2026-01-01T00:00:01.000Z',
            genFinished: '2026-01-01T00:00:02.000Z',
            handle,
        });

        const assistantAppends = mockStore.calls.filter(
            call => call.method === 'appendMessages' && call.messages[0]?.is_user === false,
        );
        expect(assistantAppends).toHaveLength(1);
    });

    test('user append without assistant append leaves only the user message', async () => {
        const { appendHeadlessUserMessageUnlocked, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'user-only.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:user-only`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });

        await appendHeadlessUserMessageUnlocked(directories, chatId, { message: 'before abort', handle });

        const assistantAppends = mockStore.calls.filter(
            call => call.method === 'appendMessages' && call.messages[0]?.is_user === false,
        );
        expect(assistantAppends).toHaveLength(0);
        expect(mockStore.chats.get(`${handle}:character:Seraphina:user-only`)?.messages).toHaveLength(1);
    });

    test('two same-chat headless operations remain serialized by the lock', async () => {
        mockStore.delayMs = 40;
        const { appendHeadlessUserMessage, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatFile = 'lock-same.jsonl';
        const chatId = encodeChatId({ characterId, chatFile });
        mockStore.chats.set(`${handle}:character:Seraphina:lock-same`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });

        const first = appendHeadlessUserMessage(directories, chatId, { message: 'one', handle });
        const second = appendHeadlessUserMessage(directories, chatId, { message: 'two', handle });
        await Promise.all([first, second]);

        const appendCalls = mockStore.calls.filter(call => call.method === 'appendMessages');
        expect(appendCalls).toHaveLength(2);
        expect(appendCalls[0].messages[0].mes).toBe('one');
        expect(appendCalls[1].messages[0].mes).toBe('two');
    });

    test('different chats can proceed concurrently under different lock keys', async () => {
        let inFlight = 0;
        let peakInFlight = 0;
        /** @type {(() => void) | null} */
        let release = null;
        const gate = new Promise(resolve => {
            release = resolve;
        });

        mockStore.appendGate = async () => {
            inFlight++;
            peakInFlight = Math.max(peakInFlight, inFlight);
            await gate;
        };

        const { appendHeadlessUserMessage, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatA = encodeChatId({ characterId, chatFile: 'lock-a.jsonl' });
        const chatB = encodeChatId({ characterId, chatFile: 'lock-b.jsonl' });
        mockStore.chats.set(`${handle}:character:Seraphina:lock-a`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });
        mockStore.chats.set(`${handle}:character:Seraphina:lock-b`, {
            header: { user_name: 'unused', character_name: 'unused', chat_metadata: {} },
            messages: [],
            version: null,
        });

        const pendingA = appendHeadlessUserMessage(directories, chatA, { message: 'a', handle });
        const pendingB = appendHeadlessUserMessage(directories, chatB, { message: 'b', handle });

        while (peakInFlight < 2) {
            await new Promise(resolve => setImmediate(resolve));
        }

        release();
        await Promise.all([pendingA, pendingB]);

        expect(peakInFlight).toBe(2);
        expect(mockStore.calls.filter(call => call.method === 'appendMessages')).toHaveLength(2);
    });

    test('ChatNotFoundError is mapped to chat_not_found', async () => {
        const { loadHeadlessChat, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatId = encodeChatId({ characterId, chatFile: 'missing.jsonl' });
        const result = await loadHeadlessChat(directories, chatId, { handle });
        expect(result).toBe('chat_not_found');
    });

    test('storage unavailability does not become an empty chat', async () => {
        const { loadHeadlessChat, encodeChatId } = await import('../src/endpoints/headless/chats.js');
        const chatId = encodeChatId({ characterId, chatFile: 'broken.jsonl' });
        mockStore.getChatImpl = async () => {
            throw new ChatStorageUnavailableError('disk unavailable');
        };

        await expect(loadHeadlessChat(directories, chatId, { handle })).rejects.toBeInstanceOf(ChatStorageUnavailableError);
        expect(headlessStorageHttpStatus(new ChatStorageUnavailableError('disk unavailable'))).toBe(503);
    });

    test('withHeadlessLock serializes operations on the same key', async () => {
        const order = [];
        const run = async (label) => {
            await withHeadlessLock(getChatLockKey('same-id'), async () => {
                order.push(`${label}-start`);
                await new Promise(resolve => setTimeout(resolve, 20));
                order.push(`${label}-end`);
            });
        };

        await Promise.all([run('a'), run('b')]);
        expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
    });
});


describe('headless JSONL integration', () => {
    /** @type {string} */
    let tmpDir;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-headless-jsonl-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('headless-created chat loads from JsonlChatStore with expected message order', async () => {
        const directories = makeTestDirectories(tmpDir);
        seedCharacter(directories, 'Hero.png');

        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const store = new JsonlChatStore({ getDirectories: () => directories });
        const { _setActiveChatStoreForTests } = await import('../src/chat-storage/index.js');
        _setActiveChatStoreForTests(store);

        const {
            createHeadlessCharacterChatUnlocked,
            encodeChatId,
            loadHeadlessChat,
            _setHeadlessCharacterLoaderForTests,
        } = await import('../src/endpoints/headless/chats.js');

        _setHeadlessCharacterLoaderForTests(async () => ({
            id: 'Hero.png',
            name: 'Hero',
            avatar: 'Hero.png',
            first_mes: 'Greetings.',
        }));

        try {
            const created = await createHeadlessCharacterChatUnlocked(directories, 'Hero.png', {
                title: 'Integration',
                handle: 'integration-user',
            });

            expect(created).not.toBe('not_found');
            const chatFile = created.chat.fileName;
            const ref = {
                handle: 'integration-user',
                scope: 'character',
                scopeId: 'Hero',
                chatId: path.parse(chatFile).name,
            };

            const filePath = path.join(directories.chats, 'Hero', `${path.parse(chatFile).name}.jsonl`);
            const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
            expect(lines).toHaveLength(2);

            const loaded = await store.getChat(ref);
            expect(loaded.messages.map(message => message.mes)).toEqual(['Greetings.']);

            const chatId = encodeChatId({ characterId: 'Hero.png', chatFile });
            const headlessLoaded = await loadHeadlessChat(directories, chatId, { handle: 'integration-user' });
            expect(headlessLoaded.chat.messages.map(message => message.content)).toEqual(['Greetings.']);
        } finally {
            _setHeadlessCharacterLoaderForTests(null);
        }
    });
});
