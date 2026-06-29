import path from 'node:path';
import fs from 'node:fs';

import {
    getChatStore,
    createCharacterChatRef,
    createChatScopeRef,
    createGroupChatRef,
    characterScopeIdFromAvatarUrl,
    collectAllChatPages,
    resolveGroupRefFromRequest,
    parseAndValidateJsonlSnapshot,
    getGroupChatIdsFromMetadata,
    loadGroupChatLegacyResponse,
    legacyChatArrayToSnapshot,
    snapshotToLegacyChatArray,
    normalizeLegacyChatIdFromFilename,
    ChatValidationError,
    ChatNotFoundError,
    getChatInfo as getLegacyChatInfo,
} from '../chat-storage/index.js';
import { isPathUnderParent } from '../util.js';

/**
 * @param {string} [lastMessage]
 * @returns {string}
 */
export function getPreviewMessage(lastMessage) {
    const strlen = 400;
    if (!lastMessage) {
        return '';
    }
    return lastMessage.length > strlen
        ? '...' + lastMessage.substring(lastMessage.length - strlen)
        : lastMessage;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeRecentTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim()) {
        const numeric = Number(value);
        if (Number.isFinite(numeric)) {
            return numeric;
        }
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return 0;
}

/**
 * @param {string} handle
 * @param {string} avatarUrl
 * @param {string} fileName
 * @param {object[]} chatData
 * @param {boolean} [force]
 */
export async function saveStandardChat(handle, avatarUrl, fileName, chatData, force = false) {
    const scopeId = characterScopeIdFromAvatarUrl(avatarUrl);
    const ref = createCharacterChatRef(handle, scopeId, String(fileName));
    const snapshot = legacyChatArrayToSnapshot(chatData);
    await getChatStore().saveSnapshot(ref, snapshot, { force, createIfMissing: true });
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {string} avatarUrl
 * @param {string} fileName
 */
export async function getStandardChat(directories, handle, avatarUrl, fileName) {
    const scopeId = characterScopeIdFromAvatarUrl(avatarUrl);
    if (!isPathUnderParent(directories.chats, path.join(directories.chats, scopeId))) {
        throw new ChatValidationError('Invalid character chat path');
    }
    const ref = createCharacterChatRef(handle, scopeId, normalizeLegacyChatIdFromFilename(fileName));
    const snapshot = await getChatStore().getChat(ref);
    return snapshotToLegacyChatArray(snapshot);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function renameStandardOrGroupChat(directories, handle, body) {
    const oldChatId = normalizeLegacyChatIdFromFilename(body.original_file);
    const newChatId = normalizeLegacyChatIdFromFilename(body.renamed_file);
    const ref = body.is_group
        ? (() => {
            const resolved = resolveGroupRefFromRequest(directories, { ...body, id: oldChatId });
            return createGroupChatRef(handle, resolved.groupId, oldChatId);
        })()
        : createCharacterChatRef(handle, characterScopeIdFromAvatarUrl(body.avatar_url), oldChatId);
    await getChatStore().renameChat(ref, { newChatId });
    return newChatId;
}

/**
 * @param {string} handle
 * @param {string} avatarUrl
 * @param {string} chatFile
 */
export async function deleteStandardChat(handle, avatarUrl, chatFile) {
    const chatId = path.parse(String(chatFile)).name;
    const ref = createCharacterChatRef(handle, characterScopeIdFromAvatarUrl(avatarUrl), chatId);
    await getChatStore().deleteChat(ref);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function exportChat(directories, handle, body) {
    const chatId = path.parse(String(body.file)).name;
    const ref = body.is_group
        ? (() => {
            const resolved = resolveGroupRefFromRequest(directories, { ...body, id: chatId });
            return createGroupChatRef(handle, resolved.groupId, chatId);
        })()
        : createCharacterChatRef(handle, characterScopeIdFromAvatarUrl(body.avatar_url), chatId);

    const snapshot = await getChatStore().getChat(ref);
    const legacyChat = snapshotToLegacyChatArray(snapshot);

    if (body.format === 'jsonl') {
        return {
            format: 'jsonl',
            result: legacyChat.map(line => JSON.stringify(line)).join('\n'),
        };
    }

    let buffer = '';
    for (const data of legacyChat) {
        if (data.is_system) {
            continue;
        }
        if (data.mes) {
            const name = data.name;
            const message = (data?.extra?.display_text || data?.mes || '').replace(/\r?\n/g, '\n');
            buffer += (`${name}: ${message}\n\n`);
        }
    }
    return { format: 'text', result: buffer };
}

/**
 * @param {string} handle
 * @param {string} avatarUrl
 * @param {string} fileName
 * @param {object} snapshot
 */
export async function importCharacterSnapshot(handle, avatarUrl, fileName, snapshot) {
    const ref = createCharacterChatRef(handle, characterScopeIdFromAvatarUrl(avatarUrl), path.parse(fileName).name);
    await getChatStore().createChat(ref, snapshot.header, {
        force: false,
        initialMessages: snapshot.messages,
    });
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {string} groupId
 * @param {string} newChatId
 * @param {object} snapshot
 */
export async function importGroupSnapshot(directories, handle, groupId, newChatId, snapshot) {
    const resolved = resolveGroupRefFromRequest(directories, { group_id: groupId }, {
        allowNewChat: true,
        newChatId,
    });
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    await getChatStore().createChat(ref, snapshot.header, {
        force: false,
        initialMessages: snapshot.messages,
    });
    return resolved.chatId;
}

/**
 * Explicit trusted path for creating a new group chat (import, bookmark, branch).
 *
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {string} groupId
 * @param {string} chatId
 * @param {object[]} chatData
 * @param {boolean} [force]
 */
export async function createNewGroupChat(directories, handle, groupId, chatId, chatData, force = false) {
    const resolved = resolveGroupRefFromRequest(directories, { group_id: groupId }, {
        allowNewChat: true,
        newChatId: chatId,
    });
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    const snapshot = legacyChatArrayToSnapshot(chatData);
    await getChatStore().createChat(ref, snapshot.header, {
        force,
        initialMessages: snapshot.messages,
    });
    return resolved.chatId;
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function getGroupChat(directories, handle, body) {
    const resolved = resolveGroupRefFromRequest(directories, body);
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    return loadGroupChatLegacyResponse(ref, getChatStore);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function getGroupChatInfo(directories, handle, body) {
    const resolved = resolveGroupRefFromRequest(directories, body);
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    return getChatStore().getChatInfo(ref);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function deleteGroupChat(directories, handle, body) {
    const resolved = resolveGroupRefFromRequest(directories, body);
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    await getChatStore().deleteChat(ref);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function saveGroupChat(directories, handle, body) {
    const resolved = resolveGroupRefFromRequest(directories, body);
    const ref = createGroupChatRef(handle, resolved.groupId, resolved.chatId);
    const snapshot = legacyChatArrayToSnapshot(body.chat);
    await getChatStore().saveSnapshot(ref, snapshot, { force: body.force, createIfMissing: true });
}

/**
 * @param {string} handle
 * @param {string} avatarUrl
 * @param {boolean} [withMetadata]
 */
export async function listCharacterChats(handle, avatarUrl, withMetadata = false) {
    const scopeRef = createChatScopeRef(handle, 'character', characterScopeIdFromAvatarUrl(avatarUrl));
    return collectAllChatPages(cursor =>
        getChatStore().listChats(scopeRef, { withMetadata, cursor, limit: 200 }),
    );
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {object} body
 */
export async function searchChats(directories, handle, body) {
    const { query, avatar_url, group_id } = body;
    const isEmptyQuery = !String(query ?? '').trim().length;
    const scope = group_id ? 'group' : 'character';
    const scopeId = group_id ? String(group_id) : characterScopeIdFromAvatarUrl(avatar_url);
    const scopeRef = createChatScopeRef(handle, scope, scopeId);
    const groupChatIds = scope === 'group'
        ? getGroupChatIdsFromMetadata(directories, scopeId)
        : null;

    const pages = await collectAllChatPages(cursor => {
        if (scope === 'group') {
            return getChatStore().searchChats(scopeRef, {
                query: isEmptyQuery ? '' : query,
                cursor,
                limit: 200,
                chatIds: groupChatIds,
            });
        }
        if (isEmptyQuery) {
            return getChatStore().listChats(scopeRef, { cursor, limit: 200 });
        }
        return getChatStore().searchChats(scopeRef, { query, cursor, limit: 200 });
    });

    return pages.map(chatInfo => ({
        file_name: chatInfo.file_id,
        file_size: chatInfo.file_size,
        message_count: chatInfo.chat_items,
        last_mes: chatInfo.last_mes,
        preview_message: getPreviewMessage(chatInfo.mes),
    }));
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} handle
 * @param {{ withMetadata?: boolean, max?: number, pinned?: object[] }} [options]
 */
export async function listRecentChats(directories, handle, options = {}) {
    const store = getChatStore();
    const withMetadata = !!options.withMetadata;
    /** @type {Array<object & { mtime: number, pngFile?: string, groupId?: string }>} */
    const allItems = [];

    const pngDirents = await fs.promises.readdir(directories.characters, { withFileTypes: true });
    for (const dirent of pngDirents) {
        if (!dirent.isFile() || path.extname(dirent.name) !== '.png') {
            continue;
        }
        const scopeId = characterScopeIdFromAvatarUrl(dirent.name);
        const scopeRef = createChatScopeRef(handle, 'character', scopeId);
        const pages = await collectAllChatPages(cursor =>
            store.listChats(scopeRef, { withMetadata, cursor, limit: 200 }),
        );
        for (const item of pages) {
            allItems.push({
                ...item,
                avatar: dirent.name,
                mtime: normalizeRecentTimestamp(item.last_mes),
            });
        }
    }

    const groupDirents = await fs.promises.readdir(directories.groups, { withFileTypes: true });
    for (const dirent of groupDirents) {
        if (!dirent.isFile() || path.extname(dirent.name) !== '.json') {
            continue;
        }
        try {
            const groupPath = path.join(directories.groups, dirent.name);
            const groupData = JSON.parse(await fs.promises.readFile(groupPath, 'utf8'));
            if (!groupData?.id) {
                continue;
            }
            const scopeRef = createChatScopeRef(handle, 'group', String(groupData.id));
            const chatIds = getGroupChatIdsFromMetadata(directories, String(groupData.id));
            const pages = await collectAllChatPages(cursor =>
                store.searchChats(scopeRef, { query: '', chatIds, withMetadata, cursor, limit: 200 }),
            );
            for (const item of pages) {
                allItems.push({
                    ...item,
                    group: groupData.id,
                    mtime: normalizeRecentTimestamp(item.last_mes),
                });
            }
        } catch {
            continue;
        }
    }

    // Preserve legacy root-level chats (data/<handle>/chats/*.jsonl) for JSONL compatibility.
    const rootDirents = await fs.promises.readdir(directories.chats, { withFileTypes: true });
    for (const dirent of rootDirents) {
        if (!dirent.isFile() || path.extname(dirent.name) !== '.jsonl') {
            continue;
        }
        const filePath = path.join(directories.chats, dirent.name);
        try {
            const info = await getLegacyChatInfo(filePath, {}, withMetadata);
            if (!info?.file_name) {
                continue;
            }
            allItems.push({
                ...info,
                mtime: normalizeRecentTimestamp(info.last_mes),
            });
        } catch (error) {
            if (error instanceof ChatNotFoundError) {
                continue;
            }
            throw error;
        }
    }

    const pinnedChats = Array.isArray(options.pinned) ? options.pinned : [];
    const max = Number(options.max ?? Number.MAX_SAFE_INTEGER) + pinnedChats.length;
    const isPinned = (entry) => pinnedChats.some(p =>
        p.file_name === entry.file_name &&
        (p.avatar === entry.avatar || p.group === entry.group),
    );

    return allItems
        .sort((a, b) => {
            const isAPinned = isPinned(a);
            const isBPinned = isPinned(b);
            if (isAPinned && !isBPinned) return -1;
            if (!isAPinned && isBPinned) return 1;
            return b.mtime - a.mtime;
        })
        .slice(0, max)
        .filter(item => item.file_name);
}

export { parseAndValidateJsonlSnapshot };
