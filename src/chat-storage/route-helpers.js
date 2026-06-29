import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { isPathUnderParent } from '../util.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from './chat-storage-errors.js';
import { characterScopeIdFromAvatarUrl } from './chat-store.js';

/**
 * @typedef {object} CollectPagesOptions
 * @property {number} [maxPages]
 * @property {number} [maxItems]
 */

/**
 * @typedef {object} ResolveGroupRefOptions
 * @property {boolean} [allowNewChat]
 * @property {string} [newChatId]
 */

/**
 * @typedef {object} ParsedJsonlSnapshot
 * @property {object} header
 * @property {object[]} messages
 */

/**
 * Map storage-layer errors to HTTP status codes for standard/group chat routes.
 *
 * @param {unknown} error
 * @returns {number}
 */
export function mapChatRouteStatus(error) {
    if (error instanceof ChatValidationError) return 400;
    if (error instanceof ChatNotFoundError) return 404;
    if (error instanceof ChatAlreadyExistsError) return 409;
    if (error instanceof ChatConflictError) return 409;
    if (error instanceof ChatDuplicateRequestError) return 409;
    if (error instanceof ChatStorageUnavailableError) return 503;
    return 500;
}

/**
 * Collect all chat pages through a single compatibility path.
 *
 * @template T
 * @param {(cursor?: string) => Promise<import('./chat-store.js').ChatPage | T[]>} fetchPage
 * @param {CollectPagesOptions} [options]
 * @returns {Promise<T[]>}
 */
export async function collectAllChatPages(fetchPage, options = {}) {
    const maxPages = options.maxPages ?? 100;
    const maxItems = options.maxItems ?? 10000;
    /** @type {T[]} */
    const allItems = [];
    const seen = new Set();
    let cursor = undefined;

    for (let page = 0; page < maxPages; page++) {
        const result = await fetchPage(cursor);
        const items = Array.isArray(result) ? result : result?.items;
        if (!Array.isArray(items)) {
            throw new ChatValidationError('Invalid chat page shape: items must be an array');
        }
        allItems.push(...items);
        if (allItems.length > maxItems) {
            throw new ChatValidationError('Chat page item safety limit exceeded');
        }
        if (Array.isArray(result)) {
            return allItems;
        }
        const nextCursor = result?.nextCursor ?? null;
        if (nextCursor === null) {
            return allItems;
        }
        if (typeof nextCursor !== 'string' || !nextCursor.length) {
            throw new ChatValidationError('Invalid chat page shape: nextCursor must be a string or null');
        }
        if (seen.has(nextCursor)) {
            throw new ChatValidationError('Detected repeated chat pagination cursor');
        }
        seen.add(nextCursor);
        cursor = nextCursor;
    }

    throw new ChatValidationError('Chat page safety limit exceeded');
}

/**
 * Normalize a legacy filename-based chat id for rename and route compatibility.
 *
 * @param {string} fileName
 * @returns {string}
 */
export function normalizeLegacyChatIdFromFilename(fileName) {
    const raw = String(fileName ?? '').trim();
    if (!raw) {
        throw new ChatValidationError('Invalid chat file name');
    }

    const withoutExt = raw.toLowerCase().endsWith('.jsonl') ? raw.slice(0, -'.jsonl'.length) : raw;
    const trimmedBase = withoutExt.trim();
    if (!trimmedBase) {
        throw new ChatValidationError('Invalid chat file name');
    }

    const sanitized = sanitize(`${trimmedBase}.jsonl`);
    const chatId = path.parse(sanitized).name;
    if (!chatId || chatId === '.jsonl' || chatId === '.' || chatId === '..') {
        throw new ChatValidationError('Invalid chat file name');
    }
    return chatId;
}

/**
 * @param {string} groupId
 * @returns {string}
 */
export function validateGroupId(groupId) {
    const normalizedGroupId = String(groupId ?? '').trim();
    if (!normalizedGroupId || normalizedGroupId === 'undefined') {
        throw new ChatValidationError('group_id is required');
    }
    if (normalizedGroupId.includes('\0')) {
        throw new ChatValidationError('Invalid group_id');
    }
    if (normalizedGroupId.includes('/') || normalizedGroupId.includes('\\')) {
        throw new ChatValidationError('Invalid group_id');
    }
    if (normalizedGroupId === '.' || normalizedGroupId === '..') {
        throw new ChatValidationError('Invalid group_id');
    }
    return normalizedGroupId;
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} groupId
 * @returns {string}
 */
export function resolveGroupMetadataPath(directories, groupId) {
    const normalizedGroupId = validateGroupId(groupId);
    const groupPath = path.resolve(directories.groups, `${normalizedGroupId}.json`);
    if (!isPathUnderParent(directories.groups, groupPath)) {
        throw new ChatValidationError('Invalid group_id');
    }
    return groupPath;
}

/**
 * @param {object} header
 * @returns {boolean}
 */
function hasLegacyJsonlHeaderFields(header) {
    return header.chat_metadata !== undefined
        || header.user_name !== undefined
        || header.name !== undefined;
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} groupFileName
 * @returns {object}
 */
function parseGroupMetadataFile(directories, groupFileName) {
    const normalizedGroupId = path.basename(groupFileName, '.json');
    const groupPath = path.resolve(directories.groups, groupFileName);
    if (!isPathUnderParent(directories.groups, groupPath)) {
        throw new ChatValidationError('Group metadata is invalid');
    }

    let raw;
    try {
        raw = fs.readFileSync(groupPath, 'utf8');
    } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'ENOENT') {
            throw new ChatValidationError('Group metadata is invalid');
        }
        if (code === 'EACCES' || code === 'EPERM') {
            throw new ChatStorageUnavailableError('Cannot read group metadata');
        }
        throw new ChatStorageUnavailableError('Cannot read group metadata');
    }

    let group;
    try {
        group = JSON.parse(raw);
    } catch {
        throw new ChatValidationError('Group metadata is invalid');
    }

    if (!group || typeof group !== 'object' || Array.isArray(group)) {
        throw new ChatValidationError('Group metadata is invalid');
    }
    if (String(group.id ?? '') !== normalizedGroupId) {
        throw new ChatValidationError('Group metadata id does not match group_id');
    }
    return group;
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} groupId
 * @returns {object}
 */
export function loadGroupMetadata(directories, groupId) {
    const normalizedGroupId = validateGroupId(groupId);
    const groupPath = resolveGroupMetadataPath(directories, normalizedGroupId);
    if (!fs.existsSync(groupPath)) {
        throw new ChatValidationError('Group not found');
    }
    return parseGroupMetadataFile(directories, `${normalizedGroupId}.json`);
}

/**
 * @param {object} group
 * @param {string} chatId
 * @returns {boolean}
 */
function groupContainsChat(group, chatId) {
    const chats = Array.isArray(group.chats) ? group.chats.map(String) : [];
    return String(group.chat_id ?? '') === chatId || chats.includes(chatId);
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} chatId
 * @returns {string[]}
 */
export function findGroupsForChatId(directories, chatId) {
    if (!fs.existsSync(directories.groups)) {
        return [];
    }

    let entries;
    try {
        entries = fs.readdirSync(directories.groups, { withFileTypes: true })
            .filter(entry => entry.isFile() && path.extname(entry.name) === '.json');
    } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code === 'EACCES' || code === 'EPERM') {
            throw new ChatStorageUnavailableError('Cannot read group metadata');
        }
        throw new ChatStorageUnavailableError('Cannot read group metadata');
    }

    const owners = [];
    for (const groupFile of entries) {
        const group = parseGroupMetadataFile(directories, groupFile.name);
        if (groupContainsChat(group, chatId)) {
            owners.push(String(group.id));
        }
    }
    return owners;
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} chatId
 * @param {string} expectedGroupId
 */
export function assertChatIdNotOwnedByOtherGroup(directories, chatId, expectedGroupId) {
    const owners = findGroupsForChatId(directories, chatId);
    const conflicting = owners.filter(ownerId => ownerId !== expectedGroupId);
    if (conflicting.length > 0) {
        throw new ChatValidationError('Chat id is already owned by another group');
    }
}

/**
 * Resolve group scope and chat ids from legacy request fields.
 *
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {{ group_id?: string, id?: string, chatId?: string }} payload
 * @param {ResolveGroupRefOptions} [options]
 * @returns {{ groupId: string, chatId: string }}
 */
export function resolveGroupRefFromRequest(directories, payload, options = {}) {
    const chatId = String(options.newChatId ?? payload.chatId ?? payload.id ?? '').trim();
    if (!chatId) {
        throw new ChatValidationError('Group chat id is required');
    }

    const rawGroupId = payload.group_id;
    const hasExplicitGroupId = rawGroupId !== undefined && rawGroupId !== null && String(rawGroupId).trim() !== '';

    if (options.allowNewChat) {
        if (!hasExplicitGroupId) {
            throw new ChatValidationError('group_id is required for new group chats');
        }
        const groupId = validateGroupId(rawGroupId);
        loadGroupMetadata(directories, groupId);
        assertChatIdNotOwnedByOtherGroup(directories, chatId, groupId);
        return { groupId, chatId };
    }

    const owners = findGroupsForChatId(directories, chatId);
    if (owners.length > 1) {
        throw new ChatValidationError('Group chat id is ambiguous; provide group_id');
    }

    if (hasExplicitGroupId) {
        const groupId = validateGroupId(rawGroupId);
        const group = loadGroupMetadata(directories, groupId);
        if (owners.length === 1 && owners[0] !== groupId) {
            throw new ChatValidationError('Chat does not belong to the specified group');
        }
        if (owners.length === 0 || !groupContainsChat(group, chatId)) {
            throw new ChatValidationError('Chat does not belong to the specified group');
        }
        return { groupId, chatId };
    }

    if (owners.length === 1) {
        return { groupId: owners[0], chatId };
    }
    throw new ChatValidationError('Group chat id has no owning group; provide group_id');
}

/**
 * @param {string} jsonlData
 * @returns {ParsedJsonlSnapshot}
 */
function parseJsonlLines(jsonlData) {
    const lines = String(jsonlData).split(/\r?\n/).filter(line => line.trim().length > 0);
    if (lines.length === 0) {
        throw new ChatValidationError('Import file is empty');
    }

    /** @type {object[]} */
    const parsed = [];
    for (const line of lines) {
        let value;
        try {
            value = JSON.parse(line);
        } catch {
            throw new ChatValidationError('Import contains malformed JSON');
        }
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new ChatValidationError('Import contains invalid JSONL records');
        }
        parsed.push(value);
    }

    return { header: parsed[0], messages: parsed.slice(1) };
}

/**
 * @param {string} jsonlData
 * @returns {ParsedJsonlSnapshot}
 */
export function parseAndValidateJsonlSnapshot(jsonlData) {
    const { header, messages } = parseJsonlLines(jsonlData);
    const chatMetadata = header.chat_metadata;
    if (chatMetadata === undefined) {
        throw new ChatValidationError('Import header is missing chat_metadata');
    }
    if (chatMetadata === null || typeof chatMetadata !== 'object' || Array.isArray(chatMetadata)) {
        throw new ChatValidationError('Import header has invalid chat_metadata');
    }

    return { header, messages };
}

/**
 * Legacy-compatible JSONL import parsing for uploaded files.
 *
 * @param {string} jsonlData
 * @returns {ParsedJsonlSnapshot}
 */
export function parseImportedJsonlSnapshot(jsonlData) {
    const { header, messages } = parseJsonlLines(jsonlData);
    if (!hasLegacyJsonlHeaderFields(header)) {
        throw new ChatValidationError('Import header is missing recognized fields');
    }

    const normalizedHeader = { ...header };
    if (normalizedHeader.chat_metadata === undefined) {
        normalizedHeader.chat_metadata = {};
    } else if (normalizedHeader.chat_metadata === null
        || typeof normalizedHeader.chat_metadata !== 'object'
        || Array.isArray(normalizedHeader.chat_metadata)) {
        throw new ChatValidationError('Import header has invalid chat_metadata');
    }

    return {
        header: normalizedHeader,
        messages,
    };
}

/**
 * Parse uploaded JSONL with optional Chub flattening fallback.
 *
 * @param {string} jsonlData
 * @param {(lines: string[]) => string} flattenFn
 * @returns {ParsedJsonlSnapshot}
 */
export function resolveImportedJsonlSnapshot(jsonlData, flattenFn) {
    const originalSnapshot = parseImportedJsonlSnapshot(jsonlData);
    try {
        const lines = String(jsonlData).split('\n');
        const flattened = flattenFn(lines);
        try {
            return parseImportedJsonlSnapshot(flattened);
        } catch {
            console.warn('Optional Chub chat flatten produced invalid output; using original import');
            return originalSnapshot;
        }
    } catch {
        console.warn('Optional Chub chat flatten failed; using original import');
        return originalSnapshot;
    }
}

/**
 * @param {string} data
 * @returns {object}
 */
export function parseImportJson(data) {
    try {
        const value = JSON.parse(data);
        if (value === null || typeof value !== 'object') {
            throw new ChatValidationError('Import contains unsupported JSON format');
        }
        return value;
    } catch (error) {
        if (error instanceof ChatValidationError) {
            throw error;
        }
        throw new ChatValidationError('Import contains malformed JSON');
    }
}

/**
 * @param {string} filePath
 * @returns {Promise<void>}
 */
export async function safeRemoveUpload(filePath) {
    if (!filePath) {
        return;
    }
    try {
        await fs.promises.unlink(filePath);
    } catch (error) {
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (code !== 'ENOENT') {
            console.warn(code ? `Failed to remove temporary chat upload (${code})` : 'Failed to remove temporary chat upload');
        }
    }
}

/**
 * @param {import('../users.js').UserDirectoryList} directories
 * @param {string} groupId
 * @returns {string[]}
 */
export function getGroupChatIdsFromMetadata(directories, groupId) {
    const group = loadGroupMetadata(directories, groupId);
    /** @type {string[]} */
    const chatIds = [];
    const seen = new Set();
    const addId = (value) => {
        const id = String(value ?? '').trim();
        if (!id || seen.has(id)) {
            return;
        }
        seen.add(id);
        chatIds.push(id);
    };
    addId(group.chat_id);
    if (Array.isArray(group.chats)) {
        for (const chat of group.chats) {
            addId(chat);
        }
    }
    return chatIds;
}

export { characterScopeIdFromAvatarUrl };
