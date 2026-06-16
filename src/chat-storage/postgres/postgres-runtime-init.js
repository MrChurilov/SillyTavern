import { createPostgresPool, initializeSharedPostgresPool, shutdownPostgresPool } from './postgres-client.js';
import { loadPostgresConfig, sanitizePostgresErrorMessage } from './postgres-config.js';
import { runMigrationPreflight } from './migration-preflight.js';

/**
 * Prepare PostgreSQL runtime chat storage: pool, read-only preflight, registry factory.
 *
 * @param {import('../chat-store-registry.js').ChatStoreRegistry} registry
 * @returns {Promise<void>}
 */
export async function preparePostgresRuntime(registry) {
    /** @type {import('pg').Pool | null} */
    let pool = null;

    try {
        const config = loadPostgresConfig();
        pool = initializeSharedPostgresPool(config);
        await runMigrationPreflight(pool);

        const { PostgresChatStore } = await import('../providers/postgres-chat-store.js');
        registry.register('postgres', () => new PostgresChatStore({
            pool,
            manageSharedPool: true,
        }));
    } catch (error) {
        if (pool) {
            await shutdownPostgresPool();
        }
        if (error instanceof Error) {
            throw new Error(sanitizePostgresErrorMessage(error), { cause: error });
        }
        throw error;
    }
}

export { createPostgresPool };
