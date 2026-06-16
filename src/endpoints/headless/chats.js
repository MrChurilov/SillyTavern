import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { ChatNotFoundError } from '../../chat-storage/chat-storage-errors.js';
import { getChatStore } from '../../chat-storage/index.js';
import { humanizedDateTime, sanitizeSafeCharacterReplacements } from '../../util.js';

import { buildHeadlessCharacterChatRef, buildHeadlessCharacterScopeRef } from './chat-refs.js';
import { assertSafeCharacterId, getHeadlessCharacter } from './characters.js';
import {
    getCharacterCreateChatLockKey,
    getChatLockKey,
    withHeadlessLock,
} from './locks.js';
import { headlessStorageResultFromError } from './storage-errors.js';

/** @type {typeof getHeadlessCharacter | null} */
let testHeadlessCharacterLoader = null;

/**
 * Override character resolution in unit tests only.
 *
 * @param {typeof getHeadlessCharacter | null} loader
 */
export function _setHeadlessCharacterLoaderForTests(loader) {
    testHeadlessCharacterLoader = loader;
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId
 */
async function resolveHeadlessCharacter(directories, characterId) {
    if (testHeadlessCharacterLoader) {
        return testHeadlessCharacterLoader(directories, characterId);
    }
    return getHeadlessCharacter(directories, characterId);
}

/**
 * @param {{ characterId: string, chatFile: string }} params
 * @returns {string} URL-safe base64 external chat id
 */
export function encodeChatId({ characterId, chatFile }) {
    const payload = JSON.stringify({ characterId, chatFile });
    return Buffer.from(payload, 'utf8').toString('base64url');
}

/**
 * @param {string} chatId External base64url chat id (may be URL-encoded)
 * @returns {{ characterId: string, chatFile: string } | null}
 */
export function decodeChatId(chatId) {
    if (typeof chatId !== 'string' || chatId.length === 0) {
        return null;
    }

    let encoded = chatId;
    try {
        encoded = decodeURIComponent(chatId);
    } catch {
        return null;
    }

    let json;
    try {
        const jsonStr = Buffer.from(encoded, 'base64url').toString('utf8');
        json = JSON.parse(jsonStr);
    } catch {
        return null;
    }

    if (!json || typeof json !== 'object') {
        return null;
    }

    const { characterId, chatFile } = json;
    if (typeof characterId !== 'string' || typeof chatFile !== 'string') {
        return null;
    }

    const safeCharacterId = assertSafeCharacterId(characterId);
    const safeChatFile = assertSafeChatFileName(chatFile);
    if (!safeCharacterId || !safeChatFile) {
        return null;
    }

    return { characterId: safeCharacterId, chatFile: safeChatFile };
}

/**
 * @param {object} rawMessage Parsed JSONL message line
 * @returns {object} Normalized headless message
 */
export function normalizeHeadlessMessage(rawMessage) {
    let role = 'assistant';
    if (rawMessage.is_user === true) {
        role = 'user';
    } else if (rawMessage.is_system === true) {
        role = 'system';
    }

    return {
        role,
        name: rawMessage.name ?? '',
        content: rawMessage.mes ?? '',
        sendDate: rawMessage.send_date ?? rawMessage.sendDate ?? '',
        raw: rawMessage,
    };
}

/**
 * @param {string} chatFile
 * @returns {string | null}
 */
function assertSafeChatFileName(chatFile) {
    if (typeof chatFile !== 'string' || chatFile.length === 0) {
        return null;
    }

    if (chatFile.includes('/') || chatFile.includes('\\')) {
        return null;
    }

    const basename = path.basename(chatFile);
    if (basename !== chatFile || !basename.endsWith('.jsonl')) {
        return null;
    }

    if (basename === '.' || basename === '..') {
        return null;
    }

    return basename;
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @returns {string | null} Resolved chat folder path, or null if unsafe
 */
export function getCharacterChatFolder(directories, characterId) {
    const folderName = path.parse(characterId).name;
    const resolvedChats = path.resolve(directories.chats);
    const folderPath = path.resolve(directories.chats, folderName);

    if (!folderPath.startsWith(resolvedChats + path.sep)) {
        return null;
    }

    return folderPath;
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @returns {boolean}
 */
function isHeadlessCharacterPresent(directories, characterId) {
    const resolvedCharacters = path.resolve(directories.characters);
    const characterPath = path.resolve(directories.characters, characterId);

    return characterPath.startsWith(resolvedCharacters + path.sep) && fs.existsSync(characterPath);
}

/**
 * @param {unknown} lastMes
 * @returns {string}
 */
function formatHeadlessLastModified(lastMes) {
    if (typeof lastMes === 'number') {
        return new Date(lastMes).toISOString();
    }
    if (typeof lastMes === 'string' && lastMes.length > 0) {
        return lastMes;
    }
    return new Date().toISOString();
}

/**
 * @param {string} chatId
 * @param {string} characterId
 * @param {string} chatFile
 * @param {import('../../chat-storage/chat-store.js').ChatSnapshot} snapshot
 * @returns {{ chat: object }}
 */
function snapshotToHeadlessChat(chatId, characterId, chatFile, snapshot) {
    return {
        chat: {
            id: chatId,
            characterId,
            fileName: chatFile,
            title: path.parse(chatFile).name,
            metadata: snapshot.header,
            messages: snapshot.messages.map(normalizeHeadlessMessage),
        },
    };
}

/**
 * @param {import('../../chat-storage/chat-store.js').ChatPage | object[]} listed
 * @returns {object[]}
 */
function extractPageItems(listed) {
    if (Array.isArray(listed)) {
        return listed;
    }
    return Array.isArray(listed?.items) ? listed.items : [];
}

/**
 * Preserve legacy headless contract by collecting all pages.
 *
 * @param {import('../../chat-storage/chat-store.js').ChatStore} store
 * @param {import('../../chat-storage/chat-store.js').ChatScopeRef} scopeRef
 * @param {{ withMetadata?: boolean }} [options]
 * @returns {Promise<object[]>}
 */
async function listAllChatsForHeadless(store, scopeRef, options = {}) {
    const limit = 200;
    const maxPages = 100;
    const maxItems = 5000;
    /** @type {object[]} */
    const all = [];
    /** @type {Set<string>} */
    const seenCursors = new Set();
    let cursor = undefined;

    for (let page = 0; page < maxPages; page++) {
        const listed = await store.listChats(scopeRef, { ...options, limit, cursor });
        const items = extractPageItems(listed);
        all.push(...items);
        if (all.length > maxItems) {
            throw new Error('Headless list exceeds safety limit');
        }

        const nextCursor = Array.isArray(listed) ? null : (listed?.nextCursor ?? null);
        if (!nextCursor) {
            return all;
        }
        if (seenCursors.has(nextCursor)) {
            throw new Error('Detected repeated pagination cursor while listing headless chats');
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
    }

    throw new Error('Headless list exceeded safety page limit');
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {string} handle User handle for ChatStore
 * @returns {'invalid_chat_id' | 'character_not_found' | { characterId: string, chatFile: string, chatRef: import('../../chat-storage/chat-store.js').ChatRef }}
 */
function resolveHeadlessChatContext(directories, chatId, handle) {
    const decoded = decodeChatId(chatId);
    if (!decoded) {
        return 'invalid_chat_id';
    }

    const { characterId, chatFile } = decoded;
    if (!isHeadlessCharacterPresent(directories, characterId)) {
        return 'character_not_found';
    }

    return {
        characterId,
        chatFile,
        chatRef: buildHeadlessCharacterChatRef(handle, characterId, chatFile),
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @param {string} handle
 * @returns {Promise<'not_found' | { characterId: string, chats: object[] }>}
 */
export async function listHeadlessCharacterChats(directories, characterId, { handle }) {
    if (!isHeadlessCharacterPresent(directories, characterId)) {
        return 'not_found';
    }

    const scopeRef = buildHeadlessCharacterScopeRef(handle, characterId);
    let listed;
    try {
        listed = await listAllChatsForHeadless(getChatStore(), scopeRef);
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            return { characterId, chats: [] };
        }
        headlessStorageResultFromError(error);
        throw error;
    }

    const chats = listed
        .filter(entry => entry?.file_name)
        .map(entry => ({
            id: encodeChatId({ characterId, chatFile: entry.file_name }),
            fileName: entry.file_name,
            title: path.parse(entry.file_name).name,
            messageCount: entry.chat_items ?? 0,
            lastModified: formatHeadlessLastModified(entry.last_mes),
        }))
        .sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());

    return { characterId, chats };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {{ handle: string }} options
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | { chat: object }>}
 */
export async function loadHeadlessChat(directories, chatId, { handle }) {
    const context = resolveHeadlessChatContext(directories, chatId, handle);
    if (typeof context === 'string') {
        return context;
    }

    try {
        const snapshot = await getChatStore().getChat(context.chatRef);
        return snapshotToHeadlessChat(chatId, context.characterId, context.chatFile, snapshot);
    } catch (error) {
        return headlessStorageResultFromError(error);
    }
}

/**
 * @param {string | undefined} title Optional title from request body
 * @param {string} fallback Character name or PNG basename
 * @returns {string | null} Safe chat basename prefix, or null if unsafe
 */
function sanitizeChatTitlePrefix(title, fallback) {
    let prefix = typeof title === 'string' ? title.trim() : '';
    if (!prefix) {
        prefix = fallback;
    }

    prefix = sanitize(prefix, { replacement: sanitizeSafeCharacterReplacements }).trim();
    if (!prefix) {
        prefix = fallback;
    }

    if (prefix.includes('/') || prefix.includes('\\')) {
        return null;
    }

    return prefix;
}

/**
 * @param {Set<string>} existingChatIds Basenames without `.jsonl`
 * @param {string} basename Chat basename without `.jsonl`
 * @returns {string} Unique chat basename without `.jsonl`
 */
function getUniqueChatBasename(existingChatIds, basename) {
    if (!existingChatIds.has(basename)) {
        return basename;
    }

    const suffix = crypto.randomBytes(4).toString('hex');
    let candidate = `${basename}-${suffix}`;
    if (!existingChatIds.has(candidate)) {
        return candidate;
    }

    let counter = 1;
    while (counter < 10000) {
        candidate = `${basename}-${suffix}-${counter}`;
        if (!existingChatIds.has(candidate)) {
            return candidate;
        }
        counter++;
    }

    return `${basename}-${crypto.randomUUID()}`;
}

/**
 * @returns {object} SillyTavern-compatible chat header (line 0)
 */
function buildHeadlessChatHeader() {
    return {
        chat_metadata: {
            integrity: crypto.randomUUID(),
            note_prompt: '',
            note_interval: 1,
            note_position: 1,
            note_depth: 4,
            note_role: 0,
            tainted: true,
            timedWorldInfo: {
                sticky: {},
                cooldown: {},
            },
        },
        user_name: 'unused',
        character_name: 'unused',
    };
}

/**
 * @param {{ name: string, first_mes: string }} character Normalized headless character
 * @returns {object | null} First assistant message, or null if no first_mes
 */
function buildHeadlessFirstMessage(character) {
    const firstMes = (character.first_mes ?? '').trim();
    if (!firstMes) {
        return null;
    }

    const sendDate = new Date().toISOString();
    return {
        name: character.name,
        is_user: false,
        is_system: false,
        send_date: sendDate,
        mes: firstMes,
        extra: {},
        swipes: [firstMes],
        swipe_id: 0,
        swipe_info: [
            {
                send_date: sendDate,
                extra: {},
            },
        ],
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @param {{ title?: string, handle: string }} options
 * @returns {Promise<'not_found' | { chat: object }>}
 */
export async function createHeadlessCharacterChatUnlocked(directories, characterId, { title, handle }) {
    const character = await resolveHeadlessCharacter(directories, characterId);
    if (!character) {
        return 'not_found';
    }

    const fallbackName = character.name || path.parse(characterId).name;
    const titlePrefix = sanitizeChatTitlePrefix(title, fallbackName);
    if (!titlePrefix) {
        throw new Error('Invalid chat title');
    }

    const scopeRef = buildHeadlessCharacterScopeRef(handle, characterId);
    let listed = [];
    try {
        listed = await getChatStore().listChats(scopeRef);
    } catch (error) {
        if (!(error instanceof ChatNotFoundError)) {
            throw error;
        }
    }
    const existingChatIds = new Set(listed.map(entry => entry.file_id).filter(Boolean));

    const chatBasename = `${titlePrefix} - ${humanizedDateTime()}`;
    const uniqueBasename = getUniqueChatBasename(existingChatIds, chatBasename);
    const chatFile = `${uniqueBasename}.jsonl`;
    const chatRef = buildHeadlessCharacterChatRef(handle, characterId, chatFile);
    const header = buildHeadlessChatHeader();
    const firstMessage = buildHeadlessFirstMessage(character);

    const snapshot = await getChatStore().createChat(chatRef, header, {
        force: true,
        initialMessages: firstMessage ? [firstMessage] : [],
    });

    const chatId = encodeChatId({ characterId, chatFile });
    return snapshotToHeadlessChat(chatId, characterId, chatFile, snapshot);
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @param {{ title?: string, handle: string }} options
 * @returns {Promise<'not_found' | { chat: object }>}
 */
export async function createHeadlessCharacterChat(directories, characterId, { title, handle }) {
    return withHeadlessLock(getCharacterCreateChatLockKey(characterId), () =>
        createHeadlessCharacterChatUnlocked(directories, characterId, { title, handle }),
    );
}

/**
 * @param {object} metadata Chat header (line 0)
 * @param {string | undefined} profileName req.user.profile.name
 * @returns {string}
 */
function resolveHeadlessUserName(metadata, profileName) {
    const headerName = metadata?.user_name;
    if (typeof headerName === 'string' && headerName.length > 0 && headerName !== 'unused') {
        return headerName;
    }

    // TODO: Resolve active SillyTavern persona name (settings/persona) for full UI parity.
    if (typeof profileName === 'string' && profileName.trim().length > 0) {
        return profileName.trim();
    }

    return 'User';
}

/**
 * @param {string} userName
 * @param {string} message Raw message text (not trimmed)
 * @returns {object} SillyTavern-compatible user message line
 */
function buildHeadlessUserMessage(userName, message) {
    const sendDate = new Date().toISOString();
    return {
        name: userName,
        is_user: true,
        is_system: false,
        send_date: sendDate,
        mes: message,
        extra: {
            isSmallSys: false,
        },
    };
}

/**
 * @param {object} rawMessage
 * @returns {object} Normalized message without raw
 */
function normalizeHeadlessMessageResponse(rawMessage) {
    const normalized = normalizeHeadlessMessage(rawMessage);
    delete normalized.raw;
    return normalized;
}

/**
 * @param {{ content: string, characterName: string, model: string, providerType?: string, genStarted: string, genFinished: string }} params
 * @returns {object}
 */
function buildHeadlessAssistantMessage({ content, characterName, model, providerType, genStarted, genFinished }) {
    const sendDate = genFinished;
    const extra = {
        api: providerType ?? 'headless',
        model,
    };

    return {
        extra,
        name: characterName,
        is_user: false,
        is_system: false,
        send_date: sendDate,
        mes: content,
        title: '',
        gen_started: genStarted,
        gen_finished: genFinished,
        swipes: [content],
        swipe_id: 0,
        swipe_info: [
            {
                send_date: sendDate,
                gen_started: genStarted,
                gen_finished: genFinished,
                extra: { ...extra },
            },
        ],
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {{ message: unknown, userName?: string, handle: string }} options
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | 'invalid_message' | { chat: object, message: object }>}
 */
export async function appendHeadlessUserMessageUnlocked(directories, chatId, { message, userName, handle }) {
    if (typeof message !== 'string' || message.trim().length === 0) {
        return 'invalid_message';
    }

    const context = resolveHeadlessChatContext(directories, chatId, handle);
    if (typeof context === 'string') {
        return context;
    }

    let header;
    try {
        header = await getChatStore().getChatHeader(context.chatRef);
    } catch (error) {
        return headlessStorageResultFromError(error);
    }

    const resolvedUserName = resolveHeadlessUserName(header, userName);
    const rawUserMessage = buildHeadlessUserMessage(resolvedUserName, message);

    let snapshot;
    try {
        snapshot = await getChatStore().appendMessages(context.chatRef, [rawUserMessage], {
            force: true,
            returnSnapshot: true,
        });
    } catch (error) {
        return headlessStorageResultFromError(error);
    }

    const snapshotResult = snapshot?.snapshot ?? snapshot;
    return {
        chat: snapshotToHeadlessChat(chatId, context.characterId, context.chatFile, snapshotResult).chat,
        message: normalizeHeadlessMessageResponse(rawUserMessage),
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {{ message: unknown, userName?: string, handle: string }} options
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | 'invalid_message' | { chat: object, message: object }>}
 */
export async function appendHeadlessUserMessage(directories, chatId, options) {
    return withHeadlessLock(getChatLockKey(chatId), () =>
        appendHeadlessUserMessageUnlocked(directories, chatId, options),
    );
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {{ content: string, characterName: string, model: string, providerType?: string, genStarted: string, genFinished: string, handle: string }} options
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | { chat: object, message: object }>}
 */
export async function appendHeadlessAssistantMessageUnlocked(directories, chatId, { content, characterName, model, providerType, genStarted, genFinished, handle }) {
    const context = resolveHeadlessChatContext(directories, chatId, handle);
    if (typeof context === 'string') {
        return context;
    }

    const rawAssistantMessage = buildHeadlessAssistantMessage({
        content,
        characterName,
        model,
        providerType,
        genStarted,
        genFinished,
    });

    let snapshot;
    try {
        snapshot = await getChatStore().appendMessages(context.chatRef, [rawAssistantMessage], {
            force: true,
            returnSnapshot: true,
        });
    } catch (error) {
        return headlessStorageResultFromError(error);
    }

    const snapshotResult = snapshot?.snapshot ?? snapshot;
    return {
        chat: snapshotToHeadlessChat(chatId, context.characterId, context.chatFile, snapshotResult).chat,
        message: normalizeHeadlessMessageResponse(rawAssistantMessage),
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @param {{ content: string, characterName: string, model: string, providerType?: string, genStarted: string, genFinished: string, handle: string }} options
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | { chat: object, message: object }>}
 */
export async function appendHeadlessAssistantMessage(directories, chatId, options) {
    return withHeadlessLock(getChatLockKey(chatId), () =>
        appendHeadlessAssistantMessageUnlocked(directories, chatId, options),
    );
}
