import { MongoClient } from 'mongodb';

import { loadMongoConfig, sanitizeMongoErrorMessage } from './mongo-config.js';
import { COLLECTION_SESSIONS } from './mongo-indexes.js';
import { isTransactionUnsupportedError } from './mongo-error-translation.js';

/** @type {import('mongodb').MongoClient | null} */
let sharedClient = null;

/** @type {string | null} */
let sharedDatabaseName = null;

/**
 * @param {import('./mongo-config.js').MongoConfig} config
 * @returns {import('mongodb').MongoClient}
 */
export function createMongoClient(config) {
    return new MongoClient(config.connectionString, {
        maxPoolSize: 10,
        serverSelectionTimeoutMS: 10_000,
    });
}

/**
 * @param {{ connectionStringEnv?: string, client?: import('mongodb').MongoClient, databaseName?: string }} [options]
 * @returns {import('mongodb').Db}
 */
export function getMongoDatabase(options = {}) {
    if (options.client && options.databaseName) {
        return options.client.db(options.databaseName);
    }

    if (!sharedClient || !sharedDatabaseName) {
        const config = loadMongoConfig({ connectionStringEnv: options.connectionStringEnv });
        if (!sharedClient) {
            sharedClient = createMongoClient(config);
        }
        sharedDatabaseName = config.databaseName;
    }

    return sharedClient.db(sharedDatabaseName);
}

/**
 * @param {{ connectionStringEnv?: string, client?: import('mongodb').MongoClient }} [options]
 * @returns {import('mongodb').MongoClient}
 */
export function getMongoClient(options = {}) {
    if (options.client) {
        return options.client;
    }
    if (!sharedClient) {
        const config = loadMongoConfig({ connectionStringEnv: options.connectionStringEnv });
        sharedClient = createMongoClient(config);
        sharedDatabaseName = config.databaseName;
    }
    return sharedClient;
}

/**
 * Connect and register the process-wide MongoDB client (runtime startup).
 *
 * @param {import('./mongo-config.js').MongoConfig} config
 * @returns {Promise<import('mongodb').MongoClient>}
 */
export async function initializeSharedMongoClient(config) {
    if (sharedClient) {
        throw new Error('MongoDB client is already initialized');
    }
    const client = createMongoClient(config);
    try {
        await client.connect();
        sharedClient = client;
        sharedDatabaseName = config.databaseName;
        return client;
    } catch (error) {
        try {
            await client.close();
        } catch {
            // Preserve connect failure.
        }
        sharedClient = null;
        sharedDatabaseName = null;
        throw error;
    }
}

/**
 * @returns {boolean}
 */
export function isSharedMongoClientInitialized() {
    return sharedClient !== null;
}

/**
 * Gracefully close the shared client (safe when no client exists).
 * @returns {Promise<void>}
 */
export async function shutdownMongoClient() {
    if (!sharedClient) {
        return;
    }

    const client = sharedClient;
    sharedClient = null;
    sharedDatabaseName = null;
    await client.close();
}

/**
 * Verify database connectivity outside a transaction.
 *
 * @param {import('mongodb').Db} db
 * @returns {Promise<void>}
 */
export async function assertMongoConnectivity(db) {
    await db.admin().command({ ping: 1 });
}

/**
 * Verify transaction support using CRUD against chat_sessions in the target database.
 *
 * @param {import('mongodb').Db} db
 * @returns {Promise<void>}
 */
export async function assertMongoTransactionReadiness(db) {
    const session = db.client.startSession();
    try {
        await session.withTransaction(async () => {
            const collection = db.collection(COLLECTION_SESSIONS);
            const now = new Date();
            const probe = {
                owner_handle: '__readiness__',
                scope: 'character',
                scope_id: '__probe__',
                external_chat_id: `__probe__${now.getTime()}`,
                metadata: { chat_metadata: {} },
                integrity_token: null,
                version: 1,
                message_count: 0,
                next_sequence: 0,
                created_at: now,
                updated_at: now,
                last_message_at: null,
                deleted_at: null,
            };
            const inserted = await collection.insertOne(probe, { session });
            await collection.deleteOne({ _id: inserted.insertedId }, { session });
        });
    } catch (error) {
        if (isTransactionUnsupportedError(error)) {
            throw new Error(
                'MongoDB deployment does not support transactions. Use a replica set or sharded cluster for chat storage.',
                { cause: /** @type {Error} */ (error) },
            );
        }
        throw error;
    } finally {
        await session.endSession();
    }
}

export { sanitizeMongoErrorMessage };

/**
 * Test-only setter.
 *
 * @param {import('mongodb').MongoClient | null} client
 * @param {string | null} [databaseName]
 */
export function _setSharedMongoClientForTests(client, databaseName = null) {
    sharedClient = client;
    sharedDatabaseName = databaseName;
}
