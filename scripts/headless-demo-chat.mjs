#!/usr/bin/env node
/**
 * Headless API demo client (Phase 1): browse characters/chats and view messages.
 * No generation. Server must already be running.
 */

import readline from 'node:readline/promises';
import process, { stdin as input, stdout as output } from 'node:process';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';

/**
 * @param {string[]} argv
 * @returns {string}
 */
function parseBaseUrl(argv) {
    let baseUrl = DEFAULT_BASE_URL;
    for (let i = 2; i < argv.length; i++) {
        if (argv[i] === '--base-url' && argv[i + 1]) {
            baseUrl = argv[++i];
        }
    }
    return baseUrl.replace(/\/$/, '');
}

/**
 * @param {string} segment
 * @returns {string}
 */
function encodePathSegment(segment) {
    return encodeURIComponent(segment);
}

/**
 * @param {unknown} body
 * @returns {string}
 */
function formatApiError(body) {
    if (body && typeof body === 'object' && typeof body.error === 'string') {
        return body.error;
    }
    return 'Request failed';
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @returns {Promise<object>}
 */
async function apiGet(baseUrl, path) {
    const url = `${baseUrl}${path}`;
    let response;
    try {
        response = await fetch(url);
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`GET ${path}: ${msg}`);
    }

    let body;
    try {
        body = await response.json();
    } catch {
        throw new Error(`GET ${path}: invalid JSON (${response.status})`);
    }

    if (!response.ok) {
        throw new Error(`GET ${path}: ${formatApiError(body)} (${response.status})`);
    }
    if (body?.ok !== true) {
        throw new Error(`GET ${path}: ${formatApiError(body)}`);
    }

    return body;
}

/**
 * @param {string} baseUrl
 * @param {string} path
 * @param {object} payload
 * @returns {Promise<object>}
 */
async function apiPost(baseUrl, path, payload) {
    const url = `${baseUrl}${path}`;
    let response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(payload),
        });
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`POST ${path}: ${msg}`);
    }

    let body;
    try {
        body = await response.json();
    } catch {
        throw new Error(`POST ${path}: invalid JSON (${response.status})`);
    }

    if (!response.ok) {
        throw new Error(`POST ${path}: ${formatApiError(body)} (${response.status})`);
    }
    if (body?.ok !== true) {
        throw new Error(`POST ${path}: ${formatApiError(body)}`);
    }

    return body;
}

/**
 * @param {string} baseUrl
 */
async function printStartupStatus(baseUrl) {
    const health = await apiGet(baseUrl, '/api/headless/health');
    const providerStatus = await apiGet(baseUrl, '/api/headless/provider/status');

    if (health.mode === 'headless') {
        console.log('Headless: ok');
    } else {
        console.log(`Headless: ok (mode: ${health.mode ?? 'unknown'})`);
    }

    const configured = Boolean(providerStatus.configured);
    console.log(`Provider: configured ${configured}`);
    const provider = providerStatus.provider;
    if (provider && typeof provider === 'object') {
        if (provider.model) {
            console.log(`  model: ${provider.model}`);
        }
        if (provider.baseUrl) {
            console.log(`  baseUrl: ${provider.baseUrl}`);
        }
    }
    console.log('');
}

/**
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} prompt
 * @param {number} min
 * @param {number} max
 * @returns {Promise<number | null>} null if user chose to exit
 */
async function askNumberInRange(rl, prompt, min, max) {
    while (true) {
        const raw = (await rl.question(prompt)).trim();
        const lower = raw.toLowerCase();
        if (lower === 'q' || lower === '/exit') {
            return null;
        }
        if (raw === '') {
            console.log('Enter a number or q to exit.');
            continue;
        }
        const n = Number(raw);
        if (Number.isInteger(n) && n >= min && n <= max) {
            return n;
        }
        console.log(`Invalid choice. Enter a number from ${min} to ${max}, or q to exit.`);
    }
}

/**
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} baseUrl
 * @returns {Promise<{ id: string, name: string } | null>}
 */
async function pickCharacter(rl, baseUrl) {
    const data = await apiGet(baseUrl, '/api/headless/characters');
    const characters = Array.isArray(data.characters) ? data.characters : [];

    if (characters.length === 0) {
        console.log('No characters found.');
        return null;
    }

    console.log('');
    for (let i = 0; i < characters.length; i++) {
        const c = characters[i];
        const name = c.name || '(unnamed)';
        const id = c.id || c.avatar || '';
        console.log(`${i + 1}) ${name} [${id}]`);
    }
    console.log('');

    const choice = await askNumberInRange(rl, 'Choose character number: ', 1, characters.length);
    if (choice === null) {
        return null;
    }

    const selected = characters[choice - 1];
    const id = selected.id || selected.avatar;
    if (!id) {
        throw new Error('Selected character has no id');
    }

    return {
        id,
        name: selected.name || id,
    };
}

/**
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} baseUrl
 * @param {{ id: string, name: string }} character
 * @returns {Promise<string | null>} chat id, or null to exit
 */
async function pickChat(rl, baseUrl, character) {
    const encodedId = encodePathSegment(character.id);
    const data = await apiGet(baseUrl, `/api/headless/characters/${encodedId}/chats`);
    const chats = Array.isArray(data.chats) ? data.chats : [];

    console.log('');
    console.log('0) Create new chat');
    for (let i = 0; i < chats.length; i++) {
        const chat = chats[i];
        const title = chat.title ?? '(untitled)';
        const count = chat.messageCount ?? 0;
        const modified = chat.lastModified ?? '';
        console.log(`${i + 1}) ${title} - ${count} messages - ${modified}`);
    }
    console.log('');

    const choice = await askNumberInRange(rl, 'Choose chat number: ', 0, chats.length);
    if (choice === null) {
        return null;
    }

    if (choice === 0) {
        const created = await apiPost(baseUrl, `/api/headless/characters/${encodedId}/chats`, {
            title: 'Demo chat',
        });
        if (!created.chat?.id) {
            throw new Error('Create chat response missing chat.id');
        }
        console.log(`Created chat: ${created.chat.id}`);
        return created.chat.id;
    }

    const selected = chats[choice - 1];
    if (!selected?.id) {
        throw new Error('Selected chat has no id');
    }
    return selected.id;
}

/**
 * @param {string} baseUrl
 * @param {string} chatId
 * @returns {Promise<object>}
 */
async function loadChat(baseUrl, chatId) {
    const encodedChatId = encodePathSegment(chatId);
    const data = await apiGet(baseUrl, `/api/headless/chats/${encodedChatId}`);
    if (!data.chat) {
        throw new Error('Chat response missing chat object');
    }
    return data.chat;
}

/**
 * @param {object} chat
 * @param {string} characterName
 */
function renderChat(chat, characterName) {
    const messages = Array.isArray(chat.messages) ? chat.messages : [];
    const label = characterName || 'Assistant';

    console.log('');
    console.log('--- Chat ---');

    for (const message of messages) {
        if (!message || message.role === 'system') {
            continue;
        }
        const content = message.content ?? '';
        if (message.role === 'user') {
            console.log(`You: ${content}`);
        } else if (message.role === 'assistant') {
            console.log(`${label}: ${content}`);
        }
        console.log('');
    }

    console.log('--- End ---');
    console.log('');
}

function printHelp() {
    console.log('');
    console.log('Commands:');
    console.log('  /help   - show commands');
    console.log('  /exit   - exit');
    console.log('  /reload - reload current chat');
    console.log('  /chats  - choose another chat');
    console.log('  /chars  - choose another character');
    console.log('');
}

/**
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} baseUrl
 * @param {{ id: string, name: string }} character
 * @param {string} chatId
 * @returns {Promise<'exit' | 'chars' | 'chats'>}
 */
async function chatLoop(rl, baseUrl, character, chatId) {
    let chat = await loadChat(baseUrl, chatId);
    renderChat(chat, character.name);

    while (true) {
        const line = (await rl.question('You > ')).trim();

        if (line === '') {
            continue;
        }

        const lower = line.toLowerCase();

        if (lower === '/help') {
            printHelp();
            continue;
        }
        if (lower === '/exit') {
            return 'exit';
        }
        if (lower === '/reload') {
            chat = await loadChat(baseUrl, chatId);
            renderChat(chat, character.name);
            continue;
        }
        if (lower === '/chats') {
            return 'chats';
        }
        if (lower === '/chars') {
            return 'chars';
        }
        if (line.startsWith('/')) {
            console.log('Unknown command. Use /help.');
            continue;
        }

        console.log('Generation is not implemented in Demo Phase 1. Use /help.');
    }
}

async function main() {
    const baseUrl = parseBaseUrl(process.argv);

    const rl = readline.createInterface({ input, output });

    try {
        await printStartupStatus(baseUrl);

        characterLoop: while (true) {
            const character = await pickCharacter(rl, baseUrl);
            if (!character) {
                break;
            }

            chatPickerLoop: while (true) {
                const chatId = await pickChat(rl, baseUrl, character);
                if (!chatId) {
                    break characterLoop;
                }

                let action = await chatLoop(rl, baseUrl, character, chatId);
                if (action === 'exit') {
                    break characterLoop;
                }
                if (action === 'chars') {
                    continue characterLoop;
                }
                if (action === 'chats') {
                    continue chatPickerLoop;
                }
            }
        }
    } finally {
        rl.close();
    }
}

main().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(msg);
    process.exit(1);
});
