import pg from 'pg';

import { loadPostgresConfig, sanitizePostgresErrorMessage } from './postgres-config.js';

const { Pool } = pg;

/** @type {import('pg').Pool | null} */
let sharedPool = null;

/**
 * @param {import('./postgres-config.js').PostgresConfig} config
 * @returns {import('pg').Pool}
 */
export function createPostgresPool(config) {
    return new Pool({
        connectionString: config.connectionString,
        max: config.pool.max,
        connectionTimeoutMillis: config.pool.connectionTimeoutMillis,
        idleTimeoutMillis: config.pool.idleTimeoutMillis,
    });
}

/**
 * @param {{ connectionStringEnv?: string, pool?: import('pg').Pool }} [options]
 * @returns {import('pg').Pool}
 */
export function getPostgresPool(options = {}) {
    if (options.pool) {
        return options.pool;
    }

    if (!sharedPool) {
        const config = loadPostgresConfig({ connectionStringEnv: options.connectionStringEnv });
        sharedPool = createPostgresPool(config);
    }

    return sharedPool;
}

/**
 * Create and register the process-wide PostgreSQL pool (runtime startup).
 *
 * @param {import('./postgres-config.js').PostgresConfig} config
 * @returns {import('pg').Pool}
 */
export function initializeSharedPostgresPool(config) {
    if (sharedPool) {
        throw new Error('PostgreSQL pool is already initialized');
    }
    sharedPool = createPostgresPool(config);
    return sharedPool;
}

/**
 * @returns {boolean}
 */
export function isSharedPostgresPoolInitialized() {
    return sharedPool !== null;
}

/**
 * Gracefully close the shared pool (safe to call when no pool exists).
 * @returns {Promise<void>}
 */
export async function shutdownPostgresPool() {
    if (!sharedPool) {
        return;
    }

    const pool = sharedPool;
    sharedPool = null;
    await pool.end();
}

/**
 * Run a callback with a pool and ensure the pool is released on shutdown when owned.
 *
 * @template T
 * @param {(pool: import('pg').Pool) => Promise<T>} fn
 * @param {{ connectionStringEnv?: string, pool?: import('pg').Pool, ownPool?: boolean }} [options]
 * @returns {Promise<T>}
 */
export async function withPostgresPool(fn, options = {}) {
    const useInjectedPool = Boolean(options.pool);
    const useSharedPool = !useInjectedPool && options.ownPool === false;
    const ownPool = options.ownPool === true || (!useInjectedPool && !useSharedPool);
    const pool = useInjectedPool
        ? options.pool
        : (useSharedPool
            ? getPostgresPool(options)
            : createPostgresPool(loadPostgresConfig({ connectionStringEnv: options.connectionStringEnv })));

    try {
        return await fn(pool);
    } catch (error) {
        throw new Error(sanitizePostgresErrorMessage(error), { cause: error });
    } finally {
        if (ownPool) {
            await pool.end();
        }
    }
}

export { sanitizePostgresErrorMessage };

/**
 * Test-only setter.
 *
 * @param {import('pg').Pool | null} pool
 */
export function _setSharedPoolForTests(pool) {
    sharedPool = pool;
}
