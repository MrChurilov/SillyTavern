import { ChatNotFoundError } from './chat-storage-errors.js';
import { snapshotToLegacyChatArray } from './chat-store.js';

/**
 * HTTP status for group chat read routes.
 * Missing chats return 200 with an empty array; storage failures return 500.
 *
 * @param {unknown} error
 * @returns {number}
 */
export function groupChatReadStatusCode(error) {
    if (error instanceof ChatNotFoundError) {
        return 200;
    }
    return 500;
}

/**
 * Load a group chat through the active store and map to legacy HTTP response shape.
 * Only `ChatNotFoundError` is converted to an empty array; all other errors propagate.
 *
 * @param {import('./chat-store.js').ChatRef} ref
 * @param {() => import('./chat-store.js').ChatStore} getStore
 * @returns {Promise<object[]>}
 */
export async function loadGroupChatLegacyResponse(ref, getStore) {
    try {
        const snapshot = await getStore().getChat(ref);
        return snapshotToLegacyChatArray(snapshot);
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            return [];
        }
        throw error;
    }
}
