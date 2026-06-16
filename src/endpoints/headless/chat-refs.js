import path from 'node:path';

import { createCharacterChatRef, createChatScopeRef } from '../../chat-storage/chat-store.js';

/**
 * @param {string} handle
 * @param {string} characterId Safe PNG filename
 * @param {string} chatFile Chat filename with `.jsonl` extension
 * @returns {import('../../chat-storage/chat-store.js').ChatRef}
 */
export function buildHeadlessCharacterChatRef(handle, characterId, chatFile) {
    const scopeId = path.parse(characterId).name;
    const chatId = path.parse(chatFile).name;
    return createCharacterChatRef(handle, scopeId, chatId);
}

/**
 * Scope ref for listing chats under a character (chatId is unused by listChats).
 *
 * @param {string} handle
 * @param {string} characterId Safe PNG filename
 * @returns {import('../../chat-storage/chat-store.js').ChatRef}
 */
export function buildHeadlessCharacterScopeRef(handle, characterId) {
    const scopeId = path.parse(characterId).name;
    return createChatScopeRef(handle, 'character', scopeId);
}
