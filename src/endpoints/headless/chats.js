import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { trySaveChat } from '../chats.js';
import { humanizedDateTime, sanitizeSafeCharacterReplacements, tryParse } from '../../util.js';

import { assertSafeCharacterId, getHeadlessCharacter } from './characters.js';
import {
    getCharacterCreateChatLockKey,
    getChatLockKey,
    withHeadlessLock,
} from './locks.js';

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
 * @param {string} filePath
 * @returns {Promise<{ fileName: string, title: string, messageCount: number, lastModified: string } | null>}
 */
async function readChatFileSummary(filePath) {
    const fileName = assertSafeChatFileName(path.basename(filePath));
    if (!fileName) {
        return null;
    }

    try {
        const stats = await fs.promises.stat(filePath);
        const content = await fs.promises.readFile(filePath, 'utf8');
        const lines = content.split(/\r?\n/).filter(line => line.length > 0);
        const messageCount = lines.length > 1 ? lines.length - 1 : 0;

        return {
            fileName,
            title: path.parse(fileName).name,
            messageCount,
            lastModified: new Date(stats.mtimeMs).toISOString(),
        };
    } catch (err) {
        console.warn('Could not read headless chat file:', fileName, err?.message ?? err);
        return null;
    }
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename
 * @returns {Promise<'not_found' | { characterId: string, chats: object[] }>}
 */
export async function listHeadlessCharacterChats(directories, characterId) {
    const resolvedCharacters = path.resolve(directories.characters);
    const characterPath = path.resolve(directories.characters, characterId);

    if (!characterPath.startsWith(resolvedCharacters + path.sep) || !fs.existsSync(characterPath)) {
        return 'not_found';
    }

    const chatFolder = getCharacterChatFolder(directories, characterId);
    if (!chatFolder || !fs.existsSync(chatFolder)) {
        return { characterId, chats: [] };
    }

    const entries = await fs.promises.readdir(chatFolder, { withFileTypes: true });
    const jsonlFiles = entries
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => entry.name);

    const summaries = await Promise.all(
        jsonlFiles.map(file => readChatFileSummary(path.join(chatFolder, file))),
    );

    const chats = summaries
        .filter(summary => summary !== null)
        .map(summary => ({
            id: encodeChatId({ characterId, chatFile: summary.fileName }),
            fileName: summary.fileName,
            title: summary.title,
            messageCount: summary.messageCount,
            lastModified: summary.lastModified,
        }))
        .sort((a, b) => new Date(b.lastModified).getTime() - new Date(a.lastModified).getTime());

    return { characterId, chats };
}

/**
 * @param {string} content JSONL file contents
 * @returns {{ metadata: object, messages: object[] }}
 */
function parseHeadlessJsonl(content) {
    const lines = content.split(/\r?\n/);
    let metadata = {};

    if (lines.length > 0 && lines[0].trim().length > 0) {
        const parsed = tryParse(lines[0]);
        if (parsed && typeof parsed === 'object') {
            metadata = parsed;
        }
    }

    const messages = [];
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) {
            continue;
        }
        const parsed = tryParse(line);
        if (parsed && typeof parsed === 'object') {
            messages.push(normalizeHeadlessMessage(parsed));
        }
    }

    return { metadata, messages };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | { chat: object }>}
 */
export async function loadHeadlessChat(directories, chatId) {
    const decoded = decodeChatId(chatId);
    if (!decoded) {
        return 'invalid_chat_id';
    }

    const { characterId, chatFile } = decoded;
    const resolvedCharacters = path.resolve(directories.characters);
    const characterPath = path.resolve(directories.characters, characterId);

    if (!characterPath.startsWith(resolvedCharacters + path.sep) || !fs.existsSync(characterPath)) {
        return 'character_not_found';
    }

    const chatFolder = getCharacterChatFolder(directories, characterId);
    if (!chatFolder) {
        return 'invalid_chat_id';
    }

    const chatFilePath = path.resolve(chatFolder, chatFile);
    if (!chatFilePath.startsWith(chatFolder + path.sep)) {
        return 'invalid_chat_id';
    }

    if (!fs.existsSync(chatFilePath)) {
        return 'chat_not_found';
    }

    let content;
    try {
        content = await fs.promises.readFile(chatFilePath, 'utf8');
    } catch (err) {
        console.warn('Could not read headless chat file:', chatFile, err?.message ?? err);
        return 'chat_not_found';
    }

    const { metadata, messages } = parseHeadlessJsonl(content);

    return {
        chat: {
            id: chatId,
            characterId,
            fileName: chatFile,
            title: path.parse(chatFile).name,
            metadata,
            messages,
        },
    };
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
 * @param {string} chatFolder
 * @param {string} basename Chat basename without .jsonl
 * @returns {string} Unique .jsonl filename
 */
function getUniqueChatFileName(chatFolder, basename) {
    let fileName = `${basename}.jsonl`;
    if (!fs.existsSync(path.join(chatFolder, fileName))) {
        return fileName;
    }

    const suffix = crypto.randomBytes(4).toString('hex');
    fileName = `${basename}-${suffix}.jsonl`;
    if (!fs.existsSync(path.join(chatFolder, fileName))) {
        return fileName;
    }

    let counter = 1;
    while (counter < 10000) {
        fileName = `${basename}-${suffix}-${counter}.jsonl`;
        if (!fs.existsSync(path.join(chatFolder, fileName))) {
            return fileName;
        }
        counter++;
    }

    return `${basename}-${crypto.randomUUID()}.jsonl`;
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
    const character = await getHeadlessCharacter(directories, characterId);
    if (!character) {
        return 'not_found';
    }

    const chatFolder = getCharacterChatFolder(directories, characterId);
    if (!chatFolder) {
        throw new Error('Invalid character chat folder');
    }

    if (!fs.existsSync(chatFolder)) {
        fs.mkdirSync(chatFolder, { recursive: true });
    }

    const fallbackName = character.name || path.parse(characterId).name;
    const titlePrefix = sanitizeChatTitlePrefix(title, fallbackName);
    if (!titlePrefix) {
        throw new Error('Invalid chat title');
    }

    const chatBasename = `${titlePrefix} - ${humanizedDateTime()}`;
    const chatFile = getUniqueChatFileName(chatFolder, chatBasename);
    const chatFilePath = path.resolve(chatFolder, chatFile);

    if (!chatFilePath.startsWith(chatFolder + path.sep)) {
        throw new Error('Invalid chat file path');
    }

    const chatData = [buildHeadlessChatHeader()];
    const firstMessage = buildHeadlessFirstMessage(character);
    if (firstMessage) {
        chatData.push(firstMessage);
    }

    const cardName = path.parse(characterId).name;
    // Same contract as POST /api/chats/save: absolute path to the .jsonl under directories.chats/{cardName}/
    await trySaveChat(chatData, chatFilePath, true, handle, cardName, directories.backups);

    const chatId = encodeChatId({ characterId, chatFile });
    const loaded = await loadHeadlessChat(directories, chatId);
    if (loaded === 'invalid_chat_id' || loaded === 'character_not_found' || loaded === 'chat_not_found') {
        throw new Error('Failed to load chat after create');
    }

    return loaded;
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
 * @param {string} content JSONL file contents
 * @returns {{ metadata: object, rawMessages: object[] }}
 */
function parseHeadlessJsonlRaw(content) {
    const lines = content.split(/\r?\n/);
    let metadata = {};

    if (lines.length > 0 && lines[0].trim().length > 0) {
        const parsed = tryParse(lines[0]);
        if (parsed && typeof parsed === 'object') {
            metadata = parsed;
        }
    }

    const rawMessages = [];
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) {
            continue;
        }
        const parsed = tryParse(line);
        if (parsed && typeof parsed === 'object') {
            rawMessages.push(parsed);
        }
    }

    return { metadata, rawMessages };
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
    const { raw, ...message } = normalizeHeadlessMessage(rawMessage);
    return message;
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} chatId External base64url chat id
 * @returns {Promise<'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | { characterId: string, chatFile: string, chatFilePath: string, cardName: string }>}
 */
async function resolveHeadlessChatWriteTarget(directories, chatId) {
    const decoded = decodeChatId(chatId);
    if (!decoded) {
        return 'invalid_chat_id';
    }

    const { characterId, chatFile } = decoded;
    const resolvedCharacters = path.resolve(directories.characters);
    const characterPath = path.resolve(directories.characters, characterId);

    if (!characterPath.startsWith(resolvedCharacters + path.sep) || !fs.existsSync(characterPath)) {
        return 'character_not_found';
    }

    const chatFolder = getCharacterChatFolder(directories, characterId);
    if (!chatFolder) {
        return 'invalid_chat_id';
    }

    const chatFilePath = path.resolve(chatFolder, chatFile);
    if (!chatFilePath.startsWith(chatFolder + path.sep)) {
        return 'invalid_chat_id';
    }

    if (!fs.existsSync(chatFilePath)) {
        return 'chat_not_found';
    }

    return {
        characterId,
        chatFile,
        chatFilePath,
        cardName: path.parse(characterId).name,
    };
}

/**
 * @param {string} chatFilePath
 * @returns {Promise<'chat_not_found' | { metadata: object, rawMessages: object[] }>}
 */
async function readHeadlessChatRaw(chatFilePath) {
    try {
        const content = await fs.promises.readFile(chatFilePath, 'utf8');
        return parseHeadlessJsonlRaw(content);
    } catch (err) {
        console.warn('Could not read headless chat file:', path.basename(chatFilePath), err?.message ?? err);
        return 'chat_not_found';
    }
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {{ chatFilePath: string, cardName: string, handle: string, metadata: object, rawMessages: object[], newLine: object }} params
 */
async function saveHeadlessChatLines(directories, { chatFilePath, cardName, handle, metadata, rawMessages, newLine }) {
    const chatData = [metadata, ...rawMessages, newLine];
    await trySaveChat(chatData, chatFilePath, true, handle, cardName, directories.backups);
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

    const target = await resolveHeadlessChatWriteTarget(directories, chatId);
    if (typeof target === 'string') {
        return target;
    }

    const raw = await readHeadlessChatRaw(target.chatFilePath);
    if (raw === 'chat_not_found') {
        return 'chat_not_found';
    }

    const resolvedUserName = resolveHeadlessUserName(raw.metadata, userName);
    const rawUserMessage = buildHeadlessUserMessage(resolvedUserName, message);

    await saveHeadlessChatLines(directories, {
        ...target,
        handle,
        metadata: raw.metadata,
        rawMessages: raw.rawMessages,
        newLine: rawUserMessage,
    });

    const loaded = await loadHeadlessChat(directories, chatId);
    if (loaded === 'invalid_chat_id' || loaded === 'character_not_found' || loaded === 'chat_not_found') {
        throw new Error('Failed to load chat after append');
    }

    return {
        chat: loaded.chat,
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
    const target = await resolveHeadlessChatWriteTarget(directories, chatId);
    if (typeof target === 'string') {
        return target;
    }

    const raw = await readHeadlessChatRaw(target.chatFilePath);
    if (raw === 'chat_not_found') {
        return 'chat_not_found';
    }

    const rawAssistantMessage = buildHeadlessAssistantMessage({
        content,
        characterName,
        model,
        providerType,
        genStarted,
        genFinished,
    });

    await saveHeadlessChatLines(directories, {
        ...target,
        handle,
        metadata: raw.metadata,
        rawMessages: raw.rawMessages,
        newLine: rawAssistantMessage,
    });

    const loaded = await loadHeadlessChat(directories, chatId);
    if (loaded === 'invalid_chat_id' || loaded === 'character_not_found' || loaded === 'chat_not_found') {
        throw new Error('Failed to load chat after append');
    }

    return {
        chat: loaded.chat,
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
