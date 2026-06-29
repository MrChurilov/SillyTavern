import pg from 'pg';

import { runMigrations } from '../../src/chat-storage/postgres/migration-runner.js';

const { Pool } = pg;

/**
 * @param {string} [prefix]
 * @returns {string}
 */
export function createSchemaName(prefix = 'chat_test') {
    return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * @param {string | undefined} testDatabaseUrl
 */
export function assertSafeTestDatabaseUrl(testDatabaseUrl) {
    if (!testDatabaseUrl) {
        throw new Error('TEST_DATABASE_URL is required');
    }
    if (process.env.DATABASE_URL && testDatabaseUrl === process.env.DATABASE_URL) {
        throw new Error('TEST_DATABASE_URL must not equal DATABASE_URL');
    }
}

/**
 * @param {string} testDatabaseUrl
 * @param {string} schemaName
 */
export async function createIsolatedPostgresSchema(testDatabaseUrl, schemaName) {
    const adminPool = new Pool({
        connectionString: testDatabaseUrl,
        max: 2,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
    });
    const adminClient = await adminPool.connect();
    try {
        await adminClient.query(`CREATE SCHEMA "${schemaName}"`);
    } finally {
        adminClient.release();
    }

    const pool = new Pool({
        connectionString: testDatabaseUrl,
        max: 5,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
        options: `-c search_path=${schemaName},public`,
    });

    await runMigrations(pool);
    return { adminPool, pool };
}

/**
 * @param {{ adminPool?: import('pg').Pool | null, pool?: import('pg').Pool | null, schemaName?: string }} resources
 */
export async function dropIsolatedPostgresSchema(resources) {
    const { adminPool, pool, schemaName } = resources;
    if (pool) {
        await pool.end();
    }
    if (adminPool && schemaName) {
        const adminClient = await adminPool.connect();
        try {
            await adminClient.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
        } finally {
            adminClient.release();
        }
    }
    if (adminPool) {
        await adminPool.end();
    }
}
