import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../chat-storage-errors.js';

const TRANSACTION_UNSUPPORTED_PATTERN = /replica set member|mongos|transactions are not supported|Transaction numbers are only allowed/i;

const DUPLICATE_KEY_CODE = 11000;

const INDEX_LOGICAL_IDENTITY = 'chat_sessions_logical_identity_unique';
const INDEX_SESSION_SEQUENCE = 'chat_messages_session_sequence_unique';
const INDEX_IDEMPOTENCY = 'chat_write_requests_idempotency_unique';

/**
 * @param {unknown} error
 * @returns {number | undefined}
 */
export function getMongoErrorCode(error) {
    if (!error || typeof error !== 'object') {
        return undefined;
    }
    const code = /** @type {{ code?: unknown }} */ (error).code;
    return typeof code === 'number' ? code : undefined;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTransactionUnsupportedError(error) {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const code = /** @type {{ code?: unknown }} */ (error).code;
    const message = 'message' in error && typeof error.message === 'string' ? error.message : String(error);
    if (code === 20 || code === 303) {
        return true;
    }
    return TRANSACTION_UNSUPPORTED_PATTERN.test(message);
}

/**
 * @param {unknown} error
 * @returns {Error}
 */
function translateDuplicateKeyError(error) {
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : String(error);
    const keyPattern = error && typeof error === 'object' && 'keyPattern' in error
        ? /** @type {Record<string, unknown>} */ (error).keyPattern
        : null;

    if (keyPattern && typeof keyPattern === 'object') {
        if ('idempotency_key' in keyPattern && 'chat_session_id' in keyPattern) {
            return new ChatDuplicateRequestError('Duplicate idempotency request key', { cause: /** @type {Error} */ (error) });
        }
        if ('sequence' in keyPattern && 'chat_session_id' in keyPattern) {
            return new ChatConflictError('Concurrent append sequence conflict', { cause: /** @type {Error} */ (error) });
        }
        if (
            'external_chat_id' in keyPattern
            && 'owner_handle' in keyPattern
            && 'scope' in keyPattern
            && 'scope_id' in keyPattern
        ) {
            return new ChatAlreadyExistsError('Chat already exists', { cause: /** @type {Error} */ (error) });
        }
    }

    if (new RegExp(INDEX_IDEMPOTENCY, 'i').test(message)) {
        return new ChatDuplicateRequestError('Duplicate idempotency request key', { cause: /** @type {Error} */ (error) });
    }
    if (new RegExp(INDEX_SESSION_SEQUENCE, 'i').test(message)) {
        return new ChatConflictError('Concurrent append sequence conflict', { cause: /** @type {Error} */ (error) });
    }
    if (new RegExp(INDEX_LOGICAL_IDENTITY, 'i').test(message)) {
        return new ChatAlreadyExistsError('Chat already exists', { cause: /** @type {Error} */ (error) });
    }

    return new ChatConflictError('Duplicate key conflict', { cause: /** @type {Error} */ (error) });
}

/**
 * @param {unknown} error
 * @param {object} [options]
 * @param {'create' | 'append' | 'saveSnapshot' | 'rename' | 'delete' | 'read' | 'search' | 'list' | 'info'} [options.operation]
 * @returns {Error}
 */
export function translateMongoError(error, options = {}) {
    if (error instanceof Error && (
        error instanceof ChatAlreadyExistsError
        || error instanceof ChatConflictError
        || error instanceof ChatDuplicateRequestError
        || error instanceof ChatNotFoundError
        || error instanceof ChatValidationError
        || error instanceof ChatStorageUnavailableError
    )) {
        return error;
    }

    const code = getMongoErrorCode(error);
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
        ? error.message
        : String(error);

    if (code === DUPLICATE_KEY_CODE) {
        return translateDuplicateKeyError(error);
    }

    if (/MongoServerSelectionError|MongoNetworkError|MongoTimeoutError/i.test(message)) {
        return new ChatStorageUnavailableError('Database connection is unavailable', { cause: /** @type {Error} */ (error) });
    }

    if (/does not support transactions/i.test(message)) {
        return new ChatStorageUnavailableError(message, { cause: /** @type {Error} */ (error) });
    }

    const operation = options.operation ?? 'read';
    return new ChatStorageUnavailableError(
        `MongoDB chat storage ${operation} failed`,
        { cause: /** @type {Error} */ (error) },
    );
}
