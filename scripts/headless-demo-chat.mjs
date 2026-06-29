#!/usr/bin/env node
/**
 * Headless API demo client: browse characters/chats, view messages, generate replies.
 * Server must already be running. Uses server env provider defaults.
 */

import readline from 'node:readline/promises';
import process, { stdin as input, stdout as output } from 'node:process';

const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';
const DEFAULT_MAX_TOKENS = 512;
const DEFAULT_TEMPERATURE = 0.9;
const DEFAULT_TOP_P = 0.9;

/**
 * @returns {boolean}
 */
function isStreamDebugEnv() {
    const value = process.env.HEADLESS_CONSOLE_DEBUG_STREAM?.trim().toLowerCase();
    return value === '1' || value === 'true' || value === 'yes';
}

/**
 * @param {string[]} argv
 * @returns {boolean}
 */
function wantsHelp(argv) {
    return argv.includes('--help') || argv.includes('-h');
}

/**
 * @param {string[]} argv
 * @returns {boolean}
 */
function wantsListOnly(argv) {
    return argv.includes('--list-only');
}

function printCliUsage() {
    console.log('headless-demo-chat - interactive console client for the headless API');
    console.log('');
    console.log('Usage: node scripts/headless-demo-chat.mjs [options]');
    console.log('');
    console.log('Options:');
    console.log('  --base-url <url>');
    console.log('  --max-tokens <n>');
    console.log('  --temperature <n>');
    console.log('  --top-p <n>');
    console.log('  --no-stream');
    console.log('  --stream-debug');
    console.log('  Env: HEADLESS_CONSOLE_DEBUG_STREAM=1');
    console.log('  --list-only');
    console.log('  --help, -h');
    console.log('');
    console.log('Chat commands:');
    console.log('  /help');
    console.log('  /exit');
    console.log('  /reload');
    console.log('  /chats');
    console.log('  /chars');
}

/**
 * @param {string[]} argv
 * @returns {{
 *   baseUrl: string,
 *   maxTokens: number,
 *   temperature: number,
 *   topP: number,
 *   stream: boolean,
 *   streamDebug: boolean,
 * }}
 */
function parseArgs(argv) {
    let baseUrl = DEFAULT_BASE_URL;
    let maxTokens = DEFAULT_MAX_TOKENS;
    let temperature = DEFAULT_TEMPERATURE;
    let topP = DEFAULT_TOP_P;
    let stream = true;
    let streamDebug = isStreamDebugEnv();

    for (let i = 2; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--base-url' && argv[i + 1]) {
            baseUrl = argv[++i];
        } else if (arg === '--max-tokens' && argv[i + 1]) {
            maxTokens = Number(argv[++i]);
        } else if (arg === '--temperature' && argv[i + 1]) {
            temperature = Number(argv[++i]);
        } else if (arg === '--top-p' && argv[i + 1]) {
            topP = Number(argv[++i]);
        } else if (arg === '--no-stream') {
            stream = false;
        } else if (arg === '--stream-debug') {
            streamDebug = true;
        }
    }

    if (!Number.isFinite(maxTokens) || maxTokens < 1) {
        throw new Error('--max-tokens must be a positive number');
    }
    if (!Number.isFinite(temperature)) {
        throw new Error('--temperature must be a number');
    }
    if (!Number.isFinite(topP)) {
        throw new Error('--top-p must be a number');
    }

    return {
        baseUrl: baseUrl.replace(/\/$/, ''),
        maxTokens,
        temperature,
        topP,
        stream,
        streamDebug,
    };
}

/**
 * @param {string} text
 * @returns {string}
 */
function normalizeSseText(text) {
    return text.replace(/\r\n/g, '\n');
}

/**
 * @param {string} block
 * @returns {{ event: string, data: object } | null}
 */
function parseSseEventBlock(block) {
    const trimmed = block.trim();
    if (!trimmed) {
        return null;
    }

    const lines = trimmed.split('\n');
    let event = 'message';
    const dataLines = [];

    for (const line of lines) {
        if (line.startsWith('event:')) {
            event = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
        }
    }

    if (dataLines.length === 0) {
        return null;
    }

    try {
        const data = JSON.parse(dataLines.join('\n'));
        return { event, data };
    } catch {
        return null;
    }
}

/**
 * @param {string} buffer Normalized SSE text (may end with a partial event)
 * @returns {{ events: { event: string, data: object }[], rest: string }}
 */
function extractSseEvents(buffer) {
    const parts = buffer.split('\n\n');
    const rest = parts.pop() ?? '';
    const events = [];

    for (const part of parts) {
        const parsed = parseSseEventBlock(part);
        if (parsed) {
            events.push(parsed);
        }
    }

    return { events, rest };
}

/**
 * @param {Response} response
 * @param {string} path
 * @returns {Promise<string>}
 */
async function formatHttpError(response, path) {
    const text = await response.text();
    try {
        const body = JSON.parse(text);
        return `POST ${path}: ${formatApiError(body)} (${response.status})`;
    } catch {
        const preview = text.trim().slice(0, 200);
        if (preview) {
            return `POST ${path}: ${preview} (${response.status})`;
        }
        return `POST ${path}: HTTP ${response.status}`;
    }
}

/**
 * @param {string} chatId
 * @param {string} [suffix]
 * @returns {string}
 */
function chatApiPath(chatId, suffix = '') {
    return `/api/headless/chats/${encodePathSegment(chatId)}${suffix}`;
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
 * @param {boolean} stream
 */
async function printStartupStatus(baseUrl, stream) {
    await printHeadlessAndProviderStatus(baseUrl);
    console.log(`Generation: ${stream ? 'streaming' : 'non-streaming'}`);
    console.log('');
}

/**
 * @param {string} baseUrl
 */
async function printHeadlessAndProviderStatus(baseUrl) {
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
 * @param {string} baseUrl
 */
async function runListOnly(baseUrl) {
    await printHeadlessAndProviderStatus(baseUrl);

    const data = await apiGet(baseUrl, '/api/headless/characters');
    const characters = Array.isArray(data.characters) ? data.characters : [];

    if (characters.length === 0) {
        console.log('No characters found.');
        return;
    }

    console.log('Characters:');
    for (let i = 0; i < characters.length; i++) {
        const c = characters[i];
        const name = c.name || '(unnamed)';
        const id = c.id || c.avatar || '';
        console.log(`${i + 1}) ${name} [${id}]`);

        if (!id) {
            console.log('   warning: character has no id; skipping chats');
            continue;
        }

        const encodedId = encodePathSegment(id);
        try {
            const chatData = await apiGet(baseUrl, `/api/headless/characters/${encodedId}/chats`);
            const chats = Array.isArray(chatData.chats) ? chatData.chats : [];
            const titles = chats.slice(0, 3).map((chat) => chat.title ?? '(untitled)');
            const titleSuffix = titles.length > 0 ? `: ${titles.join('; ')}` : '';
            console.log(`   chats: ${chats.length}${titleSuffix}`);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.log(`   warning: could not list chats for ${name}: ${msg}`);
        }
    }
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
    const data = await apiGet(baseUrl, chatApiPath(chatId));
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

/**
 * @param {boolean} stream
 */
function printHelp(stream) {
    console.log('');
    console.log('Commands: /help, /exit, /reload, /chats, /chars');
    console.log('');
    if (stream) {
        console.log('Normal text sends streaming generation by default (POST /generate-stream).');
        console.log('Use --no-stream to use non-streaming generation (POST /generate).');
    } else {
        console.log('Normal text sends non-streaming generation (POST /generate).');
        console.log('Restart without --no-stream for streaming generation by default.');
    }
    console.log('');
}

/**
 * @param {string} baseUrl
 * @param {string} chatId
 * @param {string} message
 * @param {{ temperature: number, top_p: number, max_tokens: number }} settings
 * @returns {Promise<{ ok: true, body: object } | { ok: false, error: string }>}
 */
async function generateReply(baseUrl, chatId, message, settings) {
    const path = chatApiPath(chatId, '/generate');
    try {
        const body = await apiPost(baseUrl, path, { message, settings });
        return { ok: true, body };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: msg };
    }
}

/**
 * @param {string} baseUrl
 * @param {string} chatId
 * @param {string} message
 * @param {{ temperature: number, top_p: number, max_tokens: number }} settings
 * @param {(content: string) => void} onToken
 * @param {{ debug?: boolean }} [options]
 * @returns {Promise<{ ok: true, done: object, stats?: object } | { ok: false, error: string, status?: number, stats?: object }>}
 */
async function generateReplyStream(baseUrl, chatId, message, settings, onToken, options = {}) {
    const path = chatApiPath(chatId, '/generate-stream');
    const url = `${baseUrl}${path}`;
    const debug = Boolean(options.debug);
    const stats = {
        endpoint: path,
        contentType: null,
        streamingMode: 'sse',
        chunkCount: 0,
        tokenEventCount: 0,
        firstChunkMs: null,
        totalMs: null,
        completionReason: null,
    };
    const startedAt = Date.now();

    let response;
    try {
        response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify({ message, settings }),
        });
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, error: `POST ${path}: ${msg}`, stats: debug ? stats : undefined };
    }

    stats.contentType = response.headers.get('content-type');

    if (!response.ok) {
        const error = await formatHttpError(response, path);
        return {
            ok: false,
            error,
            status: response.status,
            stats: debug ? stats : undefined,
        };
    }

    if (!response.body) {
        return {
            ok: false,
            error: `POST ${path}: empty response body`,
            stats: debug ? stats : undefined,
        };
    }

    if (debug) {
        console.error(`[stream-debug] endpoint: POST ${path}`);
        console.error(`[stream-debug] content-type: ${stats.contentType ?? '(none)'}`);
        console.error('[stream-debug] streaming mode: sse (event: token|done|error)');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    /**
     * @param {{ event: string, data: object }} parsed
     * @returns {{ ok: true, done: object, stats?: object } | { ok: false, error: string, stats?: object } | null}
     */
    const handleParsedEvent = (parsed) => {
        const { event, data } = parsed;

        if (event === 'token') {
            if (data && typeof data.content === 'string') {
                stats.tokenEventCount += 1;
                if (stats.firstChunkMs === null) {
                    stats.firstChunkMs = Date.now() - startedAt;
                }
                onToken(data.content);
            }
            return null;
        }
        if (event === 'error') {
            stats.completionReason = 'error';
            stats.totalMs = Date.now() - startedAt;
            return {
                ok: false,
                error: formatApiError(data),
                stats: debug ? stats : undefined,
            };
        }
        if (event === 'done') {
            stats.completionReason = 'done';
            stats.totalMs = Date.now() - startedAt;
            return {
                ok: true,
                done: data,
                stats: debug ? stats : undefined,
            };
        }
        return null;
    };

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                break;
            }

            stats.chunkCount += 1;

            buffer += decoder.decode(value, { stream: true });
            buffer = normalizeSseText(buffer);

            const { events, rest } = extractSseEvents(buffer);
            buffer = rest;

            for (const parsed of events) {
                const outcome = handleParsedEvent(parsed);
                if (outcome) {
                    return outcome;
                }
            }
        }

        buffer += decoder.decode();
        buffer = normalizeSseText(buffer);

        const { events, rest } = extractSseEvents(buffer);
        for (const parsed of events) {
            const outcome = handleParsedEvent(parsed);
            if (outcome) {
                return outcome;
            }
        }

        const trailing = parseSseEventBlock(rest);
        if (trailing) {
            const outcome = handleParsedEvent(trailing);
            if (outcome) {
                return outcome;
            }
        }

        stats.completionReason = 'ended_without_done';
        stats.totalMs = Date.now() - startedAt;
        return {
            ok: false,
            error: 'Stream ended without done event',
            stats: debug ? stats : undefined,
        };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        stats.completionReason = 'exception';
        stats.totalMs = Date.now() - startedAt;
        return {
            ok: false,
            error: msg,
            stats: debug ? stats : undefined,
        };
    }
}

/**
 * @param {object} stats
 */
function printStreamDebugStats(stats) {
    console.error(`[stream-debug] http chunks read: ${stats.chunkCount}`);
    console.error(`[stream-debug] token events: ${stats.tokenEventCount}`);
    console.error(`[stream-debug] first token after: ${stats.firstChunkMs ?? 'n/a'} ms`);
    console.error(`[stream-debug] total time: ${stats.totalMs ?? 'n/a'} ms`);
    console.error(`[stream-debug] completion: ${stats.completionReason ?? 'n/a'}`);
}

/**
 * @param {{ maxTokens: number, temperature: number, topP: number }} genOptions
 * @returns {{ temperature: number, top_p: number, max_tokens: number }}
 */
function buildGenerationSettings(genOptions) {
    return {
        temperature: genOptions.temperature,
        top_p: genOptions.topP,
        max_tokens: genOptions.maxTokens,
    };
}

/**
 * @param {import('node:readline/promises').Interface} rl
 * @param {string} baseUrl
 * @param {{ id: string, name: string }} character
 * @param {string} chatId
 * @param {{ maxTokens: number, temperature: number, topP: number, stream: boolean, streamDebug: boolean }} genOptions
 * @returns {Promise<'exit' | 'chars' | 'chats'>}
 */
async function chatLoop(rl, baseUrl, character, chatId, genOptions) {
    let chat = await loadChat(baseUrl, chatId);
    const label = character.name || 'Assistant';
    renderChat(chat, label);

    while (true) {
        const line = (await rl.question('You > ')).trim();

        if (line === '') {
            continue;
        }

        const lower = line.toLowerCase();

        if (lower === '/help') {
            printHelp(genOptions.stream);
            continue;
        }
        if (lower === '/exit') {
            return 'exit';
        }
        if (lower === '/reload') {
            chat = await loadChat(baseUrl, chatId);
            renderChat(chat, label);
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

        const settings = buildGenerationSettings(genOptions);

        if (genOptions.stream) {
            rl.pause();
            process.stdout.write(`${label}: `);

            const result = await generateReplyStream(
                baseUrl,
                chatId,
                line,
                settings,
                (token) => {
                    process.stdout.write(token);
                },
                { debug: genOptions.streamDebug },
            );

            process.stdout.write('\n\n');
            rl.resume();

            if (genOptions.streamDebug && result.stats) {
                printStreamDebugStats(result.stats);
            }

            if (!result.ok) {
                if (result.status) {
                    console.log(`Generation failed (HTTP ${result.status}): ${result.error}`);
                } else {
                    console.log(result.error);
                }
                continue;
            }

            if (result.done?.chat) {
                chat = result.done.chat;
            }
            continue;
        }

        console.log(`${label} is thinking...`);
        const result = await generateReply(baseUrl, chatId, line, settings);

        if (!result.ok) {
            console.log(result.error);
            continue;
        }

        const content = result.body.assistantMessage?.content ?? '';
        console.log(`${label}: ${content}`);
        console.log('');

        if (result.body.chat) {
            chat = result.body.chat;
        }
    }
}

async function main() {
    if (wantsHelp(process.argv)) {
        printCliUsage();
        return;
    }

    const args = parseArgs(process.argv);

    if (wantsListOnly(process.argv)) {
        await runListOnly(args.baseUrl);
        return;
    }

    const rl = readline.createInterface({ input, output });

    try {
        await printStartupStatus(args.baseUrl, args.stream);

        characterLoop: while (true) {
            const character = await pickCharacter(rl, args.baseUrl);
            if (!character) {
                break;
            }

            chatPickerLoop: while (true) {
                const chatId = await pickChat(rl, args.baseUrl, character);
                if (!chatId) {
                    break characterLoop;
                }

                let action = await chatLoop(rl, args.baseUrl, character, chatId, {
                    maxTokens: args.maxTokens,
                    temperature: args.temperature,
                    topP: args.topP,
                    stream: args.stream,
                    streamDebug: args.streamDebug,
                });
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
