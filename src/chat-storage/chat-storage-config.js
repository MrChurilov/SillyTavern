import { getConfigValue } from '../util.js';

/**
 * @typedef {object} ChatStorageConfig
 * @property {string} driver Active storage driver name (`jsonl`, `postgres`, …).
 */

/**
 * Load chat storage configuration from SillyTavern config / environment.
 * Defaults preserve existing JSONL-only installations with no new env vars.
 *
 * @returns {ChatStorageConfig}
 */
export function loadChatStorageConfig() {
    const driver = getConfigValue('chatStorage.driver', null, 'string')
        ?? getConfigValue('chatStorage.primary', 'jsonl', 'string')
        ?? 'jsonl';

    return {
        driver: String(driver),
    };
}

/**
 * @param {ChatStorageConfig} config
 * @param {import('./chat-store-registry.js').ChatStoreRegistry} registry
 */
export function validateChatStorageConfig(config, registry) {
    if (!registry.has(config.driver)) {
        const registered = [...registry.knownNames].join(', ') || '(none)';
        throw new Error(
            `Unknown chat storage driver: ${config.driver}. Registered drivers: ${registered}`,
        );
    }
}
