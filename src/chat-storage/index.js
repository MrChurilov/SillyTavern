import { ChatStoreRegistry } from './chat-store-registry.js';
import { loadChatStorageConfig, validateChatStorageConfig } from './chat-storage-config.js';
import { JsonlChatStore } from './providers/jsonl-chat-store.js';

/** @type {import('./chat-store.js').ChatStore | null} */
let activeStore = null;

/**
 * Select the configured provider from a registry (used by startup and tests).
 *
 * @param {ChatStoreRegistry} registry
 * @param {import('./chat-storage-config.js').ChatStorageConfig} config
 * @returns {import('./chat-store.js').ChatStore}
 */
export function selectActiveChatStore(registry, config) {
    validateChatStorageConfig(config, registry);
    return registry.get(config.driver);
}

/**
 * Register drivers, validate configuration, and select the single active provider.
 * @returns {import('./chat-store.js').ChatStore}
 */
export function initChatStorage() {
    const registry = new ChatStoreRegistry();
    registry.register('jsonl', () => new JsonlChatStore());

    const config = loadChatStorageConfig();
    activeStore = selectActiveChatStore(registry, config);
    return activeStore;
}

/**
 * @returns {import('./chat-store.js').ChatStore}
 */
export function getChatStore() {
    if (!activeStore) {
        throw new Error('Chat storage has not been initialized. Call initChatStorage() during server startup.');
    }
    return activeStore;
}

/**
 * Replace the active store (unit tests only).
 *
 * @param {import('./chat-store.js').ChatStore | null} store
 */
export function _setActiveChatStoreForTests(store) {
    activeStore = store;
}

export { ChatStore } from './chat-store.js';
export { ChatStoreRegistry } from './chat-store-registry.js';
export { loadChatStorageConfig, validateChatStorageConfig } from './chat-storage-config.js';
export { groupChatReadStatusCode, loadGroupChatLegacyResponse } from './route-error-policy.js';
export { JsonlChatStore } from './providers/jsonl-chat-store.js';
export { PostgresChatStore } from './providers/postgres-chat-store.js';
export {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from './chat-storage-errors.js';
export {
    createCharacterChatRef,
    createChatScopeRef,
    createGroupChatRef,
    legacyChatArrayToSnapshot,
    snapshotToLegacyChatArray,
} from './chat-store.js';

// Re-export persistence helpers used by legacy endpoints during migration.
export {
    CHAT_BACKUPS_PREFIX,
    getChatData,
    getChatInfo,
    IntegrityMismatchError,
    trySaveChat,
} from './providers/jsonl-persistence.js';
