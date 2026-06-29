import process from 'node:process';

import { getConfig, getConfigValue, keyToEnv } from '../../util.js';

/**
 * @typedef {object} MongoConfig
 * @property {string} connectionString MongoDB connection URL (never log this value).
 * @property {string} databaseName Target database name.
 */

/**
 * @param {string} connectionString
 * @returns {string | null}
 */
function parseDatabaseNameFromUri(connectionString) {
    try {
        const url = new URL(connectionString);
        const pathname = url.pathname?.replace(/^\//, '') ?? '';
        const databaseName = pathname.split('/')[0]?.trim();
        return databaseName || null;
    } catch {
        return null;
    }
}

/**
 * Load MongoDB connection settings for runtime chat storage.
 * Prefers `MONGODB_URL`, then `chatStorage.mongo.connectionString` / env alias.
 *
 * @param {{ connectionStringEnv?: string }} [options]
 * @returns {MongoConfig}
 */
export function loadMongoConfig(options = {}) {
    const envVar = options.connectionStringEnv ?? 'MONGODB_URL';
    const envConnectionString = process.env[envVar];
    const connectionString = (envConnectionString && String(envConnectionString).trim())
        ? String(envConnectionString).trim()
        : getConfigValue('chatStorage.mongo.connectionString', null, 'string');

    if (!connectionString || String(connectionString).trim() === '') {
        throw new Error(
            `MongoDB connection is not configured. Set ${envVar} or chatStorage.mongo.connectionString.`,
        );
    }

    const envDatabaseName = process.env[keyToEnv('chatStorage.mongo.databaseName')];
    let configDatabaseName = null;
    if (!envDatabaseName?.trim()) {
        const config = getConfig();
        configDatabaseName = config?.chatStorage?.mongo?.databaseName;
    }
    const databaseName = (envDatabaseName && String(envDatabaseName).trim())
        || (configDatabaseName && String(configDatabaseName).trim())
        || parseDatabaseNameFromUri(String(connectionString).trim());

    if (!databaseName) {
        throw new Error(
            'MongoDB database name is not configured. Set chatStorage.mongo.databaseName or include a database in the connection string.',
        );
    }

    return {
        connectionString: String(connectionString).trim(),
        databaseName,
    };
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function sanitizeMongoErrorMessage(error) {
    if (!error || typeof error !== 'object') {
        return 'Unknown database error';
    }

    const message = 'message' in error && typeof error.message === 'string'
        ? error.message
        : String(error);

    return message
        .replace(/mongodb(?:\+srv)?:\/\/[^\s'"]+/gi, '[redacted-connection-string]')
        .replace(/password[=:][^\s'"]+/gi, 'password=[redacted]');
}
