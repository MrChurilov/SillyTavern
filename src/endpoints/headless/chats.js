import fs from 'node:fs';
import path from 'node:path';

import { tryParse } from '../../util.js';

import { assertSafeCharacterId } from './characters.js';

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
