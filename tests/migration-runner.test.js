import { describe, test, expect } from '@jest/globals';

import { runMigrations } from '../src/chat-storage/postgres/migration-runner.js';

/**
 * @param {(sql: string) => unknown} responder
 */
function makePool(responder) {
    let released = false;
    /** @type {string[]} */
    const sqlLog = [];
    const client = {
        query: async (sql) => {
            const text = String(sql).trim();
            sqlLog.push(text);
            return responder(text);
        },
        release: () => {
            released = true;
        },
    };
    return {
        connect: async () => client,
        _sqlLog: sqlLog,
        _isReleased: () => released,
    };
}

describe('migration runner cleanup', () => {
    test('releases client after successful migration run', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('SELECT version FROM chat_storage_migrations')) {
                return { rows: [] };
            }
            return { rows: [] };
        });

        await runMigrations(/** @type {import('pg').Pool} */ (pool), { versions: [] });
        expect(pool._isReleased()).toBe(true);
    });

    test('releases client when lock acquisition fails', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('pg_advisory_lock')) {
                throw new Error('lock failed');
            }
            return { rows: [] };
        });

        await expect(runMigrations(/** @type {import('pg').Pool} */ (pool), { versions: [] }))
            .rejects.toThrow('lock failed');
        expect(pool._isReleased()).toBe(true);
        expect(pool._sqlLog.some(sql => sql.includes('pg_advisory_unlock'))).toBe(false);
    });

    test('releases client when unlock fails', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('SELECT version FROM chat_storage_migrations')) {
                return { rows: [] };
            }
            if (sql.includes('pg_advisory_unlock')) {
                throw new Error('unlock failed');
            }
            return { rows: [] };
        });

        await expect(runMigrations(/** @type {import('pg').Pool} */ (pool), { versions: [] }))
            .rejects.toThrow('Failed to release migration advisory lock');
        expect(pool._isReleased()).toBe(true);
    });

    test('keeps original migration error when unlock also fails', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('SELECT version FROM chat_storage_migrations')) {
                return { rows: [] };
            }
            if (sql === 'BEGIN') {
                return { rows: [] };
            }
            if (sql === 'COMMIT') {
                return { rows: [] };
            }
            if (sql.startsWith('ROLLBACK')) {
                return { rows: [] };
            }
            if (sql.includes('pg_advisory_unlock')) {
                throw new Error('unlock failed');
            }
            if (sql.includes('CREATE EXTENSION IF NOT EXISTS pgcrypto')) {
                throw new Error('migration sql failed');
            }
            return { rows: [] };
        });

        await expect(runMigrations(/** @type {import('pg').Pool} */ (pool), {
            versions: ['001_create_chat_storage'],
        })).rejects.toThrow('Migration 001_create_chat_storage failed');
        expect(pool._isReleased()).toBe(true);
    });

    test('releases client when migration fails and unlock succeeds', async () => {
        const pool = makePool((sql) => {
            if (sql.includes('SELECT version FROM chat_storage_migrations')) {
                return { rows: [] };
            }
            if (sql.includes('CREATE EXTENSION IF NOT EXISTS pgcrypto')) {
                throw new Error('migration sql failed');
            }
            if (sql === 'BEGIN' || sql === 'ROLLBACK') {
                return { rows: [] };
            }
            return { rows: [] };
        });

        await expect(runMigrations(/** @type {import('pg').Pool} */ (pool), {
            versions: ['001_create_chat_storage'],
        })).rejects.toThrow('Migration 001_create_chat_storage failed');
        expect(pool._isReleased()).toBe(true);
    });
});
