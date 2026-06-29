import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../chat-storage-errors.js';

const TRANSIENT_ERROR_CODES = new Set(['40001', '40P01']);
const CONNECTION_ERROR_CODES = new Set([
    '08000',
    '08001',
    '08003',
    '08004',
    '08006',
    '08007',
    '08P01',
    '57P01',
    '57P02',
    '57P03',
]);
const CONSTRAINT_MAP = Object.freeze({
    logicalIdentity: 'chat_sessions_logical_identity_unique',
    writeRequestKey: 'chat_write_requests_pkey',
    messageSequence: 'chat_messages_chat_sequence_unique',
});

/**
 * @param {unknown} error
 * @returns {string | undefined}
 */
export function getSqlState(error) {
    if (!error || typeof error !== 'object') {
        return undefined;
    }
    const code = /** @type {{ code?: unknown }} */ (error).code;
    return typeof code === 'string' ? code : undefined;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isTransientPgError(error) {
    const code = getSqlState(error);
    return !!code && TRANSIENT_ERROR_CODES.has(code);
}

/**
 * @param {unknown} error
 * @param {object} [options]
 * @param {'create' | 'append' | 'saveSnapshot' | 'rename' | 'delete' | 'read' | 'search' | 'list' | 'info'} [options.operation]
 * @returns {Error}
 */
export function translatePostgresError(error, options = {}) {
    if (error instanceof Error && (
        error.name.startsWith('Chat') || error.name === 'Error'
    ) && (
        error instanceof ChatAlreadyExistsError
        || error instanceof ChatConflictError
        || error instanceof ChatDuplicateRequestError
        || error instanceof ChatNotFoundError
        || error instanceof ChatValidationError
        || error instanceof ChatStorageUnavailableError
    )) {
        return error;
    }

    const code = getSqlState(error);
    const constraint = typeof /** @type {{ constraint?: unknown }} */ (error)?.constraint === 'string'
        ? /** @type {{ constraint: string }} */ (error).constraint
        : '';

    if (code === '23505') {
        if (constraint === CONSTRAINT_MAP.writeRequestKey) {
            return new ChatDuplicateRequestError('Duplicate idempotency request key', { cause: /** @type {Error} */ (error) });
        }
        if (constraint === CONSTRAINT_MAP.messageSequence) {
            return new ChatConflictError('Concurrent append sequence conflict', { cause: /** @type {Error} */ (error) });
        }
        if (constraint === CONSTRAINT_MAP.logicalIdentity) {
            return new ChatAlreadyExistsError('Chat already exists', { cause: /** @type {Error} */ (error) });
        }
        return new ChatAlreadyExistsError('Chat already exists', { cause: /** @type {Error} */ (error) });
    }

    if (code === '23502' || code === '23503' || code === '22P02' || code === '22001' || code === '23514') {
        return new ChatValidationError('Invalid chat reference or payload', { cause: /** @type {Error} */ (error) });
    }

    if (code === '57014') {
        return new ChatStorageUnavailableError('Database operation timed out', { cause: /** @type {Error} */ (error) });
    }

    if (code && (CONNECTION_ERROR_CODES.has(code) || code.startsWith('08'))) {
        return new ChatStorageUnavailableError('Database connection is unavailable', { cause: /** @type {Error} */ (error) });
    }

    const operation = options.operation ?? 'read';
    return new ChatStorageUnavailableError(
        `PostgreSQL chat storage ${operation} failed`,
        { cause: /** @type {Error} */ (error) },
    );
}

export { CONSTRAINT_MAP };
