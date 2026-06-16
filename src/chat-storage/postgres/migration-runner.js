import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sanitizePostgresErrorMessage } from './postgres-config.js';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const MIGRATION_TABLE = 'chat_storage_migrations';
export const REQUIRED_MIGRATION_VERSION = '002_add_postgres_chat_runtime_support';
const MIGRATION_LOCK_KEY = 874_210_135;

/**
 * @typedef {object} MigrationResult
 * @property {string[]} applied Versions applied in this run.
 * @property {string[]} skipped Versions already recorded.
 */

/**
 * @returns {string[]}
 */
export function listMigrationFiles() {
    if (!fs.existsSync(MIGRATIONS_DIR)) {
        return [];
    }

    return fs.readdirSync(MIGRATIONS_DIR)
        .filter(name => name.endsWith('.sql'))
        .sort();
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Promise<Set<string>>}
 */
async function loadAppliedVersions(client) {
    await client.query(`
        CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
            version TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);

    const result = await client.query(`SELECT version FROM ${MIGRATION_TABLE} ORDER BY version`);
    return new Set(result.rows.map(row => row.version));
}

/**
 * Read-only migration table existence probe.
 *
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Promise<boolean>}
 */
async function migrationTableExists(client) {
    const result = await client.query(
        'SELECT to_regclass(current_schema() || \'.chat_storage_migrations\') AS table_name',
    );
    return Boolean(result.rows[0]?.table_name);
}

/**
 * Read-only migration version lookup.
 *
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Promise<Set<string>>}
 */
async function loadAppliedVersionsReadOnly(client) {
    if (!await migrationTableExists(client)) {
        return new Set();
    }
    const result = await client.query(`SELECT version FROM ${MIGRATION_TABLE} ORDER BY version`);
    return new Set(result.rows.map(row => row.version));
}

/**
 * @param {import('pg').Pool} pool
 * @param {{ versions?: string[] }} [options]
 * @returns {Promise<MigrationResult>}
 */
export async function runMigrations(pool, options = {}) {
    const files = options.versions
        ? options.versions.map(version => `${version}.sql`)
        : listMigrationFiles();

    /** @type {string[]} */
    const applied = [];
    /** @type {string[]} */
    const skipped = [];

    const client = await pool.connect();
    let lockAcquired = false;
    /** @type {Error | null} */
    let originalError = null;
    /** @type {Error | null} */
    let unlockError = null;

    try {
        await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
        lockAcquired = true;
        const appliedVersions = await loadAppliedVersions(client);

        for (const fileName of files) {
            const version = path.basename(fileName, '.sql');
            if (appliedVersions.has(version)) {
                skipped.push(version);
                console.log(`[chat-storage:migrate] skip ${version} (already applied)`);
                continue;
            }

            const sqlPath = path.join(MIGRATIONS_DIR, fileName);
            if (!fs.existsSync(sqlPath)) {
                throw new Error(`Migration file not found: ${fileName}`);
            }

            const sql = fs.readFileSync(sqlPath, 'utf8');
            console.log(`[chat-storage:migrate] applying ${version}`);

            await client.query('BEGIN');
            try {
                await client.query(sql);
                await client.query(
                    `INSERT INTO ${MIGRATION_TABLE} (version) VALUES ($1)`,
                    [version],
                );
                await client.query('COMMIT');
                applied.push(version);
                console.log(`[chat-storage:migrate] applied ${version}`);
            } catch (error) {
                try {
                    await client.query('ROLLBACK');
                } catch {
                    // Preserve the migration failure as the primary error.
                }
                throw new Error(
                    `Migration ${version} failed: ${sanitizePostgresErrorMessage(error)}`,
                    { cause: error },
                );
            }
        }
    } catch (error) {
        originalError = /** @type {Error} */ (error);
    } finally {
        try {
            if (lockAcquired) {
                await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]);
            }
        } catch (error) {
            unlockError = new Error(
                `Failed to release migration advisory lock: ${sanitizePostgresErrorMessage(error)}`,
                { cause: error },
            );
        } finally {
            client.release();
        }
    }

    if (originalError) {
        throw originalError;
    }

    if (unlockError) {
        throw unlockError;
    }

    return { applied, skipped };
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Promise<boolean>}
 */
export async function assertMigrationsApplied(client) {
    const appliedVersions = await loadAppliedVersionsReadOnly(client);
    return appliedVersions.has(REQUIRED_MIGRATION_VERSION);
}

/**
 * @param {import('pg').Pool | import('pg').PoolClient} client
 * @returns {Promise<void>}
 */
export async function requireMigrationsApplied(client) {
    const ready = await assertMigrationsApplied(client);
    if (!ready) {
        throw new Error(
            `Required PostgreSQL migrations are not applied (missing ${REQUIRED_MIGRATION_VERSION}). Run: npm run chat-storage:migrate`,
        );
    }
}
