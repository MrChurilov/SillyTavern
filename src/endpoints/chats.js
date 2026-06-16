import fs from 'node:fs';
import path from 'node:path';

import express from 'express';
import sanitize from 'sanitize-filename';

import validateAvatarUrlMiddleware from '../middleware/validateFileName.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatNotFoundError,
    ChatValidationError,
    characterScopeIdFromAvatarUrl,
    mapChatRouteStatus,
    parseImportedJsonlSnapshot,
    resolveImportedJsonlSnapshot,
    parseImportJson,
    safeRemoveUpload,
    IntegrityMismatchError,
    getChatData,
    getChatInfo,
    CHAT_BACKUPS_PREFIX,
    trySaveChat,
} from '../chat-storage/index.js';
import {
    saveStandardChat,
    getStandardChat,
    renameStandardOrGroupChat,
    deleteStandardChat,
    exportChat,
    importCharacterSnapshot,
    importGroupSnapshot,
    getGroupChat,
    getGroupChatInfo,
    deleteGroupChat,
    saveGroupChat,
    searchChats,
} from './chats-service.js';
import {
    humanizedDateTime,
    tryParse,
    isPathUnderParent,
} from '../util.js';

export {
    CHAT_BACKUPS_PREFIX,
    getChatData,
    getChatInfo,
    IntegrityMismatchError,
    trySaveChat,
};

/**
 * Imports a chat from Ooba's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string} Chat data
 */
function importOobaChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const arr of jsonData.data_visible) {
        if (arr[0]) {
            const userMessage = {
                name: userName,
                is_user: true,
                send_date: new Date().toISOString(),
                mes: arr[0],
                extra: {},
            };
            chat.push(userMessage);
        }
        if (arr[1]) {
            const charMessage = {
                name: characterName,
                is_user: false,
                send_date: new Date().toISOString(),
                mes: arr[1],
                extra: {},
            };
            chat.push(charMessage);
        }
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from Agnai's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Chat data
 * @returns {string} Chat data
 */
function importAgnaiChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.messages) {
        const isUser = !!message.userId;
        chat.push({
            name: isUser ? userName : characterName,
            is_user: isUser,
            send_date: new Date().toISOString(),
            mes: message.msg,
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from CAI Tools format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string[]} Converted data
 */
function importCAIChat(userName, characterName, jsonData) {
    /**
     * Converts the chat data to suitable format.
     * @param {object} history Imported chat data
     * @returns {object[]} Converted chat data
     */
    function convert(history) {
        const starter = {
            chat_metadata: {},
            user_name: 'unused',
            character_name: 'unused',
        };

        const historyData = history.msgs.map((msg) => ({
            name: msg.src.is_human ? userName : characterName,
            is_user: msg.src.is_human,
            send_date: new Date().toISOString(),
            mes: msg.text,
            extra: {},
        }));

        return [starter, ...historyData];
    }

    const newChats = (jsonData.histories.histories ?? []).map(history => newChats.push(convert(history).map(obj => JSON.stringify(obj)).join('\n')));
    return newChats;
}

/**
 * Imports a chat from Kobold Lite format.
 * @param {string} _userName User name
 * @param {string} _characterName Character name
 * @param {object} data JSON data
 * @returns {string} Chat data
 */
function importKoboldLiteChat(_userName, _characterName, data) {
    const inputToken = '{{[INPUT]}}';
    const outputToken = '{{[OUTPUT]}}';

    /** @type {function(string): object} */
    function processKoboldMessage(msg) {
        const isUser = msg.includes(inputToken);
        return {
            name: isUser ? userName : characterName,
            is_user: isUser,
            mes: msg.replaceAll(inputToken, '').replaceAll(outputToken, '').trim(),
            send_date: new Date().toISOString(),
            extra: {},
        };
    }

    // Create the header
    const userName = String(data.savedsettings.chatname);
    const characterName = String(data.savedsettings.chatopponent).split('||$||')[0];
    const header = {
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    };
    // Format messages
    const formattedMessages = data.actions.map(processKoboldMessage);
    // Add prompt if available
    if (data.prompt) {
        formattedMessages.unshift(processKoboldMessage(data.prompt));
    }
    // Combine header and messages
    const chatData = [header, ...formattedMessages];
    return chatData.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Flattens `msg` and `swipes` data from Chub Chat format.
 * Only changes enough to make it compatible with the standard chat serialization format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {string[]} lines serialised JSONL data
 * @returns {string} Converted data
 */
function flattenChubChat(userName, characterName, lines) {
    function flattenSwipe(swipe) {
        return swipe.message ? swipe.message : swipe;
    }

    function convert(line) {
        const lineData = tryParse(line);
        if (!lineData) return line;

        if (lineData.mes && lineData.mes.message) {
            lineData.mes = lineData?.mes.message;
        }

        if (lineData?.swipes && Array.isArray(lineData.swipes)) {
            lineData.swipes = lineData.swipes.map(swipe => flattenSwipe(swipe));
        }

        return JSON.stringify(lineData);
    }

    return (lines ?? []).map(convert).join('\n');
}

/**
 * Imports a chat from RisuAI format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Imported chat data
 * @returns {string} Chat data
 */
function importRisuChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.data.message) {
        const isUser = message.role === 'user';
        chat.push({
            name: message.name ?? (isUser ? userName : characterName),
            is_user: isUser,
            send_date: new Date(Number(message.time ?? Date.now())).toISOString(),
            mes: message.data ?? '',
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

export const router = express.Router();

router.post('/save', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const chatData = request.body.chat;
        if (!Array.isArray(chatData)) {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
        await saveStandardChat(
            request.user.profile.handle,
            request.body.avatar_url,
            String(request.body.file_name),
            chatData,
            request.body.force,
        );
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof IntegrityMismatchError || error instanceof ChatConflictError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        if (error instanceof ChatNotFoundError) {
            return response.status(404).send({ error: true });
        }
        const status = mapChatRouteStatus(error);
        console.error(error);
        return response.status(status).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const dirName = characterScopeIdFromAvatarUrl(request.body.avatar_url);
        if (!isPathUnderParent(request.user.directories.chats, path.join(request.user.directories.chats, dirName))) {
            return response.sendStatus(400);
        }
        if (!request.body.file_name) {
            return response.send({});
        }
        const body = await getStandardChat(
            request.user.directories,
            request.user.profile.handle,
            request.body.avatar_url,
            String(request.body.file_name),
        );
        return response.send(body);
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            return response.send({});
        }
        console.error(error);
        return response.status(mapChatRouteStatus(error)).send({ error: true });
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.original_file || !request.body.renamed_file) {
            return response.sendStatus(400);
        }
        if (!request.body.is_group) {
            const pathToFolder = path.join(request.user.directories.chats, characterScopeIdFromAvatarUrl(request.body.avatar_url));
            if (!isPathUnderParent(request.user.directories.chats, pathToFolder)) {
                return response.sendStatus(400);
            }
        }
        const sanitizedFileName = await renameStandardOrGroupChat(
            request.user.directories,
            request.user.profile.handle,
            request.body,
        );
        return response.send({ ok: true, sanitizedFileName });
    } catch (error) {
        if (error instanceof ChatNotFoundError || error instanceof ChatAlreadyExistsError || error instanceof ChatValidationError) {
            return response.status(400).send({ error: true });
        }
        console.error('Error renaming chat file:', error);
        return response.status(mapChatRouteStatus(error)).send({ error: true });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        let chatfile = String(request.body.chatfile);
        if (!path.extname(chatfile)) {
            chatfile += '.jsonl';
        }
        await deleteStandardChat(request.user.profile.handle, request.body.avatar_url, chatfile);
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            console.error('The chat file was not deleted.');
            return response.sendStatus(400);
        }
        console.error(error);
        return response.sendStatus(mapChatRouteStatus(error));
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body.file || (!request.body.avatar_url && request.body.is_group === false)) {
        return response.sendStatus(400);
    }
    try {
        const exported = await exportChat(request.user.directories, request.user.profile.handle, request.body);
        const successMessage = {
            message: `Chat saved to ${request.body.exportfilename}`,
            result: exported.result,
        };
        console.info(`Chat exported as ${request.body.exportfilename}`);
        return response.status(200).json(successMessage);
    } catch (err) {
        if (err instanceof ChatNotFoundError) {
            return response.status(404).json({ message: 'Could not find chat to export.' });
        }
        console.error('chat export failed.', err);
        return response.sendStatus(mapChatRouteStatus(err));
    }
});

router.post('/group/import', async function (request, response) {
    let pathToUpload = '';
    try {
        const filedata = request.file;
        if (!filedata) {
            return response.sendStatus(400);
        }
        const groupId = String(request.body?.group_id ?? '').trim();
        if (!groupId) {
            return response.status(400).send({ error: true });
        }
        const chatname = humanizedDateTime();
        pathToUpload = path.join(filedata.destination, filedata.filename);
        const data = await fs.promises.readFile(pathToUpload, 'utf8');
        const snapshot = parseImportedJsonlSnapshot(data);
        const importedChatId = await importGroupSnapshot(
            request.user.directories,
            request.user.profile.handle,
            groupId,
            chatname,
            snapshot,
        );
        return response.send({ res: importedChatId });
    } catch (error) {
        console.error(error);
        return response.status(mapChatRouteStatus(error)).send({ error: true });
    } finally {
        await safeRemoveUpload(pathToUpload);
    }
});

router.post('/import', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const format = request.body.file_type;
    const avatarUrl = characterScopeIdFromAvatarUrl(request.body.avatar_url);
    const characterName = sanitize(request.body.character_name) || 'Character';
    const userName = sanitize(request.body.user_name) || 'User';
    const fileNames = [];

    if (!request.file) {
        return response.sendStatus(400);
    }

    const directoryPath = path.join(request.user.directories.chats, avatarUrl);
    if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
        return response.sendStatus(400);
    }

    let pathToUpload = '';
    try {
        pathToUpload = path.join(request.file.destination, request.file.filename);
        const data = await fs.promises.readFile(pathToUpload, 'utf8');

        if (format === 'json') {
            const jsonData = parseImportJson(data);

            /** @type {function(string, string, object): string|string[]} */
            let importFunc;

            if (jsonData.savedsettings !== undefined) { // Kobold Lite format
                importFunc = importKoboldLiteChat;
            } else if (jsonData.histories !== undefined) { // CAI Tools format
                importFunc = importCAIChat;
            } else if (Array.isArray(jsonData.data_visible)) { // oobabooga's format
                importFunc = importOobaChat;
            } else if (Array.isArray(jsonData.messages)) { // Agnai's format
                importFunc = importAgnaiChat;
            } else if (jsonData.type === 'risuChat') { // RisuAI format
                importFunc = importRisuChat;
            } else {
                throw new ChatValidationError('Import contains unsupported JSON format');
            }

            const handleChat = async (chat) => {
                const fileName = `${characterName} - ${humanizedDateTime()} imported.jsonl`;
                fileNames.push(fileName);
                const snapshot = parseImportedJsonlSnapshot(chat);
                await importCharacterSnapshot(request.user.profile.handle, avatarUrl, fileName, snapshot);
            };

            let chat;
            try {
                chat = importFunc(userName, characterName, jsonData);
            } catch {
                throw new ChatValidationError('Import contains unsupported JSON format');
            }

            if (Array.isArray(chat)) {
                for (const item of chat) {
                    await handleChat(item);
                }
            } else {
                await handleChat(chat);
            }

            return response.send({ res: true, fileNames });
        }

        if (format === 'jsonl') {
            const snapshot = resolveImportedJsonlSnapshot(data, (fileLines) => flattenChubChat(userName, characterName, fileLines));

            const fileName = `${characterName} - ${humanizedDateTime()} imported.jsonl`;
            fileNames.push(fileName);
            await importCharacterSnapshot(request.user.profile.handle, avatarUrl, fileName, snapshot);
            return response.send({ res: true, fileNames });
        }
        return response.status(400).send({ error: true });
    } catch (error) {
        console.error(error);
        return response.status(mapChatRouteStatus(error)).send({ error: true });
    } finally {
        await safeRemoveUpload(pathToUpload);
    }
});

router.post('/group/get', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        const body = await getGroupChat(request.user.directories, request.user.profile.handle, request.body);
        return response.send(body);
    } catch (error) {
        console.error('Failed to load group chat:', error);
        return response.sendStatus(mapChatRouteStatus(error));
    }
});

router.post('/group/info', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        const chatInfo = await getGroupChatInfo(request.user.directories, request.user.profile.handle, request.body);
        return response.send(chatInfo);
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            return response.sendStatus(404);
        }
        console.error(error);
        return response.sendStatus(mapChatRouteStatus(error));
    }
});

router.post('/group/delete', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        await deleteGroupChat(request.user.directories, request.user.profile.handle, request.body);
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ChatNotFoundError) {
            console.error('The group chat file was not deleted.');
            return response.sendStatus(400);
        }
        console.error(error);
        return response.sendStatus(mapChatRouteStatus(error));
    }
});

router.post('/group/save', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }
        if (!Array.isArray(request.body.chat)) {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
        await saveGroupChat(request.user.directories, request.user.profile.handle, request.body);
        return response.send({ ok: true });
    } catch (error) {
        if (error instanceof ChatConflictError || error instanceof IntegrityMismatchError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        console.error(error);
        return response.status(mapChatRouteStatus(error)).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

router.post('/search', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const results = await searchChats(request.user.directories, request.user.profile.handle, request.body);
        return response.send(results);
    } catch (error) {
        console.error('Chat search error:', error);
        return response.status(mapChatRouteStatus(error)).json({ error: 'Search failed' });
    }
});

router.post('/recent', async function (request, response) {
    try {
        /** @typedef {{pngFile?: string, groupId?: string, filePath: string, mtime: number}} ChatFile */
        /** @type {ChatFile[]} */
        const allChatFiles = [];
        /** @type {import('../../public/scripts/welcome-screen.js').PinnedChat[]} */
        const pinnedChats = Array.isArray(request.body.pinned) ? request.body.pinned : [];

        const getCharacterChatFiles = async () => {
            const pngDirents = await fs.promises.readdir(request.user.directories.characters, { withFileTypes: true });
            const pngFiles = pngDirents.filter(e => e.isFile() && path.extname(e.name) === '.png').map(e => e.name);

            for (const pngFile of pngFiles) {
                const chatsDirectory = characterScopeIdFromAvatarUrl(pngFile);
                const pathToChats = path.join(request.user.directories.chats, chatsDirectory);
                if (!fs.existsSync(pathToChats)) {
                    continue;
                }
                const pathStats = await fs.promises.stat(pathToChats);
                if (pathStats.isDirectory()) {
                    const chatFiles = await fs.promises.readdir(pathToChats);
                    const jsonlFiles = chatFiles.filter(file => path.extname(file) === '.jsonl');

                    for (const file of jsonlFiles) {
                        const filePath = path.join(pathToChats, file);
                        const stats = await fs.promises.stat(filePath);
                        allChatFiles.push({ pngFile, filePath, mtime: stats.mtimeMs });
                    }
                }
            }
        };

        const getGroupChatFiles = async () => {
            const groupDirents = await fs.promises.readdir(request.user.directories.groups, { withFileTypes: true });
            const groups = groupDirents.filter(e => e.isFile() && path.extname(e.name) === '.json').map(e => e.name);

            for (const group of groups) {
                try {
                    const groupPath = path.join(request.user.directories.groups, group);
                    const groupContents = await fs.promises.readFile(groupPath, 'utf8');
                    const groupData = JSON.parse(groupContents);

                    if (Array.isArray(groupData.chats)) {
                        for (const chat of groupData.chats) {
                            const filePath = path.join(request.user.directories.groupChats, `${chat}.jsonl`);
                            if (!fs.existsSync(filePath)) {
                                continue;
                            }
                            const stats = await fs.promises.stat(filePath);
                            allChatFiles.push({ groupId: groupData.id, filePath, mtime: stats.mtimeMs });
                        }
                    }
                } catch (error) {
                    // Skip group files that can't be read or parsed
                    continue;
                }
            }
        };

        const getRootChatFiles = async () => {
            const dirents = await fs.promises.readdir(request.user.directories.chats, { withFileTypes: true });
            const chatFiles = dirents.filter(e => e.isFile() && path.extname(e.name) === '.jsonl').map(e => e.name);

            for (const file of chatFiles) {
                const filePath = path.join(request.user.directories.chats, file);
                const stats = await fs.promises.stat(filePath);
                allChatFiles.push({ filePath, mtime: stats.mtimeMs });
            }
        };

        await Promise.allSettled([getCharacterChatFiles(), getGroupChatFiles(), getRootChatFiles()]);

        const max = parseInt(request.body.max ?? Number.MAX_SAFE_INTEGER) + pinnedChats.length;
        const isPinned = (/** @type {ChatFile} */ chatFile) => pinnedChats.some(p => p.file_name === path.basename(chatFile.filePath) && (p.avatar === chatFile.pngFile || p.group === chatFile.groupId));
        const recentChats = allChatFiles.sort((a, b) => {
            const isAPinned = isPinned(a);
            const isBPinned = isPinned(b);

            if (isAPinned && !isBPinned) return -1;
            if (!isAPinned && isBPinned) return 1;

            return b.mtime - a.mtime;
        }).slice(0, max);
        const jsonFilesPromise = recentChats.map((file) => {
            const withMetadata = !!request.body.metadata;
            return file.groupId
                ? getChatInfo(file.filePath, { group: file.groupId }, withMetadata)
                : getChatInfo(file.filePath, { avatar: file.pngFile }, withMetadata);
        });

        const chatData = (await Promise.allSettled(jsonFilesPromise)).filter(x => x.status === 'fulfilled').map(x => x.value);
        const validFiles = chatData.filter(i => i.file_name);

        return response.send(validFiles);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
