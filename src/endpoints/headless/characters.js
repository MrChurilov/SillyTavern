import fs from 'node:fs';
import path from 'node:path';

import { processCharacter } from '../characters.js';

/**
 * @param {string} characterId Raw character id from the URL (may be encoded)
 * @returns {string | null} Decoded PNG filename, or null if invalid
 */
export function assertSafeCharacterId(characterId) {
    if (typeof characterId !== 'string' || characterId.length === 0) {
        return null;
    }

    let decoded;
    try {
        decoded = decodeURIComponent(characterId);
    } catch {
        return null;
    }

    if (decoded.includes('/') || decoded.includes('\\')) {
        return null;
    }

    if (!decoded.endsWith('.png')) {
        return null;
    }

    if (decoded === '.' || decoded === '..') {
        return null;
    }

    const basename = path.basename(decoded);
    if (basename !== decoded || basename === '.' || basename === '..') {
        return null;
    }

    return decoded;
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @param {string} characterId Safe PNG filename (from assertSafeCharacterId)
 * @returns {Promise<object | null>} Normalized character, or null if not found
 */
export async function getHeadlessCharacter(directories, characterId) {
    const resolvedCharacters = path.resolve(directories.characters);
    const filePath = path.resolve(directories.characters, characterId);

    if (!filePath.startsWith(resolvedCharacters + path.sep)) {
        return null;
    }

    if (!fs.existsSync(filePath)) {
        return null;
    }

    const data = await processCharacter(characterId, directories, { shallow: false });
    if (!data?.name) {
        return null;
    }

    return normalizeHeadlessCharacter(data);
}

/**
 * @param {object} character Full character from processCharacter
 * @returns {object} Normalized headless character
 */
export function normalizeHeadlessCharacter(character) {
    const id = character.avatar ?? '';
    return {
        id,
        name: character.name ?? '',
        avatar: character.avatar ?? id,
        description: character.description ?? '',
        personality: character.personality ?? '',
        scenario: character.scenario ?? '',
        first_mes: character.first_mes ?? '',
        mes_example: character.mes_example ?? '',
        tags: Array.isArray(character.tags) ? character.tags : [],
    };
}

/**
 * @param {import('../../users.js').UserDirectoryList} directories
 * @returns {Promise<object[]>}
 */
export async function listHeadlessCharacters(directories) {
    const files = fs.readdirSync(directories.characters);
    const pngFiles = files.filter(file => file.endsWith('.png'));
    const processingPromises = pngFiles.map(file => processCharacter(file, directories, { shallow: false }));
    const data = (await Promise.all(processingPromises)).filter(c => c.name);
    return data.map(normalizeHeadlessCharacter);
}
