import process from 'node:process';

import { getConfig, getConfigValue, keyToEnv } from '../../util.js';

/**
 * @typedef {object} PostgresPoolConfig
 * @property {number} max Maximum pool size.
 * @property {number} connectionTimeoutMillis Connection timeout in milliseconds.
 * @property {number} idleTimeoutMillis Idle connection timeout in milliseconds.
 */

/**
 * @typedef {object} PostgresConfig
 * @property {string} connectionString PostgreSQL connection URL (never log this value).
 * @property {PostgresPoolConfig} pool Pool defaults safe for migration/import workloads.
 */

const DEFAULT_POOL = Object.freeze({
    max: 10,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
});

/**
 * Resolve one pool numeric option with precedence:
 * env -> config -> default.
 *
 * @param {string | undefined} envValue
 * @param {unknown} configValue
 * @param {number} defaultValue
 * @param {{ min?: number }} [options]
 * @returns {number}
 */
export function resolvePoolNumberOption(envValue, configValue, defaultValue, options = {}) {
    const min = options.min ?? 0;
    const parsedEnv = envValue === undefined ? NaN : Number(envValue);
    if (Number.isFinite(parsedEnv) && parsedEnv >= min) {
        return parsedEnv;
    }
    const parsedConfig = Number(configValue);
    if (Number.isFinite(parsedConfig) && parsedConfig >= min) {
        return parsedConfig;
    }
    return defaultValue;
}

/**
 * Resolve PostgreSQL connection settings for migrations, import, and future PostgresChatStore.
 * Prefers `DATABASE_URL`, then `chatStorage.postgres.connectionString` / env alias.
 *
 * @param {{ connectionStringEnv?: string }} [options]
 * @returns {PostgresConfig}
 */
export function loadPostgresConfig(options = {}) {
    const envVar = options.connectionStringEnv ?? 'DATABASE_URL';
    const envConnectionString = process.env[envVar];
    const connectionString = envConnectionString
        ?? getConfigValue('chatStorage.postgres.connectionString', null, 'string');

    if (!connectionString || String(connectionString).trim() === '') {
        throw new Error(
            `PostgreSQL connection is not configured. Set ${envVar} or chatStorage.postgres.connectionString.`,
        );
    }

    const envPoolMax = process.env[keyToEnv('chatStorage.postgres.pool.max')];
    const envPoolConnectTimeout = process.env[keyToEnv('chatStorage.postgres.pool.connectionTimeoutMillis')];
    const envPoolIdleTimeout = process.env[keyToEnv('chatStorage.postgres.pool.idleTimeoutMillis')];

    const config = getConfig();
    const configPool = config?.chatStorage?.postgres?.pool ?? {};
    const configPoolMax = configPool.max;
    const configPoolConnectTimeout = configPool.connectionTimeoutMillis;
    const configPoolIdleTimeout = configPool.idleTimeoutMillis;

    const poolMax = resolvePoolNumberOption(envPoolMax, configPoolMax, DEFAULT_POOL.max, { min: 1 });
    const poolConnectionTimeout = resolvePoolNumberOption(
        envPoolConnectTimeout,
        configPoolConnectTimeout,
        DEFAULT_POOL.connectionTimeoutMillis,
    );
    const poolIdleTimeout = resolvePoolNumberOption(
        envPoolIdleTimeout,
        configPoolIdleTimeout,
        DEFAULT_POOL.idleTimeoutMillis,
    );

    return {
        connectionString: String(connectionString).trim(),
        pool: {
            max: poolMax,
            connectionTimeoutMillis: poolConnectionTimeout,
            idleTimeoutMillis: poolIdleTimeout,
        },
    };
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function sanitizePostgresErrorMessage(error) {
    if (!error || typeof error !== 'object') {
        return 'Unknown database error';
    }

    const message = 'message' in error && typeof error.message === 'string'
        ? error.message
        : String(error);

    return message
        .replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, '[redacted-connection-string]')
        .replace(/password[=:][^\s'"]+/gi, 'password=[redacted]');
}
