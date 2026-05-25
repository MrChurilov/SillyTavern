/** @type {Map<string, Promise<void>>} */
const lockTails = new Map();

/**
 * @param {string} chatId External base64url chat id
 * @returns {string}
 */
export function getChatLockKey(chatId) {
    return `chat-write:${chatId}`;
}

/**
 * @param {string} characterId Safe PNG filename
 * @returns {string}
 */
export function getCharacterCreateChatLockKey(characterId) {
    return `character-chat-create:${characterId}`;
}

/**
 * Run `fn` exclusively for the given `lockKey`. Concurrent callers for the same key are queued.
 *
 * @template T
 * @param {string} lockKey
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withHeadlessLock(lockKey, fn) {
    const previous = lockTails.get(lockKey) ?? Promise.resolve();
    /** @type {() => void} */
    let release;
    const gate = new Promise((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => gate);
    lockTails.set(lockKey, tail);

    await previous;
    try {
        return await fn();
    } finally {
        release();
        if (lockTails.get(lockKey) === tail) {
            lockTails.delete(lockKey);
        }
    }
}
