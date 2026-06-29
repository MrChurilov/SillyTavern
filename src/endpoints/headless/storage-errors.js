import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../../chat-storage/chat-storage-errors.js';

/**
 * @typedef {'invalid_chat_id' | 'character_not_found' | 'chat_not_found' | 'invalid_message'} HeadlessStorageResultCode
 */

/**
 * Map a storage-layer error to a headless orchestration result code, or rethrow.
 *
 * @param {unknown} error
 * @param {{ invalidAs?: HeadlessStorageResultCode }} [options]
 * @returns {HeadlessStorageResultCode}
 */
export function headlessStorageResultFromError(error, options = {}) {
    if (error instanceof ChatNotFoundError) {
        return 'chat_not_found';
    }
    if (error instanceof ChatValidationError) {
        return options.invalidAs ?? 'invalid_chat_id';
    }
    throw error;
}

/**
 * HTTP status for storage failures surfaced by headless routes.
 *
 * @param {unknown} error
 * @returns {number}
 */
export function headlessStorageHttpStatus(error) {
    if (error instanceof ChatValidationError) {
        return 400;
    }
    if (error instanceof ChatNotFoundError) {
        return 404;
    }
    if (error instanceof ChatAlreadyExistsError) {
        return 409;
    }
    if (error instanceof ChatConflictError) {
        return 409;
    }
    if (error instanceof ChatDuplicateRequestError) {
        return 409;
    }
    if (error instanceof ChatStorageUnavailableError) {
        return 503;
    }
    return 500;
}

/**
 * Log unexpected headless storage errors without exposing backend details.
 *
 * @param {string} route
 * @param {unknown} error
 * @param {{ chatId?: string, characterId?: string }} [context]
 */
export function logHeadlessStorageError(route, error, context = {}) {
    const parts = [route];
    if (context.chatId) {
        parts.push(`chatId=${context.chatId}`);
    }
    if (context.characterId) {
        parts.push(`characterId=${context.characterId}`);
    }
    console.error(parts.join(' '), error);
}
