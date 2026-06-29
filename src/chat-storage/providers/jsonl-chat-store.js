import fs from 'node:fs';
import path from 'node:path';

import sanitize from 'sanitize-filename';

import { isPathUnderParent } from '../../util.js';
import { ChatStore } from '../chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatNotFoundError,
    ChatStorageError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../chat-storage-errors.js';
import { runFs, runFsSync } from './jsonl-fs-errors.js';
import {
    getChatInfo,
    IntegrityMismatchError,
    legacyArrayToParts,
    partsToLegacyArray,
    readChatJsonl,
    readChatJsonlHeader,
    trySaveChat,
} from './jsonl-persistence.js';

/**
 * @param {string} handle
 * @param {((handle: string) => import('../../users.js').UserDirectoryList) | null} override
 * @returns {Promise<import('../../users.js').UserDirectoryList>}
 */
async function resolveUserDirectories(handle, override) {
    if (override) {
        return override(handle);
    }
    const { getUserDirectories } = await import('../../users.js');
    return getUserDirectories(handle);
}

/**
 * Filesystem JSONL chat storage provider.
 *
 * `appendMessages` performs read-modify-write over the entire `.jsonl` file.
 * This preserves legacy behavior but is not optimized for append-heavy workloads
 * and is not safe for horizontal scaling across multiple Node processes.
 */
export class JsonlChatStore extends ChatStore {
    /**
     * @param {object} [options]
     * @param {(handle: string) => import('../../users.js').UserDirectoryList} [options.getDirectories]
     */
    constructor({ getDirectories = null } = {}) {
        super();
        /** @type {(handle: string) => import('../../users.js').UserDirectoryList | null} */
        this.#getDirectoriesOverride = getDirectories;
    }

    /** @type {((handle: string) => import('../../users.js').UserDirectoryList) | null} */
    #getDirectoriesOverride;

    get name() {
        return 'jsonl';
    }

    /** @returns {import('../chat-store.js').ChatStoreCapabilities} */
    get capabilities() {
        return {
            snapshotWrites: true,
            messageAppend: true,
            transactions: false,
            pagination: false,
            search: true,
            idempotency: false,
            optimisticConcurrency: false,
        };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {object} [header]
     * @param {import('../chat-store.js').ChatWriteOptions} [options]
     */
    async createChat(ref, header = {}, options = {}) {
        this.#assertIdempotencyUnsupported(options);
        const { filePath, backupName } = await this.#resolvePaths(ref);

        try {
            await runFs(
                () => fs.promises.access(filePath),
                `Cannot access chat file "${filePath}"`,
            );
            throw new ChatAlreadyExistsError(`Chat already exists: ${ref.chatId}`);
        } catch (error) {
            if (error instanceof ChatAlreadyExistsError) {
                throw error;
            }
            if (!(error instanceof ChatNotFoundError)) {
                throw error;
            }
        }

        const initialMessages = options.initialMessages ?? [];
        if (!Array.isArray(initialMessages)) {
            throw new ChatValidationError('initialMessages must be an array');
        }

        const chatHeader = {
            chat_metadata: header.chat_metadata ?? {},
            user_name: header.user_name ?? 'unused',
            character_name: header.character_name ?? 'unused',
        };

        const directories = await resolveUserDirectories(ref.handle, this.#getDirectoriesOverride);
        runFsSync(
            () => fs.mkdirSync(path.dirname(filePath), { recursive: true }),
            `Cannot create chat directory for "${ref.chatId}"`,
        );
        await this.#saveLegacyArray(
            ref,
            [chatHeader, ...initialMessages],
            backupName,
            directories,
            options,
        );
        return this.#snapshotFromParts(chatHeader, initialMessages);
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     */
    async getChatHeader(ref) {
        const { filePath } = await this.#resolvePaths(ref);
        return readChatJsonlHeader(filePath);
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatReadOptions} [_options]
     */
    async getChat(ref, _options = {}) {
        const { filePath } = await this.#resolvePaths(ref);
        const legacy = await readChatJsonl(filePath);
        const { header, messages, integrityToken } = legacyArrayToParts(legacy);
        return { header, messages, integrityToken, version: null };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatSnapshot} snapshot
     * @param {import('../chat-store.js').ChatWriteOptions} [options]
     */
    async saveSnapshot(ref, snapshot, options = {}) {
        this.#assertIdempotencyUnsupported(options);

        const { filePath, backupName } = await this.#resolvePaths(ref);
        const directories = await resolveUserDirectories(ref.handle, this.#getDirectoriesOverride);

        runFsSync(
            () => fs.mkdirSync(path.dirname(filePath), { recursive: true }),
            `Cannot create chat directory for "${ref.chatId}"`,
        );

        const legacy = partsToLegacyArray({
            header: snapshot.header,
            messages: snapshot.messages,
        });

        try {
            await runFs(
                () => fs.promises.access(filePath),
                `Cannot access chat file "${filePath}"`,
            );
        } catch (error) {
            if (error instanceof ChatNotFoundError) {
                if (options.createIfMissing === true) {
                    return this.createChat(ref, snapshot.header, { ...options, initialMessages: snapshot.messages });
                }
                throw error;
            }
            throw error;
        }

        await this.#saveLegacyArray(ref, legacy, backupName, directories, options);
        return this.#snapshotFromParts(snapshot.header, snapshot.messages);
    }

    /**
     * Read-modify-write append. Performs exactly one full read and one full write.
     *
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {object[]} messages
     * @param {import('../chat-store.js').ChatWriteOptions} [options]
     */
    async appendMessages(ref, messages, options = {}) {
        this.#assertIdempotencyUnsupported(options);
        this.#assertChatRef(ref);

        if (!Array.isArray(messages) || messages.length === 0) {
            throw new ChatValidationError('appendMessages requires a non-empty messages array');
        }

        const current = await this.getChat(ref);
        const nextHeader = current.header;
        const nextMessages = [...current.messages, ...messages];

        const { backupName } = await this.#resolvePaths(ref);
        const directories = await resolveUserDirectories(ref.handle, this.#getDirectoriesOverride);
        const legacy = partsToLegacyArray({ header: nextHeader, messages: nextMessages });

        await this.#saveLegacyArray(ref, legacy, backupName, directories, options);
        const snapshot = this.#snapshotFromParts(nextHeader, nextMessages);
        if (options.returnSnapshot) {
            return { snapshot, duplicate: false };
        }
        return {
            version: null,
            messageCount: nextMessages.length,
            nextSequence: nextMessages.length,
            appendedMessages: messages.map(message => structuredClone(message)),
            duplicate: false,
        };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatListOptions & { matcher?: import('./jsonl-persistence.js').ChatMatchFunction }} [options]
     */
    async getChatInfo(ref, options = {}) {
        this.#assertChatRef(ref);
        const { filePath } = await this.#resolvePaths(ref);
        return getChatInfo(filePath, {}, !!options.withMetadata, options.matcher ?? null);
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatListOptions} [options]
     */
    async listChats(ref, options = {}) {
        this.#assertScopeRef(ref);
        if (ref.scope !== 'character') {
            throw new ChatValidationError('JSONL listChats is only supported for character scope');
        }

        const directories = await resolveUserDirectories(ref.handle, this.#getDirectoriesOverride);
        const chatFolder = path.join(directories.chats, ref.scopeId);
        if (!isPathUnderParent(directories.chats, chatFolder)) {
            throw new ChatValidationError('Invalid character chat folder');
        }

        if (!fs.existsSync(chatFolder)) {
            return { items: [], nextCursor: null };
        }

        const entries = await runFs(
            () => fs.promises.readdir(chatFolder, { withFileTypes: true }),
            `Cannot list chats for "${ref.scopeId}"`,
        );

        const jsonlFiles = entries
            .filter(entry => entry.isFile() && path.extname(entry.name) === '.jsonl')
            .map(entry => entry.name);

        const results = await Promise.all(jsonlFiles.map(async (fileName) => {
            const filePath = path.join(chatFolder, fileName);
            const info = await getChatInfo(filePath, {}, !!options.withMetadata);
            return info.file_name ? info : null;
        }));

        return { items: results.filter(Boolean), nextCursor: null };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatSearchOptions} [options]
     */
    async searchChats(ref, options = {}) {
        this.#assertScopeRef(ref);
        const query = options.query?.trim() ?? '';
        if (!query && ref.scope !== 'group') {
            return this.listChats(ref, options);
        }
        const fragments = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];

        /** @type {import('./jsonl-persistence.js').ChatMatchFunction | null} */
        const matcher = fragments.length === 0
            ? null
            : (textArray) => fragments.every(fragment =>
                textArray.some(text => String(text ?? '').toLowerCase().includes(fragment)),
            );

        if (ref.scope === 'group') {
            const chatIds = Array.isArray(options.chatIds) ? options.chatIds.map(String) : [];
            if (chatIds.length === 0) {
                return { items: [], nextCursor: null };
            }
            const items = [];
            for (const chatId of chatIds) {
                const groupRef = { ...ref, chatId: String(chatId) };
                try {
                    const info = await this.getChatInfo(groupRef, { matcher });
                    const hasMatch = info.match || matcher?.([chatId]) || !query;
                    if (info.file_name && hasMatch) {
                        items.push(info);
                    }
                } catch (error) {
                    if (!(error instanceof ChatNotFoundError)) {
                        throw error;
                    }
                }
            }
            return { items, nextCursor: null };
        }

        const listed = await this.listChats(ref, {});
        const listedItems = Array.isArray(listed) ? listed : listed.items;
        const results = [];

        for (const entry of listedItems) {
            const chatRef = { ...ref, chatId: entry.file_id };
            const info = await this.getChatInfo(chatRef, { matcher });
            const hasMatch = info.match || matcher?.([entry.file_id ?? '']);
            if (!query || hasMatch) {
                results.push(info);
            }
        }

        return { items: results, nextCursor: null };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {import('../chat-store.js').ChatRenameOptions} options
     */
    async renameChat(ref, options) {
        this.#assertChatRef(ref);
        const { filePath } = await this.#resolvePaths(ref);
        const { filePath: newFilePath } = await this.#resolvePaths(ref, options.newChatId);

        await runFs(
            () => fs.promises.access(filePath),
            `Cannot access chat file "${filePath}"`,
            { notFoundMessage: `Chat not found: ${ref.chatId}` },
        );

        try {
            await runFs(
                () => fs.promises.access(newFilePath),
                `Cannot access target chat file "${newFilePath}"`,
            );
            throw new ChatAlreadyExistsError(`Target chat already exists: ${options.newChatId}`);
        } catch (error) {
            if (error instanceof ChatAlreadyExistsError) {
                throw error;
            }
            if (!(error instanceof ChatNotFoundError)) {
                throw error;
            }
        }

        runFsSync(
            () => {
                fs.copyFileSync(filePath, newFilePath);
                fs.unlinkSync(filePath);
            },
            `Cannot rename chat "${ref.chatId}"`,
        );

        return { chatId: options.newChatId };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     */
    async deleteChat(ref) {
        this.#assertChatRef(ref);
        const { filePath } = await this.#resolvePaths(ref);
        await runFs(
            () => fs.promises.unlink(filePath),
            `Cannot delete chat "${ref.chatId}"`,
            { notFoundMessage: `Chat not found: ${ref.chatId}` },
        );
    }

    /**
     * @param {object} header
     * @param {object[]} messages
     * @returns {import('../chat-store.js').ChatSnapshot}
     */
    #snapshotFromParts(header, messages) {
        return {
            header,
            messages,
            integrityToken: header?.chat_metadata?.integrity,
            version: null,
        };
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {string} [chatIdOverride]
     * @returns {Promise<{ filePath: string, backupName: string }>}
     */
    async #resolvePaths(ref, chatIdOverride) {
        const chatId = chatIdOverride ?? ref.chatId;
        this.#assertSafePathSegment(chatId, 'chatId');
        this.#assertSafePathSegment(ref.scopeId, 'scopeId');

        const directories = await resolveUserDirectories(ref.handle, this.#getDirectoriesOverride);

        if (ref.scope === 'group') {
            const filePath = path.join(directories.groupChats, sanitize(`${chatId}.jsonl`));
            if (!isPathUnderParent(directories.groupChats, filePath)) {
                throw new ChatValidationError('Invalid group chat path');
            }
            return { filePath, backupName: String(chatId) };
        }

        if (ref.scope === 'character') {
            const folderPath = path.join(directories.chats, ref.scopeId);
            const filePath = path.join(folderPath, sanitize(`${chatId}.jsonl`));
            if (!isPathUnderParent(directories.chats, folderPath) || !isPathUnderParent(directories.chats, filePath)) {
                throw new ChatValidationError('Invalid character chat path');
            }
            return { filePath, backupName: ref.scopeId };
        }

        throw new ChatValidationError(`Unsupported chat scope: ${ref.scope}`);
    }

    /**
     * @param {string} value
     * @param {'chatId' | 'scopeId'} label
     */
    #assertSafePathSegment(value, label) {
        if (typeof value !== 'string' || value.length === 0) {
            throw new ChatValidationError(`${label} is required`);
        }
        if (value.includes('\0') || value.includes('/') || value.includes('\\')) {
            throw new ChatValidationError(`${label} contains invalid path characters`);
        }
        for (const segment of value.split(/[/\\]/)) {
            if (segment === '.' || segment === '..') {
                throw new ChatValidationError(`${label} contains invalid path segment`);
            }
        }
    }

    /**
     * @param {import('../chat-store.js').ChatWriteOptions} options
     */
    #assertIdempotencyUnsupported(options) {
        if (options.idempotencyKey) {
            throw new ChatValidationError('JSONL provider does not support idempotencyKey');
        }
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     */
    #assertChatRef(ref) {
        if (!ref || typeof ref !== 'object') {
            throw new ChatValidationError('Chat reference is required');
        }
        if (!['character', 'group'].includes(ref.scope)) {
            throw new ChatValidationError(`Unsupported chat scope: ${ref.scope}`);
        }
        for (const key of ['handle', 'scopeId', 'chatId']) {
            if (typeof ref[key] !== 'string' || !ref[key].trim()) {
                throw new ChatValidationError(`${key} is required`);
            }
        }
    }

    /**
     * @param {import('../chat-store.js').ChatScopeRef} ref
     */
    #assertScopeRef(ref) {
        if (!ref || typeof ref !== 'object') {
            throw new ChatValidationError('Scope reference is required');
        }
        if (!['character', 'group'].includes(ref.scope)) {
            throw new ChatValidationError(`Unsupported chat scope: ${ref.scope}`);
        }
        for (const key of ['handle', 'scopeId']) {
            if (typeof ref[key] !== 'string' || !ref[key].trim()) {
                throw new ChatValidationError(`${key} is required`);
            }
        }
    }

    /**
     * @param {import('../chat-store.js').ChatRef} ref
     * @param {object[]} legacyArray
     * @param {string} backupName
     * @param {import('../../users.js').UserDirectoryList} directories
     * @param {import('../chat-store.js').ChatWriteOptions} options
     */
    async #saveLegacyArray(ref, legacyArray, backupName, directories, options) {
        const { filePath } = await this.#resolvePaths(ref);

        try {
            await trySaveChat(
                legacyArray,
                filePath,
                !!options.force,
                ref.handle,
                backupName,
                directories.backups,
            );
        } catch (error) {
            if (error instanceof IntegrityMismatchError) {
                throw new ChatConflictError(error.message, { cause: error });
            }
            if (error instanceof ChatStorageError) {
                throw error;
            }
            throw new ChatStorageUnavailableError(
                `JSONL chat write failed for "${ref.chatId}"`,
                { cause: /** @type {Error} */ (error) },
            );
        }
    }

    async shutdown() {
        // JSONL writes are synchronous; no pool or pending flush at shutdown.
    }
}
