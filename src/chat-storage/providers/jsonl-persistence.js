import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import process from 'node:process';

import sanitize from 'sanitize-filename';
import _ from 'lodash';

import {
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../chat-storage-errors.js';
import {
    getConfigValue,
    tryParse,
    generateTimestamp,
    removeOldBackups,
    formatBytes,
    tryWriteFileSync,
    tryReadFileSync,
    readFirstLine,
} from '../../util.js';
import { runFs, translateFsError } from './jsonl-fs-errors.js';

const isBackupEnabled = !!getConfigValue('backups.chat.enabled', true, 'boolean');
const maxTotalChatBackups = Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number'));
const throttleInterval = Number(getConfigValue('backups.chat.throttleInterval', 10_000, 'number'));
export const checkIntegrityEnabled = !!getConfigValue('backups.chat.checkIntegrity', true, 'boolean');

export const CHAT_BACKUPS_PREFIX = 'chat_';

/**
 * @typedef {Object} ChatInfo
 * @property {string} [file_id]
 * @property {string} [file_name]
 * @property {string} [file_size]
 * @property {number} [chat_items]
 * @property {string} [mes]
 * @property {number|string} [last_mes]
 * @property {object} [chat_metadata]
 * @property {boolean} [match]
 */

/** @typedef {(textArray: string[]) => boolean} ChatMatchFunction */

/**
 * Integrity mismatch during JSONL save (legacy error type for HTTP routes).
 */
export class IntegrityMismatchError extends Error {
    constructor(...params) {
        super(...params);
        this.name = 'IntegrityMismatchError';
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, IntegrityMismatchError);
        }
        this.date = new Date();
    }
}

/**
 * @param {string} directory
 * @param {string} name
 * @param {string} data
 * @param {string} [backupPrefix]
 */
function backupChat(directory, name, data, backupPrefix = CHAT_BACKUPS_PREFIX) {
    try {
        if (!isBackupEnabled) { return; }
        if (!fs.existsSync(directory)) {
            console.error(`The chat couldn't be backed up because no directory exists at ${directory}!`);
        }
        name = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();

        const backupFile = path.join(directory, `${backupPrefix}${name}_${generateTimestamp()}.jsonl`);

        tryWriteFileSync(backupFile, data);
        removeOldBackups(directory, `${backupPrefix}${name}_`);
        if (isNaN(maxTotalChatBackups) || maxTotalChatBackups < 0) {
            return;
        }
        removeOldBackups(directory, backupPrefix, maxTotalChatBackups);
    } catch (err) {
        console.error(`Could not backup chat for ${name}`, err);
    }
}

/** @type {Map<string, import('lodash').DebouncedFunc<typeof backupChat>>} */
const backupFunctions = new Map();

/**
 * @param {string} handle
 * @returns {typeof backupChat}
 */
function getBackupFunction(handle) {
    if (!backupFunctions.has(handle)) {
        backupFunctions.set(handle, _.throttle(backupChat, throttleInterval, { leading: true, trailing: true }));
    }
    return backupFunctions.get(handle) || (() => { });
}

process.on('exit', () => {
    for (const func of backupFunctions.values()) {
        func.flush();
    }
});

/**
 * @param {string} filePath
 * @param {string} integritySlug
 * @returns {Promise<boolean>}
 */
export async function checkChatIntegrity(filePath, integritySlug) {
    try {
        await fs.promises.access(filePath);
    } catch (error) {
        if (isEnoentFromUtil(error)) {
            return true;
        }
        translateFsError(error, `Cannot check chat integrity for "${filePath}"`);
    }

    const firstLine = await readFirstLine(filePath);
    const jsonData = tryParse(firstLine);
    const chatIntegrity = jsonData?.chat_metadata?.integrity;

    if (!chatIntegrity) {
        console.debug(`File "${filePath}" does not have integrity metadata matching "${integritySlug}". The integrity validation has been skipped.`);
        return true;
    }

    return chatIntegrity === integritySlug;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isEnoentFromUtil(error) {
    return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

/**
 * @param {string} pathToFile
 * @param {object} [additionalData]
 * @param {boolean} [withMetadata]
 * @param {ChatMatchFunction | null} [matcher]
 * @returns {Promise<ChatInfo>}
 */
export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {
    const stats = await runFs(
        () => fs.promises.stat(pathToFile),
        `Cannot read chat info for "${pathToFile}"`,
    );

    const parsedPath = path.parse(pathToFile);
    const hasMatcher = (typeof matcher === 'function');

    const chatData = {
        match: false,
        file_id: parsedPath.name,
        file_name: parsedPath.base,
        file_size: formatBytes(stats.size),
        chat_items: 0,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
        ...additionalData,
    };

    if (stats.size === 0) {
        return chatData;
    }

    const fileStream = fs.createReadStream(pathToFile);
    const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
    });

    let lastLine;
    let itemCounter = 0;
    let hasAnyMatch = false;
    let matchBuffer = [];

    try {
        for await (const line of rl) {
            if (withMetadata && itemCounter === 0) {
                const jsonData = tryParse(line);
                if (jsonData && _.isObjectLike(jsonData.chat_metadata)) {
                    chatData.chat_metadata = jsonData.chat_metadata;
                }
            }
            if (hasMatcher && !hasAnyMatch && itemCounter > 0) {
                const jsonData = tryParse(line);
                if (jsonData) {
                    matchBuffer.push(jsonData.mes || '');
                    if (matcher(matchBuffer)) {
                        hasAnyMatch = true;
                        matchBuffer = [];
                    }
                }
            }
            itemCounter++;
            lastLine = line;
        }
    } catch (error) {
        translateFsError(error, `Cannot read chat info for "${pathToFile}"`);
    } finally {
        rl.close();
        fileStream.destroy();
    }

    if (!lastLine) {
        return chatData;
    }

    const jsonData = tryParse(lastLine);
    if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
        chatData.chat_items = (itemCounter - 1);
        chatData.mes = jsonData.mes || '[The message is empty]';
        chatData.last_mes = jsonData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
        chatData.match = hasMatcher ? hasAnyMatch : true;
        return chatData;
    }

    console.warn('Found an invalid or corrupted chat file:', pathToFile);
    return {};
}

/**
 * Read and parse only the JSONL header line (line 0).
 *
 * @param {string} filePath
 * @returns {Promise<object>}
 */
export async function readChatJsonlHeader(filePath) {
    const firstLine = await runFs(
        () => readFirstLine(filePath),
        `Cannot read chat header for "${filePath}"`,
        { notFoundMessage: `Chat not found: ${path.basename(filePath, '.jsonl')}` },
    );

    if (!firstLine.trim()) {
        throw new ChatValidationError(`Chat header is missing or empty: ${path.basename(filePath)}`);
    }

    const parsed = tryParse(firstLine);
    if (!parsed || typeof parsed !== 'object') {
        throw new ChatValidationError(`Chat header is malformed: ${path.basename(filePath)}`);
    }

    return parsed;
}

/**
 * Read and parse a JSONL chat file with normalized storage errors.
 *
 * @param {string} chatFilePath
 * @returns {Promise<object[]>}
 */
export async function readChatJsonl(chatFilePath) {
    const content = await runFs(
        () => fs.promises.readFile(chatFilePath, 'utf8'),
        `Cannot read chat file "${chatFilePath}"`,
        { notFoundMessage: `Chat not found: ${path.basename(chatFilePath, '.jsonl')}` },
    );

    if (content.length === 0) {
        throw new ChatStorageUnavailableError(`Chat file is empty: ${chatFilePath}`);
    }

    const lines = content.split('\n');
    const chatData = lines.map(line => tryParse(line)).filter(x => x);

    if (chatData.length === 0) {
        throw new ChatStorageUnavailableError(`Chat file is unreadable: ${chatFilePath}`);
    }

    return chatData;
}

/**
 * Legacy synchronous read used by unmigrated endpoints. Does not throw.
 *
 * @param {string} chatFilePath
 * @returns {object[]}
 */
export function getChatData(chatFilePath) {
    let chatData = [];

    const chatJSON = tryReadFileSync(chatFilePath) ?? '';
    if (chatJSON.length > 0) {
        const lines = chatJSON.split('\n');
        chatData = lines.map(line => tryParse(line)).filter(x => x);
    } else {
        console.warn(`File not found: ${chatFilePath}. The chat does not exist or is empty.`);
    }

    return chatData;
}

/**
 * @param {object[]} chatData
 * @returns {string}
 */
export function serializeChatJsonl(chatData) {
    return chatData?.map(m => JSON.stringify(m)).join('\n');
}

/**
 * @param {object[]} chatData
 * @param {string} filePath
 * @param {boolean} skipIntegrityCheck
 * @param {string} handle
 * @param {string} cardName
 * @param {string} backupDirectory
 */
export async function trySaveChat(chatData, filePath, skipIntegrityCheck = false, handle, cardName, backupDirectory) {
    const jsonlData = serializeChatJsonl(chatData);

    const doIntegrityCheck = (checkIntegrityEnabled && !skipIntegrityCheck);
    const chatIntegritySlug = doIntegrityCheck ? chatData?.[0]?.chat_metadata?.integrity : undefined;

    if (chatIntegritySlug && !await checkChatIntegrity(filePath, chatIntegritySlug)) {
        throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". The expected integrity slug was "${chatIntegritySlug}".`);
    }
    tryWriteFileSync(filePath, jsonlData);
    getBackupFunction(handle)(backupDirectory, cardName, jsonlData);
}

/**
 * @param {object[]} legacyChatArray
 * @returns {{ header: object, messages: object[], integrityToken: string | undefined, version: null }}
 */
export function legacyArrayToParts(legacyChatArray) {
    const [header = { chat_metadata: {}, user_name: 'unused', character_name: 'unused' }, ...messages] = legacyChatArray;
    return {
        header,
        messages,
        integrityToken: header?.chat_metadata?.integrity,
        version: null,
    };
}

/**
 * @param {{ header: object, messages: object[] }} parts
 * @returns {object[]}
 */
export function partsToLegacyArray({ header, messages }) {
    return [header, ...messages];
}
