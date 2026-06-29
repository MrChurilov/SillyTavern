import { ChatStoreRegistry } from './chat-store-registry.js';
import { loadChatStorageConfig, validateChatStorageConfig } from './chat-storage-config.js';
import { JsonlChatStore } from './providers/jsonl-chat-store.js';

export { PostgresChatStore } from './providers/postgres-chat-store.js';
export { MongoChatStore } from './providers/mongo-chat-store.js';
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

/** @type {boolean} */
let shutdownComplete = false;
const POSTGRES_RUNTIME_ACTIVATION_ENABLED = false;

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
 * @param {{ registry?: ChatStoreRegistry, skipPostgresPreflight?: boolean }} [options]
 * @returns {Promise<import('./chat-store.js').ChatStore>}
 */
export async function initChatStorage(options = {}) {
    if (activeStore) {
        return activeStore;
    }

    shutdownComplete = false;
    const registry = options.registry ?? new ChatStoreRegistry();
    registry.register('jsonl', () => new JsonlChatStore());

    const config = loadChatStorageConfig();

    if (config.driver === 'postgres') {
        if (!POSTGRES_RUNTIME_ACTIVATION_ENABLED) {
            throw new Error(
                'Chat storage driver "postgres" is not active at runtime yet. ' +
                'Activation remains deferred until real TEST_DATABASE_URL integration and smoke validation are completed.',
            );
        }
        if (options.skipPostgresPreflight) {
            const { PostgresChatStore } = await import('./providers/postgres-chat-store.js');
            const { getPostgresPool } = await import('./postgres/postgres-client.js');
            registry.register('postgres', () => new PostgresChatStore({
                pool: getPostgresPool(),
                manageSharedPool: true,
            }));
        } else {
            const { preparePostgresRuntime } = await import('./postgres/postgres-runtime-init.js');
            await preparePostgresRuntime(registry);
        }
    }

    if (config.driver === 'mongo') {
        const { prepareMongoRuntime } = await import('./mongo/mongo-runtime-init.js');
        await prepareMongoRuntime(registry);
    }

    try {
        validateChatStorageConfig(config, registry);
        activeStore = selectActiveChatStore(registry, config);
        return activeStore;
    } catch (error) {
        activeStore = null;
        const { shutdownPostgresPool, isSharedPostgresPoolInitialized } = await import('./postgres/postgres-client.js');
        if (isSharedPostgresPoolInitialized()) {
            await shutdownPostgresPool();
        }
        const { shutdownMongoClient, isSharedMongoClientInitialized } = await import('./mongo/mongo-client.js');
        if (isSharedMongoClientInitialized()) {
            await shutdownMongoClient();
        }
        throw error;
    }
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
 *
 * @returns {Promise<void>}
 */
export async function shutdownChatStorage() {
    if (shutdownComplete) {
        return;
    }
    shutdownComplete = true;

    if (!activeStore) {
        return;
    }

    const store = activeStore;
    activeStore = null;

    if (typeof store.shutdown === 'function') {
        await store.shutdown();
    }
}

/**
 * Replace the active store (unit tests only).
 *
 * @param {import('./chat-store.js').ChatStore | null} store
 */
export function _setActiveChatStoreForTests(store) {
    activeStore = store;
    shutdownComplete = false;
}

/** @deprecated Use _setActiveChatStoreForTests */
export function setChatStoreForTests(store) {
    _setActiveChatStoreForTests(store);
}

/**
 * @returns {Promise<void>}
 */
export async function resetChatStoreForTests() {
    await shutdownChatStorage();
    shutdownComplete = false;
    const { shutdownPostgresPool } = await import('./postgres/postgres-client.js');
    await shutdownPostgresPool();
    const { shutdownMongoClient } = await import('./mongo/mongo-client.js');
    await shutdownMongoClient();
}
