import { MongoClient } from 'mongodb';

import { ensureMongoIndexes } from '../../src/chat-storage/mongo/mongo-indexes.js';
import {
    assertMongoConnectivity,
    assertMongoTransactionReadiness,
} from '../../src/chat-storage/mongo/mongo-client.js';

/**
 * @param {string} testMongoUrl
 */
export function assertSafeTestMongoUrl(testMongoUrl) {
    if (!testMongoUrl) {
        throw new Error('TEST_MONGODB_URL is required');
    }
    if (process.env.MONGODB_URL && testMongoUrl === process.env.MONGODB_URL) {
        throw new Error('TEST_MONGODB_URL must not equal MONGODB_URL');
    }
}

/**
 * @param {string} [prefix]
 * @returns {string}
 */
export function createMongoDatabaseName(prefix = 'chat_test') {
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {string} testMongoUrl
 * @param {string} databaseName
 */
export async function createIsolatedMongoDatabase(testMongoUrl, databaseName) {
    const client = new MongoClient(testMongoUrl, {
        maxPoolSize: 5,
        serverSelectionTimeoutMS: 10_000,
    });
    try {
        await client.connect();
        const db = client.db(databaseName);
        await assertMongoConnectivity(db);
        await ensureMongoIndexes(db);
        await assertMongoTransactionReadiness(db);
        return { client, db };
    } catch (error) {
        try {
            await client.close();
        } catch {
            // Preserve primary failure.
        }
        throw error;
    }
}

/**
 * @param {{ client?: import('mongodb').MongoClient | null, databaseName?: string }} resources
 */
export async function dropIsolatedMongoDatabase(resources) {
    const { client, databaseName } = resources;
    if (client && databaseName) {
        await client.db(databaseName).dropDatabase();
        await client.close();
    } else if (client) {
        await client.close();
    }
}
