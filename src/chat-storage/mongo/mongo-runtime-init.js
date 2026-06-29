import { loadMongoConfig, sanitizeMongoErrorMessage } from './mongo-config.js';
import {
    assertMongoConnectivity,
    assertMongoTransactionReadiness,
    initializeSharedMongoClient,
    getMongoDatabase,
    shutdownMongoClient,
} from './mongo-client.js';
import { ensureMongoIndexes } from './mongo-indexes.js';

/**
 * Prepare MongoDB runtime chat storage: client, indexes, readiness, registry factory.
 *
 * @param {import('../chat-store-registry.js').ChatStoreRegistry} registry
 * @returns {Promise<void>}
 */
export async function prepareMongoRuntime(registry) {
    /** @type {import('mongodb').MongoClient | null} */
    let client = null;

    try {
        const config = loadMongoConfig();
        client = await initializeSharedMongoClient(config);
        const db = getMongoDatabase({ client, databaseName: config.databaseName });
        await assertMongoConnectivity(db);
        await ensureMongoIndexes(db);
        await assertMongoTransactionReadiness(db);

        const { MongoChatStore } = await import('../providers/mongo-chat-store.js');
        registry.register('mongo', () => new MongoChatStore({
            client,
            db,
            manageSharedClient: true,
        }));
    } catch (error) {
        if (client) {
            await shutdownMongoClient();
        }
        if (error instanceof Error) {
            throw new Error(sanitizeMongoErrorMessage(error), { cause: error });
        }
        throw error;
    }
}
