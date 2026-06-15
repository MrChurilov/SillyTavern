import {
    ChatNotFoundError,
    ChatStorageError,
    ChatStorageUnavailableError,
} from '../chat-storage-errors.js';

/**
 * @param {unknown} error
 * @returns {error is NodeJS.ErrnoException}
 */
function isNodeError(error) {
    return Boolean(error && typeof error === 'object' && 'code' in error);
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isEnoentError(error) {
    return isNodeError(error) && error.code === 'ENOENT';
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
export function isUnavailableFsError(error) {
    if (!isNodeError(error)) {
        return false;
    }
    return ['EACCES', 'EPERM', 'EISDIR', 'ENOSPC', 'EIO', 'EROFS', 'EBADF'].includes(error.code ?? '');
}

/**
 * @param {unknown} error
 * @param {string} message
 * @param {{ notFoundMessage?: string }} [options]
 * @returns {never}
 */
export function translateFsError(error, message, options = {}) {
    if (error instanceof ChatStorageError) {
        throw error;
    }
    if (isEnoentError(error)) {
        throw new ChatNotFoundError(options.notFoundMessage ?? message, {
            cause: /** @type {Error} */ (error),
        });
    }
    if (isUnavailableFsError(error)) {
        throw new ChatStorageUnavailableError(message, {
            cause: /** @type {Error} */ (error),
        });
    }
    if (error instanceof Error) {
        throw new ChatStorageUnavailableError(message, { cause: error });
    }
    throw new ChatStorageUnavailableError(message);
}

/**
 * @template T
 * @param {() => T} operation
 * @param {string} message
 * @param {{ notFoundMessage?: string }} [options]
 * @returns {T}
 */
export function runFsSync(operation, message, options = {}) {
    try {
        return operation();
    } catch (error) {
        translateFsError(error, message, options);
    }
}

/**
 * @template T
 * @param {() => Promise<T>} operation
 * @param {string} message
 * @param {{ notFoundMessage?: string }} [options]
 * @returns {Promise<T>}
 */
export async function runFs(operation, message, options = {}) {
    try {
        return await operation();
    } catch (error) {
        translateFsError(error, message, options);
    }
}
