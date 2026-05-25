import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {{ characterId: string, chatFile: string }} params
 * @returns {string} URL-safe base64 external chat id
 */
export function encodeChatId({ characterId, chatFile }) {
    const payload = JSON.stringify({ characterId, chatFile });
    return Buffer.from(payload, 'utf8').toString('base64url');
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
