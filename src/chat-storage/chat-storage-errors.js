/**
 * Base class for chat storage errors.
 */
export class ChatStorageError extends Error {
    /**
     * @param {string} message
     * @param {object} [options]
     * @param {Error} [options.cause]
     */
    constructor(message, options = {}) {
        super(message, options);
        this.name = this.constructor.name;
    }
}

/** Chat does not exist in the provider. */
export class ChatNotFoundError extends ChatStorageError {}

/** Optimistic concurrency or integrity conflict. */
export class ChatConflictError extends ChatStorageError {}

/** Create attempted when chat already exists. */
export class ChatAlreadyExistsError extends ChatStorageError {}

/** Provider or storage backend is unavailable. */
export class ChatStorageUnavailableError extends ChatStorageError {}

/** Invalid chat reference or payload. */
export class ChatValidationError extends ChatStorageError {}

/** Duplicate idempotent request detected. */
export class ChatDuplicateRequestError extends ChatStorageError {}
