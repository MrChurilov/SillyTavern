import { ChatStorageUnavailableError } from './chat-storage-errors.js';

/**
 * @typedef {'character' | 'group'} ChatScope
 */

/**
 * Logical reference to a chat. Providers resolve this to backend-specific locations.
 *
 * @typedef {object} ChatRef
 * @property {string} handle User / owner handle (e.g. `default-user`).
 * @property {ChatScope} scope `character` for 1:1 chats, `group` for group chats.
 * @property {string} scopeId Character folder basename (no `.png`) or group id for listing context.
 * @property {string} chatId Chat identifier: basename without `.jsonl` (character) or group chat id.
 */

/**
 * @typedef {object} ChatSnapshot
 * @property {object} header JSONL line 0 (`chat_metadata`, `user_name`, `character_name`).
 * @property {object[]} messages Ordered message objects (lines 1..n).
 * @property {string} [integrityToken] SillyTavern integrity slug (`chat_metadata.integrity`); not a storage version.
 * @property {string | null} [version] Monotonic storage version when the backend provides one; null for JSONL.
 */

/**
 * @typedef {object} ChatStoreCapabilities
 * @property {boolean} snapshotWrites Full snapshot replace.
 * @property {boolean} messageAppend Append one or more messages (may be read-modify-write).
 * @property {boolean} transactions Multi-operation atomic transactions.
 * @property {boolean} pagination Partial message load.
 * @property {boolean} search Text search across chats.
 * @property {boolean} idempotency Idempotent writes via `idempotencyKey`.
 * @property {boolean} optimisticConcurrency Backend-native optimistic concurrency (`version` field).
 */

/**
 * @typedef {object} ChatReadOptions
 * @property {number} [offset] Message offset (if pagination supported).
 * @property {number} [limit] Message limit (if pagination supported).
 */

/**
 * @typedef {object} ChatWriteOptions
 * @property {boolean} [force] Skip SillyTavern integrity check when supported (`chat_metadata.integrity`).
 * @property {string} [idempotencyKey] Client-supplied idempotency token.
 * @property {object[]} [initialMessages] Messages written atomically with the header on `createChat`.
 */

/**
 * @typedef {object} ChatListOptions
 * @property {boolean} [withMetadata] Include header metadata in list entries.
 */

/**
 * @typedef {object} ChatSearchOptions
 * @property {string} [query] Search query string.
 * @property {ChatScope} [scope] Limit search scope.
 * @property {string} [scopeId] Scope identifier (character folder or group id).
 */

/**
 * @typedef {object} ChatRenameOptions
 * @property {string} newChatId New chat identifier (basename without `.jsonl`).
 */

/**
 * @param {string} handle
 * @param {string} scopeId Character folder basename (no `.png`).
 * @param {string} chatId Chat basename without `.jsonl`.
 * @returns {ChatRef}
 */
export function createCharacterChatRef(handle, scopeId, chatId) {
    return { handle, scope: 'character', scopeId, chatId };
}

/**
 * @param {string} handle
 * @param {string} chatId Group chat id (basename without `.jsonl`).
 * @returns {ChatRef}
 */
export function createGroupChatRef(handle, chatId) {
    return { handle, scope: 'group', scopeId: chatId, chatId };
}

/**
 * @param {ChatSnapshot} snapshot
 * @returns {object[]} Legacy HTTP array: `[header, ...messages]`.
 */
export function snapshotToLegacyChatArray(snapshot) {
    return [snapshot.header, ...snapshot.messages];
}

/**
 * @param {object[]} legacyChatArray
 * @returns {ChatSnapshot}
 */
export function legacyChatArrayToSnapshot(legacyChatArray) {
    const [header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' }, ...messages] = legacyChatArray;
    return {
        header,
        messages,
        integrityToken: header?.chat_metadata?.integrity,
        version: null,
    };
}

/**
 * Base contract for chat storage providers.
 * Concrete providers extend this class and override supported methods.
 */
export class ChatStore {
    /** @type {string} */
    get name() {
        return 'unknown';
    }

    /** @returns {ChatStoreCapabilities} */
    get capabilities() {
        throw new ChatStorageUnavailableError(`Provider "${this.name}" does not declare capabilities`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {object} [_header]
     * @param {ChatWriteOptions} [_options]
     * @returns {Promise<ChatSnapshot>}
     */
    async createChat(_ref, _header, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement createChat`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatReadOptions} [_options]
     * @returns {Promise<ChatSnapshot>}
     */
    async getChat(_ref, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement getChat`);
    }

    /**
     * @param {ChatRef} _ref
     * @returns {Promise<object>} Persisted logical chat header.
     */
    async getChatHeader(_ref) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement getChatHeader`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatSnapshot} _snapshot
     * @param {ChatWriteOptions} [_options]
     * @returns {Promise<ChatSnapshot>}
     */
    async saveSnapshot(_ref, _snapshot, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement saveSnapshot`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {object[]} _messages
     * @param {ChatWriteOptions} [_options]
     * @returns {Promise<ChatSnapshot>}
     */
    async appendMessages(_ref, _messages, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement appendMessages`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatListOptions} [_options]
     * @returns {Promise<object>}
     */
    async getChatInfo(_ref, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement getChatInfo`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatListOptions} [_options]
     * @returns {Promise<object[]>}
     */
    async listChats(_ref, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement listChats`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatSearchOptions} [_options]
     * @returns {Promise<object[]>}
     */
    async searchChats(_ref, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement searchChats`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatRenameOptions} _options
     * @returns {Promise<{ chatId: string }>}
     */
    async renameChat(_ref, _options) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement renameChat`);
    }

    /**
     * @param {ChatRef} _ref
     * @param {ChatWriteOptions} [_options]
     * @returns {Promise<void>}
     */
    async deleteChat(_ref, _options = {}) {
        throw new ChatStorageUnavailableError(`${this.name} does not implement deleteChat`);
    }
}
