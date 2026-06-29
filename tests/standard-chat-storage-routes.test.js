import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sanitize from 'sanitize-filename';

import { describe, test, expect, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

beforeAll(async () => {
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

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

function writeGroup(directories, group) {
    fs.writeFileSync(
        path.join(directories.groups, `${group.id}.json`),
        JSON.stringify(group),
    );
}

describe('route helpers', () => {
    test('parseAndValidateJsonlSnapshot rejects empty and malformed input', async () => {
        const { parseAndValidateJsonlSnapshot } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        expect(() => parseAndValidateJsonlSnapshot('')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('{bad json')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('null\n{"chat_metadata":{}}')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('[]\n{"chat_metadata":{}}')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('"text"\n{"chat_metadata":{}}')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('{"user_name":"x"}\n{"name":"User","mes":"hi"}')).toThrow(ChatValidationError);
        expect(() => parseAndValidateJsonlSnapshot('{"chat_metadata":null}\n{"name":"User","mes":"hi"}')).toThrow(ChatValidationError);
        const parsed = parseAndValidateJsonlSnapshot('{"chat_metadata":{}}\n{"name":"User","mes":"hi"}');
        expect(parsed.header.chat_metadata).toEqual({});
        expect(parsed.messages).toHaveLength(1);
    });

    test('parseImportJson maps malformed and unsupported JSON', async () => {
        const { parseImportJson } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        expect(() => parseImportJson('{bad')).toThrow(ChatValidationError);
        expect(() => parseImportJson('"text"')).toThrow(ChatValidationError);
        expect(parseImportJson('{"messages":[]}')).toEqual({ messages: [] });
    });

    test('safeRemoveUpload logs a fixed warning without absolute paths', async () => {
        const { safeRemoveUpload } = await import('../src/chat-storage/route-helpers.js');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const unlinkSpy = jest.spyOn(fs.promises, 'unlink').mockRejectedValueOnce(
            Object.assign(new Error('EACCES: permission denied, unlink C:\\Users\\secret\\upload.jsonl'), { code: 'EACCES' }),
        );
        await safeRemoveUpload('C:\\Users\\secret\\upload.jsonl');
        expect(warnSpy).toHaveBeenCalledWith('Failed to remove temporary chat upload (EACCES)');
        const logged = warnSpy.mock.calls.map(call => String(call[0])).join('\n');
        expect(logged).not.toContain('C:\\Users\\secret');
        expect(logged).not.toContain('/home/secret');
        expect(logged).not.toContain('private text');
        unlinkSpy.mockRestore();
        warnSpy.mockRestore();
    });

    test('loadGroupMetadata validates group ids and filesystem containment', async () => {
        const {
            loadGroupMetadata,
            resolveGroupMetadataPath,
        } = await import('../src/chat-storage/route-helpers.js');
        const {
            ChatValidationError,
            ChatStorageUnavailableError,
        } = await import('../src/chat-storage/chat-storage-errors.js');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-meta-'));
        const directories = makeDirectories(tmp);
        writeGroup(directories, { id: 'group-1', chats: ['chat-a'] });

        expect(loadGroupMetadata(directories, 'group-1').id).toBe('group-1');
        expect(() => loadGroupMetadata(directories, '../escape')).toThrow(ChatValidationError);
        expect(() => loadGroupMetadata(directories, '..\\escape')).toThrow(ChatValidationError);
        expect(() => loadGroupMetadata(directories, 'nested/slash')).toThrow(ChatValidationError);
        expect(() => loadGroupMetadata(directories, 'bad\0id')).toThrow(ChatValidationError);
        expect(() => resolveGroupMetadataPath(directories, '..')).toThrow(ChatValidationError);
        expect(() => loadGroupMetadata(directories, 'missing-group')).toThrow(ChatValidationError);

        fs.writeFileSync(path.join(directories.groups, 'broken.json'), '{not json');
        expect(() => loadGroupMetadata(directories, 'broken')).toThrow(ChatValidationError);

        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
            const error = new Error('permission denied');
            error.code = 'EACCES';
            throw error;
        });
        expect(() => loadGroupMetadata(directories, 'group-1')).toThrow(ChatStorageUnavailableError);
        readSpy.mockRestore();

        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('parseImportedJsonlSnapshot accepts legacy headers and normalizes chat_metadata', async () => {
        const { parseImportedJsonlSnapshot } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');

        const modern = parseImportedJsonlSnapshot('{"chat_metadata":{"integrity":"x"},"user_name":"unused","character_name":"unused"}\n{"name":"User","mes":"hi"}');
        expect(modern.header.chat_metadata.integrity).toBe('x');

        const legacyUser = parseImportedJsonlSnapshot('{"user_name":"Alice","character_name":"Bob"}\n{"name":"User","mes":"hi"}');
        expect(legacyUser.header.chat_metadata).toEqual({});
        expect(legacyUser.header.user_name).toBe('Alice');

        const legacyName = parseImportedJsonlSnapshot('{"name":"HeaderName"}\n{"name":"User","mes":"hi"}');
        expect(legacyName.header.chat_metadata).toEqual({});
        expect(legacyName.header.name).toBe('HeaderName');

        expect(() => parseImportedJsonlSnapshot('{"foo":"bar"}\n{"name":"User","mes":"hi"}')).toThrow(ChatValidationError);
        expect(() => parseImportedJsonlSnapshot('{"chat_metadata":null}\n{"name":"User","mes":"hi"}')).toThrow(ChatValidationError);
    });

    test('resolveImportedJsonlSnapshot falls back when Chub flatten fails or is invalid', async () => {
        const { resolveImportedJsonlSnapshot } = await import('../src/chat-storage/route-helpers.js');
        const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
        const original = '{"user_name":"Alice"}\n{"name":"User","mes":"hello"}';

        const onThrow = resolveImportedJsonlSnapshot(original, () => {
            throw new Error('flatten failed');
        });
        expect(onThrow.messages[0].mes).toBe('hello');
        expect(warnSpy).toHaveBeenCalledWith('Optional Chub chat flatten failed; using original import');

        warnSpy.mockClear();
        const onInvalid = resolveImportedJsonlSnapshot(original, () => 'not-json');
        expect(onInvalid.messages[0].mes).toBe('hello');
        expect(warnSpy).toHaveBeenCalledWith('Optional Chub chat flatten produced invalid output; using original import');

        const flattened = resolveImportedJsonlSnapshot(original, () =>
            '{"user_name":"Alice","chat_metadata":{"converted":true}}\n{"name":"User","mes":"flattened"}',
        );
        expect(flattened.messages[0].mes).toBe('flattened');
        expect(flattened.header.chat_metadata.converted).toBe(true);

        expect(() => resolveImportedJsonlSnapshot('not-json', () => original)).toThrow();
        warnSpy.mockRestore();
    });

    test('getGroupChatIdsFromMetadata unions chat_id and chats with deterministic order', async () => {
        const { getGroupChatIdsFromMetadata } = await import('../src/chat-storage/route-helpers.js');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-ids-'));
        const directories = makeDirectories(tmp);

        writeGroup(directories, { id: 'g-main', chat_id: 'active-chat', chats: ['other-chat', 'active-chat'] });
        expect(getGroupChatIdsFromMetadata(directories, 'g-main')).toEqual(['active-chat', 'other-chat']);

        writeGroup(directories, { id: 'g-only', chat_id: 'solo-chat' });
        expect(getGroupChatIdsFromMetadata(directories, 'g-only')).toEqual(['solo-chat']);

        writeGroup(directories, { id: 'g-list', chats: ['a', 'b', 'a', ''] });
        expect(getGroupChatIdsFromMetadata(directories, 'g-list')).toEqual(['a', 'b']);

        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('findGroupsForChatId fails closed on malformed or unreadable metadata', async () => {
        const { findGroupsForChatId, resolveGroupRefFromRequest } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError, ChatStorageUnavailableError } = await import('../src/chat-storage/chat-storage-errors.js');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-owners-'));
        const directories = makeDirectories(tmp);
        writeGroup(directories, { id: 'group-1', chats: ['chat-a'] });
        fs.writeFileSync(path.join(directories.groups, 'broken.json'), '{bad json');

        expect(() => findGroupsForChatId(directories, 'chat-a')).toThrow(ChatValidationError);
        expect(() => resolveGroupRefFromRequest(directories, { id: 'chat-a' })).toThrow(ChatValidationError);

        fs.writeFileSync(path.join(directories.groups, 'broken.json'), JSON.stringify({ id: 'broken', chats: [] }));
        fs.writeFileSync(path.join(directories.groups, 'mismatch.json'), JSON.stringify({ id: 'wrong-id', chats: [] }));
        expect(() => findGroupsForChatId(directories, 'chat-a')).toThrow(ChatValidationError);

        writeGroup(directories, { id: 'group-1', chats: ['chat-a'] });
        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
            const error = new Error('EIO');
            error.code = 'EIO';
            throw error;
        });
        expect(() => findGroupsForChatId(directories, 'chat-a')).toThrow(ChatStorageUnavailableError);
        readSpy.mockRestore();

        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('resolveGroupRefFromRequest rejects ambiguous ownership and honors explicit group_id', async () => {
        const { resolveGroupRefFromRequest } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-ambiguous-'));
        const directories = makeDirectories(tmp);
        writeGroup(directories, { id: 'group-a', chats: ['shared-chat'] });
        writeGroup(directories, { id: 'group-b', chats: ['shared-chat'] });

        expect(() => resolveGroupRefFromRequest(directories, { id: 'shared-chat' })).toThrow(ChatValidationError);
        expect(() => resolveGroupRefFromRequest(directories, { group_id: 'group-a', id: 'shared-chat' })).toThrow(ChatValidationError);

        writeGroup(directories, { id: 'group-a', chats: ['chat-a'] });
        writeGroup(directories, { id: 'group-b', chats: ['chat-b'] });
        expect(resolveGroupRefFromRequest(directories, { id: 'chat-a' })).toEqual({ groupId: 'group-a', chatId: 'chat-a' });
        expect(resolveGroupRefFromRequest(directories, { group_id: 'group-a', id: 'chat-a' })).toEqual({
            groupId: 'group-a',
            chatId: 'chat-a',
        });

        fs.rmSync(directories.groups, { recursive: true, force: true });
        expect(() => resolveGroupRefFromRequest(directories, { id: 'chat-a' })).toThrow(ChatValidationError);
        expect(() => resolveGroupRefFromRequest(directories, { group_id: 'group-a' }, {
            allowNewChat: true,
            newChatId: 'new-chat',
        })).toThrow(ChatValidationError);

        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('resolveGroupRefFromRequest validates explicit group membership', async () => {
        const { resolveGroupRefFromRequest } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-group-resolve-'));
        const directories = makeDirectories(tmp);
        writeGroup(directories, {
            id: 'group-1',
            chat_id: 'chat-main',
            chats: ['chat-main', 'chat-2'],
        });
        expect(resolveGroupRefFromRequest(directories, { id: 'chat-2' })).toEqual({
            groupId: 'group-1',
            chatId: 'chat-2',
        });
        expect(resolveGroupRefFromRequest(directories, { group_id: 'group-1', id: 'chat-2' })).toEqual({
            groupId: 'group-1',
            chatId: 'chat-2',
        });
        expect(() => resolveGroupRefFromRequest(directories, { group_id: 'group-1', id: 'other' }))
            .toThrow(ChatValidationError);
        expect(resolveGroupRefFromRequest(directories, { group_id: 'group-1' }, {
            allowNewChat: true,
            newChatId: 'new-chat',
        })).toEqual({ groupId: 'group-1', chatId: 'new-chat' });
        fs.rmSync(tmp, { recursive: true, force: true });
    });

    test('normalizeLegacyChatIdFromFilename normalizes rename inputs', async () => {
        const { normalizeLegacyChatIdFromFilename } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');

        expect(normalizeLegacyChatIdFromFilename('Old Chat.jsonl')).toBe('Old Chat');
        expect(normalizeLegacyChatIdFromFilename('Old Chat')).toBe('Old Chat');
        expect(normalizeLegacyChatIdFromFilename('Chapter: 2.jsonl'))
            .toBe(path.parse(sanitize('Chapter: 2.jsonl')).name);

        expect(() => normalizeLegacyChatIdFromFilename('')).toThrow(ChatValidationError);
        expect(() => normalizeLegacyChatIdFromFilename(':::')).toThrow(ChatValidationError);
    });
});

describe('standard/group chat services', () => {
    /** @type {string} */
    let tmpDir;
    /** @type {ReturnType<typeof makeDirectories>} */
    let directories;
    /** @type {object} */
    let mockStore;

    beforeEach(async () => {
        const { setChatStoreForTests, resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        await resetChatStoreForTests();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-route-svc-'));
        directories = makeDirectories(tmpDir);
        fs.mkdirSync(path.join(directories.chats, 'Makima'), { recursive: true });
        writeGroup(directories, {
            id: 'group-a',
            chat_id: 'chat-a',
            chats: ['chat-a'],
        });
        writeGroup(directories, {
            id: 'group-b',
            chat_id: 'chat-b',
            chats: ['chat-b'],
        });
        mockStore = {
            name: 'mock',
            saveSnapshot: jest.fn(async () => ({})),
            getChat: jest.fn(async () => ({
                header: { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
                messages: [{ mes: 'hello' }],
                version: null,
            })),
            createChat: jest.fn(async () => ({})),
            deleteChat: jest.fn(async () => {}),
            renameChat: jest.fn(async () => {}),
            getChatInfo: jest.fn(async () => ({
                file_name: 'chat-a.jsonl',
                file_id: 'chat-a',
                chat_items: 1,
                last_mes: '2026-01-01T00:00:00.000Z',
                mes: 'hello',
            })),
            listChats: jest.fn(async () => ({ items: [{ file_id: 'chat-1', file_name: 'chat-1.jsonl' }], nextCursor: null })),
            searchChats: jest.fn(async () => ({ items: [{ file_id: 'chat-a', mes: 'hello', chat_items: 1 }], nextCursor: null })),
        };
        setChatStoreForTests(/** @type {import('../src/chat-storage/chat-store.js').ChatStore} */ (mockStore));
    });

    afterEach(async () => {
        const { resetChatStoreForTests } = await import('../src/chat-storage/index.js');
        await resetChatStoreForTests();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('saveStandardChat passes createIfMissing true', async () => {
        const { saveStandardChat } = await import('../src/endpoints/chats-service.js');
        await saveStandardChat('user', 'Makima.png', 'chat-1', [{ chat_metadata: {} }], true);
        expect(mockStore.saveSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ scopeId: 'Makima', chatId: 'chat-1' }),
            expect.any(Object),
            expect.objectContaining({ createIfMissing: true, force: true }),
        );
    });

    test('getStandardChat maps invalid path to ChatValidationError', async () => {
        const { getStandardChat } = await import('../src/endpoints/chats-service.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(getStandardChat(directories, 'user', '../evil.png', 'chat-1'))
            .rejects.toBeInstanceOf(ChatValidationError);
    });

    test('saveGroupChat rejects cross-group overwrite', async () => {
        const { saveGroupChat } = await import('../src/endpoints/chats-service.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(saveGroupChat(directories, 'user', {
            group_id: 'group-a',
            id: 'chat-b',
            chat: [{ chat_metadata: {} }],
        })).rejects.toBeInstanceOf(ChatValidationError);
        expect(mockStore.saveSnapshot).not.toHaveBeenCalled();
    });

    test('saveGroupChat allows legacy id-only save for known chat', async () => {
        const { saveGroupChat } = await import('../src/endpoints/chats-service.js');
        await saveGroupChat(directories, 'user', {
            id: 'chat-a',
            chat: [{ chat_metadata: {} }],
        });
        expect(mockStore.saveSnapshot).toHaveBeenCalledWith(
            expect.objectContaining({ scopeId: 'group-a', chatId: 'chat-a' }),
            expect.any(Object),
            expect.objectContaining({ createIfMissing: true }),
        );
    });

    test('importGroupSnapshot rejects chat id owned by another group', async () => {
        const { importGroupSnapshot } = await import('../src/endpoints/chats-service.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(importGroupSnapshot(directories, 'user', 'group-a', 'chat-b', {
            header: { chat_metadata: {}, user_name: 'unused', character_name: 'unused' },
            messages: [],
        })).rejects.toBeInstanceOf(ChatValidationError);
    });

    test('createNewGroupChat allows explicit new chat creation', async () => {
        const { createNewGroupChat } = await import('../src/endpoints/chats-service.js');
        await createNewGroupChat(directories, 'user', 'group-a', 'new-chat', [{
            chat_metadata: {},
            user_name: 'unused',
            character_name: 'unused',
        }]);
        expect(mockStore.createChat).toHaveBeenCalledWith(
            expect.objectContaining({ scopeId: 'group-a', chatId: 'new-chat' }),
            expect.any(Object),
            expect.any(Object),
        );
    });

    test('searchChats returns empty array for valid group with no chats', async () => {
        const { searchChats } = await import('../src/endpoints/chats-service.js');
        writeGroup(directories, { id: 'empty-group', chats: [] });
        mockStore.searchChats.mockResolvedValueOnce({ items: [], nextCursor: null });
        const results = await searchChats(directories, 'user', { group_id: 'empty-group', query: '' });
        expect(mockStore.searchChats).toHaveBeenCalledWith(
            expect.objectContaining({ scopeId: 'empty-group' }),
            expect.objectContaining({ chatIds: [] }),
        );
        expect(results).toEqual([]);
    });

    test('searchChats propagates invalid group id', async () => {
        const { searchChats } = await import('../src/endpoints/chats-service.js');
        const { mapChatRouteStatus } = await import('../src/chat-storage/route-helpers.js');
        const { ChatValidationError } = await import('../src/chat-storage/chat-storage-errors.js');
        await expect(searchChats(directories, 'user', { group_id: '../bad', query: '' }))
            .rejects.toBeInstanceOf(ChatValidationError);
        expect(mapChatRouteStatus(new ChatValidationError('x'))).toBe(400);
    });

    test('searchChats propagates group metadata storage failures', async () => {
        const { searchChats } = await import('../src/endpoints/chats-service.js');
        const { ChatStorageUnavailableError } = await import('../src/chat-storage/chat-storage-errors.js');
        const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
            const error = new Error('EIO');
            error.code = 'EIO';
            throw error;
        });
        await expect(searchChats(directories, 'user', { group_id: 'group-a', query: '' }))
            .rejects.toBeInstanceOf(ChatStorageUnavailableError);
        readSpy.mockRestore();
    });

    test('searchChats passes group chatIds for empty query', async () => {
        const { searchChats } = await import('../src/endpoints/chats-service.js');
        const results = await searchChats(directories, 'user', { group_id: 'group-a', query: '' });
        expect(mockStore.searchChats).toHaveBeenCalledWith(
            expect.objectContaining({ scope: 'group', scopeId: 'group-a' }),
            expect.objectContaining({ query: '', chatIds: ['chat-a'] }),
        );
        expect(results).toHaveLength(1);
    });

    test('storage unavailable surfaces from service layer', async () => {
        const { ChatStorageUnavailableError } = await import('../src/chat-storage/chat-storage-errors.js');
        const { saveStandardChat } = await import('../src/endpoints/chats-service.js');
        mockStore.saveSnapshot.mockRejectedValueOnce(new ChatStorageUnavailableError('down'));
        await expect(saveStandardChat('user', 'Makima.png', 'chat-1', [{ chat_metadata: {} }]))
            .rejects.toBeInstanceOf(ChatStorageUnavailableError);
    });

    test('listCharacterChats returns empty array when character chat directory is missing', async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const { setChatStoreForTests } = await import('../src/chat-storage/index.js');
        const store = new JsonlChatStore({ getDirectories: () => directories });
        setChatStoreForTests(store);

        const { listCharacterChats } = await import('../src/endpoints/chats-service.js');
        const results = await listCharacterChats('user', 'NoFolder.png');
        expect(results).toEqual([]);
    });

    test('renameStandardOrGroupChat returns normalized destination id for group rename', async () => {
        const { JsonlChatStore } = await import('../src/chat-storage/providers/jsonl-chat-store.js');
        const { createGroupChatRef } = await import('../src/chat-storage/chat-store.js');
        const { setChatStoreForTests } = await import('../src/chat-storage/index.js');
        const store = new JsonlChatStore({ getDirectories: () => directories });
        setChatStoreForTests(store);

        const header = { chat_metadata: { integrity: 'rename-group' }, user_name: 'unused', character_name: 'unused' };
        await store.createChat(createGroupChatRef('user', 'group-a', 'chat-a'), header, {
            initialMessages: [{ name: 'User', mes: 'hello', is_user: true, send_date: '2026-01-01T00:00:00.000Z' }],
        });

        const { renameStandardOrGroupChat } = await import('../src/endpoints/chats-service.js');
        const { normalizeLegacyChatIdFromFilename } = await import('../src/chat-storage/route-helpers.js');
        const newName = await renameStandardOrGroupChat(directories, 'user', {
            is_group: true,
            group_id: 'group-a',
            original_file: 'chat-a.jsonl',
            renamed_file: 'Chapter: 2.jsonl',
        });

        const expected = normalizeLegacyChatIdFromFilename('Chapter: 2.jsonl');
        expect(newName).toBe(expected);
        expect(fs.existsSync(path.join(directories.groupChats, `${expected}.jsonl`))).toBe(true);
        expect(fs.existsSync(path.join(directories.groupChats, 'chat-a.jsonl'))).toBe(false);
    });

    test('listRecentChats preserves avatar/group fields and pinned ordering', async () => {
        const { listRecentChats } = await import('../src/endpoints/chats-service.js');
        fs.mkdirSync(directories.characters, { recursive: true });
        fs.writeFileSync(path.join(directories.characters, 'Makima.png'), '');
        writeGroup(directories, {
            id: 'group-a',
            chat_id: 'group-chat',
            chats: ['group-chat'],
        });
        fs.writeFileSync(
            path.join(directories.chats, 'legacy-root.jsonl'),
            '{"chat_metadata":{},"user_name":"unused","character_name":"unused"}\n{"name":"User","is_user":true,"mes":"legacy"}\n',
        );

        mockStore.listChats.mockResolvedValueOnce({
            items: [{
                file_name: 'char-chat.jsonl',
                file_id: 'char-chat',
                chat_items: 2,
                mes: 'char',
                last_mes: '2026-01-02T00:00:00.000Z',
            }],
            nextCursor: null,
        });
        mockStore.searchChats.mockResolvedValueOnce({
            items: [{
                file_name: 'group-chat.jsonl',
                file_id: 'group-chat',
                chat_items: 1,
                mes: 'group',
                last_mes: 1_700_000_000_000,
            }],
            nextCursor: null,
        });

        const results = await listRecentChats(directories, 'user', {
            max: 10,
            pinned: [{ file_name: 'group-chat.jsonl', group: 'group-a' }],
        });
        expect(results[0].group).toBe('group-a');
        expect(results.some(item => item.avatar === 'Makima.png')).toBe(true);
        expect(results.some(item => item.file_name === 'legacy-root.jsonl')).toBe(true);
    });

    test('listRecentChats normalizes numeric, ISO and invalid timestamps', async () => {
        const { listRecentChats } = await import('../src/endpoints/chats-service.js');
        fs.mkdirSync(directories.characters, { recursive: true });
        fs.writeFileSync(path.join(directories.characters, 'Makima.png'), '');
        mockStore.listChats.mockResolvedValueOnce({
            items: [
                { file_name: 'n.jsonl', file_id: 'n', chat_items: 1, mes: 'n', last_mes: 1_700_000_100_000 },
                { file_name: 's.jsonl', file_id: 's', chat_items: 1, mes: 's', last_mes: '2026-01-03T00:00:00.000Z' },
                { file_name: 'i.jsonl', file_id: 'i', chat_items: 1, mes: 'i', last_mes: 'not-a-date' },
            ],
            nextCursor: null,
        });
        mockStore.searchChats.mockResolvedValue({ items: [], nextCursor: null });

        const results = await listRecentChats(directories, 'user', { max: 10 });
        expect(results.map(item => item.file_name)).toEqual(['s.jsonl', 'n.jsonl', 'i.jsonl']);
    });

    test('listRecentChats propagates provider failures', async () => {
        const { listRecentChats } = await import('../src/endpoints/chats-service.js');
        fs.mkdirSync(directories.characters, { recursive: true });
        fs.writeFileSync(path.join(directories.characters, 'Makima.png'), '');
        mockStore.listChats.mockRejectedValueOnce(new Error('list failed'));
        await expect(listRecentChats(directories, 'user')).rejects.toThrow('list failed');
    });
});

describe('mapChatRouteStatus', () => {
    test('maps validation and storage errors', async () => {
        const { mapChatRouteStatus } = await import('../src/chat-storage/route-helpers.js');
        const {
            ChatValidationError,
            ChatNotFoundError,
            ChatStorageUnavailableError,
        } = await import('../src/chat-storage/chat-storage-errors.js');
        expect(mapChatRouteStatus(new ChatValidationError('x'))).toBe(400);
        expect(mapChatRouteStatus(new ChatNotFoundError('x'))).toBe(404);
        expect(mapChatRouteStatus(new ChatStorageUnavailableError('x'))).toBe(503);
        expect(mapChatRouteStatus(new Error('x'))).toBe(500);
    });
});
