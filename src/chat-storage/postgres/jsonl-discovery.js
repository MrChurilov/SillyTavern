import fs from 'node:fs';
import path from 'node:path';

import { tryParse } from '../../util.js';

/**
 * @typedef {'character' | 'group'} ImportScope
 */

/**
 * @typedef {object} DiscoveredChatFile
 * @property {string} handle
 * @property {ImportScope} scope
 * @property {string} scopeId
 * @property {string} externalChatId
 * @property {string} absolutePath
 * @property {string} relativePath Path relative to data root.
 * @property {boolean} unresolvedGroup Whether group scope_id could not be resolved.
 * @property {string[]} [ambiguousGroupIds] Candidate group ids when ambiguous.
 */

/**
 * @param {string} dataRoot
 * @param {string} handle
 * @returns {string}
 */
function userRoot(dataRoot, handle) {
    return path.join(dataRoot, handle);
}

/**
 * @param {string} dataRoot
 * @param {string} absolutePath
 * @returns {string}
 */
export function toDataRootRelativePath(dataRoot, absolutePath) {
    const relative = path.relative(dataRoot, absolutePath);
    return relative.split(path.sep).join('/');
}

/**
 * @param {string} groupsDir
 * @returns {Map<string, string[]>}
 */
export function buildGroupChatIndex(groupsDir) {
    /** @type {Map<string, string[]>} */
    const index = new Map();

    if (!fs.existsSync(groupsDir)) {
        return index;
    }

    const groupFiles = fs.readdirSync(groupsDir).filter(name => name.endsWith('.json'));

    for (const fileName of groupFiles) {
        const filePath = path.join(groupsDir, fileName);
        let groupData;
        try {
            groupData = tryParse(fs.readFileSync(filePath, 'utf8'));
        } catch {
            continue;
        }

        if (!groupData || typeof groupData !== 'object' || !groupData.id) {
            continue;
        }

        const groupId = String(groupData.id);
        /** @type {Set<string>} */
        const chatIds = new Set();

        if (groupData.chat_id) {
            chatIds.add(String(groupData.chat_id));
        }

        if (Array.isArray(groupData.chats)) {
            for (const chatId of groupData.chats) {
                if (chatId) {
                    chatIds.add(String(chatId));
                }
            }
        }

        for (const chatId of chatIds) {
            const existing = index.get(chatId) ?? [];
            if (!existing.includes(groupId)) {
                existing.push(groupId);
            }
            index.set(chatId, existing);
        }
    }

    return index;
}

/**
 * @param {string} dataRoot
 * @param {string} handle
 * @returns {DiscoveredChatFile[]}
 */
export function discoverCharacterChats(dataRoot, handle) {
    const chatsDir = path.join(userRoot(dataRoot, handle), 'chats');
    /** @type {DiscoveredChatFile[]} */
    const discovered = [];

    if (!fs.existsSync(chatsDir)) {
        return discovered;
    }

    const characterDirs = fs.readdirSync(chatsDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory());

    for (const characterDir of characterDirs) {
        const characterPath = path.join(chatsDir, characterDir.name);
        const chatFiles = fs.readdirSync(characterPath, { withFileTypes: true })
            .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'));

        for (const chatFile of chatFiles) {
            const absolutePath = path.join(characterPath, chatFile.name);
            const externalChatId = path.basename(chatFile.name, '.jsonl');
            discovered.push({
                handle,
                scope: 'character',
                scopeId: characterDir.name,
                externalChatId,
                absolutePath,
                relativePath: toDataRootRelativePath(dataRoot, absolutePath),
                unresolvedGroup: false,
            });
        }
    }

    return discovered;
}

/**
 * @param {string} dataRoot
 * @param {string} handle
 * @param {Map<string, string[]>} [groupIndex]
 * @returns {DiscoveredChatFile[]}
 */
export function discoverGroupChats(dataRoot, handle, groupIndex) {
    const groupChatsDir = path.join(userRoot(dataRoot, handle), 'group chats');
    const groupsDir = path.join(userRoot(dataRoot, handle), 'groups');
    const index = groupIndex ?? buildGroupChatIndex(groupsDir);

    /** @type {DiscoveredChatFile[]} */
    const discovered = [];

    if (!fs.existsSync(groupChatsDir)) {
        return discovered;
    }

    const chatFiles = fs.readdirSync(groupChatsDir, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'));

    for (const chatFile of chatFiles) {
        const absolutePath = path.join(groupChatsDir, chatFile.name);
        const externalChatId = path.basename(chatFile.name, '.jsonl');
        const candidates = index.get(externalChatId) ?? [];

        let scopeId = '';
        let unresolvedGroup = false;
        /** @type {string[] | undefined} */
        let ambiguousGroupIds;

        if (candidates.length === 1) {
            scopeId = candidates[0];
        } else if (candidates.length === 0) {
            unresolvedGroup = true;
        } else {
            unresolvedGroup = true;
            ambiguousGroupIds = [...candidates];
        }

        discovered.push({
            handle,
            scope: 'group',
            scopeId,
            externalChatId,
            absolutePath,
            relativePath: toDataRootRelativePath(dataRoot, absolutePath),
            unresolvedGroup,
            ambiguousGroupIds,
        });
    }

    return discovered;
}

/**
 * @param {string} dataRoot
 * @param {string[]} handles
 * @returns {DiscoveredChatFile[]}
 */
export function discoverAllChats(dataRoot, handles) {
    /** @type {DiscoveredChatFile[]} */
    const all = [];

    for (const handle of handles) {
        all.push(...discoverCharacterChats(dataRoot, handle));
        const groupIndex = buildGroupChatIndex(path.join(userRoot(dataRoot, handle), 'groups'));
        all.push(...discoverGroupChats(dataRoot, handle, groupIndex));
    }

    return all;
}

/**
 * @param {string} dataRoot
 * @returns {string[]}
 */
export function listUserHandles(dataRoot) {
    if (!fs.existsSync(dataRoot)) {
        return [];
    }

    return fs.readdirSync(dataRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name)
        .filter(name => !name.startsWith('_'));
}
