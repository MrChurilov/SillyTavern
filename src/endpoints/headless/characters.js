import fs from 'node:fs';

import { processCharacter } from '../characters.js';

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
