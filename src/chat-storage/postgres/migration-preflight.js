import path from 'node:path';

import { sanitizePostgresErrorMessage } from './postgres-config.js';
import { listMigrationFiles } from './migration-runner.js';

const WRITE_SQL_PATTERN = /^\s*(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE)\b/i;

/**
 * @param {string} sql
 */
export function assertReadOnlySql(sql) {
    const trimmed = String(sql).trim();
    if (!trimmed) {
        return;
    }
    if (WRITE_SQL_PATTERN.test(trimmed)) {
        throw new Error(`Write SQL is not allowed during migration preflight: ${trimmed.slice(0, 48)}`);
    }
}

/**
 * Read-only startup check: connection, migration table presence, and required versions.
 *
 * @param {import('pg').Pool} pool
 * @param {{ sqlLog?: string[] }} [options]
 * @returns {Promise<void>}
 */
export async function runMigrationPreflight(pool, options = {}) {
    /** @type {string[]} */
    const sqlLog = options.sqlLog ?? [];
    const client = await pool.connect();

    /**
     * @param {string} sql
     * @param {unknown[]} [params]
     */
    const queryReadOnly = async (sql, params = []) => {
        assertReadOnlySql(sql);
        sqlLog.push(sql.trim());
        return client.query(sql, params);
    };

    try {
        await queryReadOnly('SELECT 1');

        const tableResult = await queryReadOnly(
            'SELECT to_regclass(current_schema() || \'.chat_storage_migrations\') AS table_name',
        );
        const migrationTableExists = Boolean(tableResult.rows[0]?.table_name);

        /** @type {Set<string>} */
        let appliedVersions = new Set();
        if (migrationTableExists) {
            const versionsResult = await queryReadOnly(
                'SELECT version FROM chat_storage_migrations ORDER BY version',
            );
            appliedVersions = new Set(versionsResult.rows.map(row => String(row.version)));
        }

        const requiredVersions = listMigrationFiles().map(fileName => path.basename(fileName, '.sql'));
        const missingVersions = requiredVersions.filter(version => !appliedVersions.has(version));

        if (missingVersions.length > 0) {
            throw new Error(
                `Required PostgreSQL migrations are not applied (missing ${missingVersions.join(', ')}). ` +
                'Run: npm run chat-storage:migrate',
            );
        }
    } catch (error) {
        if (error instanceof Error && error.message.includes('Run: npm run chat-storage:migrate')) {
            throw error;
        }
        throw new Error(sanitizePostgresErrorMessage(error), { cause: error });
    } finally {
        client.release();
    }
}
