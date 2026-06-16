import { ChatStoreRegistry } from './chat-store-registry.js';
import { loadChatStorageConfig, validateChatStorageConfig } from './chat-storage-config.js';
import { JsonlChatStore } from './providers/jsonl-chat-store.js';

export { PostgresChatStore } from './providers/postgres-chat-store.js';
export { JsonlChatStore } from './providers/jsonl-chat-store.js';
export { ChatStoreRegistry } from './chat-store-registry.js';
export { loadChatStorageConfig, validateChatStorageConfig } from './chat-storage-config.js';
export * from './chat-storage-errors.js';
export * from './chat-store.js';
export * from './route-error-policy.js';
export * from './route-helpers.js';
export {
    CHAT_BACKUPS_PREFIX,
    getChatData,
    getChatInfo,
    IntegrityMismatchError,
    trySaveChat,
} from './providers/jsonl-persistence.js';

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
 * Initialize the active chat storage provider.
 *
 * PostgreSQL runtime activation is intentionally deferred until real route
 * integration tests pass against a live database. Only JSONL is registered here.
 *
 * @returns {import('./chat-store.js').ChatStore}
 */
export function initChatStorage() {
    const registry = new ChatStoreRegistry();
    registry.register('jsonl', () => new JsonlChatStore());

    const config = loadChatStorageConfig();
    if (config.driver !== 'jsonl') {
        throw new Error(
            `Chat storage driver "${config.driver}" is not active at runtime. ` +
            'PostgreSQL activation is deferred; only jsonl is available until route integration is complete.',
        );
    }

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
 * Shut down the active chat storage provider.
 * Retained for migration scripts and future PostgreSQL runtime activation.
 *
 * @returns {Promise<void>}
 */
export async function shutdownChatStorage() {
    if (!activeStore) {
        return;
    }
    if (typeof activeStore.shutdown === 'function') {
        await activeStore.shutdown();
    }
    activeStore = null;
}

/**
 * Replace the active store (unit tests only).
 *
 * @param {import('./chat-store.js').ChatStore | null} store
 */
export function _setActiveChatStoreForTests(store) {
    activeStore = store;
}

/** @deprecated Use _setActiveChatStoreForTests */
export function setChatStoreForTests(store) {
    _setActiveChatStoreForTests(store);
}

/**
 * @returns {Promise<void>}
 */
export async function resetChatStoreForTests() {
    if (activeStore && typeof activeStore.shutdown === 'function') {
        await activeStore.shutdown();
    }
    activeStore = null;
}
