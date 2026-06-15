import express from 'express';

import { DEFAULT_USER } from '../../constants.js';
import {
    appendHeadlessAssistantMessageUnlocked,
    appendHeadlessUserMessage,
    appendHeadlessUserMessageUnlocked,
    createHeadlessCharacterChat,
    listHeadlessCharacterChats,
    loadHeadlessChat,
} from './chats.js';
import { getChatLockKey, withHeadlessLock } from './locks.js';
import { assertSafeCharacterId, getHeadlessCharacter, listHeadlessCharacters } from './characters.js';
import {
    generateOpenAICompatibleChatCompletion,
    generateOpenAICompatibleChatCompletionStream,
    HeadlessProviderRequestError,
    normalizeGenerationSettings,
    getHeadlessProviderStatusFromEnv,
    resolveHeadlessProvider,
    sanitizeProviderForResponse,
    sanitizeSettingsForResponse,
} from './generation.js';
import { buildSimpleHeadlessPrompt } from './prompt.js';
import { setupSseHeaders, writeSseEvent } from './sse.js';
import {
    headlessStorageHttpStatus,
    logHeadlessStorageError,
} from './storage-errors.js';

export const router = express.Router();

/**
 * @param {import('express').Response} res
 * @param {string} route
 * @param {unknown} err
 * @param {{ chatId?: string, characterId?: string, defaultMessage: string }} context
 * @returns {import('express').Response | void}
 */
function respondHeadlessStorageFailure(res, route, err, context) {
    logHeadlessStorageError(route, err, context);
    return res.status(headlessStorageHttpStatus(err)).json({
        ok: false,
        error: context.defaultMessage,
    });
}

router.get('/health', (req, res) => {
    res.json({ ok: true, mode: 'headless' });
});

router.get('/provider/status', (req, res) => {
    try {
        const status = getHeadlessProviderStatusFromEnv();
        res.json({ ok: true, ...status });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            ok: false,
            error: 'Failed to read provider status',
        });
    }
});

router.post('/chats/:chatId/generate-stream', async (req, res) => {
    let sseStarted = false;

    const endSseError = (errorMessage) => {
        if (!sseStarted || res.writableEnded) {
            return;
        }
        writeSseEvent(res, 'error', { ok: false, error: errorMessage });
        res.end();
    };

    try {
        const chatId = req.params.chatId;

        await withHeadlessLock(getChatLockKey(chatId), async () => {
            const provider = resolveHeadlessProvider(req.body?.provider);
            if (!provider) {
                return res.status(400).json({
                    ok: false,
                    error: 'Invalid provider config',
                });
            }

            const settings = normalizeGenerationSettings(req.body?.settings);
            const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
            const bodyMessage = req.body?.message;
            const hasMessageKey = req.body != null && Object.hasOwn(req.body, 'message');

            let chatForPrompt;

            if (hasMessageKey) {
                if (typeof bodyMessage !== 'string' || bodyMessage.trim().length === 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'Message is required',
                    });
                }

                const appendResult = await appendHeadlessUserMessageUnlocked(req.user.directories, chatId, {
                    message: bodyMessage,
                    userName: req.user?.profile?.name,
                    handle,
                });

                if (appendResult === 'invalid_chat_id') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Invalid chat id',
                    });
                }
                if (appendResult === 'invalid_message') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Message is required',
                    });
                }
                if (appendResult === 'character_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Character not found',
                    });
                }
                if (appendResult === 'chat_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Chat not found',
                    });
                }

                chatForPrompt = appendResult.chat;
            } else {
                const chatResult = await loadHeadlessChat(req.user.directories, chatId, { handle });
                if (chatResult === 'invalid_chat_id') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Invalid chat id',
                    });
                }
                if (chatResult === 'character_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Character not found',
                    });
                }
                if (chatResult === 'chat_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Chat not found',
                    });
                }

                chatForPrompt = chatResult.chat;
            }

            const character = await getHeadlessCharacter(req.user.directories, chatForPrompt.characterId);
            if (!character) {
                return res.status(404).json({
                    ok: false,
                    error: 'Character not found',
                });
            }

            const built = buildSimpleHeadlessPrompt({
                character,
                chat: chatForPrompt,
            });

            setupSseHeaders(res);
            sseStarted = true;
            writeSseEvent(res, 'meta', { ok: true, stream: true, saved: false });

            const abortController = new AbortController();
            req.on('close', () => {
                if (!res.writableEnded) {
                    abortController.abort();
                }
            });

            const genStarted = new Date().toISOString();
            let reply;
            try {
                reply = await generateOpenAICompatibleChatCompletionStream({
                    provider,
                    settings,
                    messages: built.prompt.messages,
                    onToken: (delta) => {
                        writeSseEvent(res, 'token', { content: delta });
                    },
                    signal: abortController.signal,
                });
            } catch (err) {
                if (err instanceof HeadlessProviderRequestError) {
                    endSseError('LLM provider request failed');
                    return;
                }
                throw err;
            }

            const genFinished = new Date().toISOString();
            const assistantResult = await appendHeadlessAssistantMessageUnlocked(req.user.directories, chatId, {
                content: reply.content,
                characterName: character.name,
                model: provider.model,
                providerType: provider.type,
                genStarted,
                genFinished,
                handle,
            });

            if (typeof assistantResult === 'string') {
                throw new Error(`Failed to save assistant message: ${assistantResult}`);
            }

            writeSseEvent(res, 'done', {
                ok: true,
                saved: true,
                assistantMessage: assistantResult.message,
                chat: assistantResult.chat,
            });
            res.end();
        });
    } catch (err) {
        if (!sseStarted) {
            return respondHeadlessStorageFailure(res, 'POST /chats/:chatId/generate-stream', err, {
                chatId: req.params.chatId,
                defaultMessage: 'Generation failed',
            });
        }
        console.error('POST /chats/:chatId/generate-stream', req.params.chatId, err);
        endSseError('Generation failed');
    }
});

router.post('/chats/:chatId/generate', async (req, res) => {
    try {
        const chatId = req.params.chatId;

        await withHeadlessLock(getChatLockKey(chatId), async () => {
            const provider = resolveHeadlessProvider(req.body?.provider);
            if (!provider) {
                return res.status(400).json({
                    ok: false,
                    error: 'Invalid provider config',
                });
            }

            const settings = normalizeGenerationSettings(req.body?.settings);
            const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
            const bodyMessage = req.body?.message;
            const hasMessageKey = req.body != null && Object.hasOwn(req.body, 'message');

            let userMessage = null;
            let chatForPrompt;

            if (hasMessageKey) {
                if (typeof bodyMessage !== 'string' || bodyMessage.trim().length === 0) {
                    return res.status(400).json({
                        ok: false,
                        error: 'Message is required',
                    });
                }

                const appendResult = await appendHeadlessUserMessageUnlocked(req.user.directories, chatId, {
                    message: bodyMessage,
                    userName: req.user?.profile?.name,
                    handle,
                });

                if (appendResult === 'invalid_chat_id') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Invalid chat id',
                    });
                }
                if (appendResult === 'invalid_message') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Message is required',
                    });
                }
                if (appendResult === 'character_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Character not found',
                    });
                }
                if (appendResult === 'chat_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Chat not found',
                    });
                }

                userMessage = appendResult.message;
                chatForPrompt = appendResult.chat;
            } else {
                const chatResult = await loadHeadlessChat(req.user.directories, chatId, { handle });
                if (chatResult === 'invalid_chat_id') {
                    return res.status(400).json({
                        ok: false,
                        error: 'Invalid chat id',
                    });
                }
                if (chatResult === 'character_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Character not found',
                    });
                }
                if (chatResult === 'chat_not_found') {
                    return res.status(404).json({
                        ok: false,
                        error: 'Chat not found',
                    });
                }

                chatForPrompt = chatResult.chat;
            }

            const character = await getHeadlessCharacter(req.user.directories, chatForPrompt.characterId);
            if (!character) {
                return res.status(404).json({
                    ok: false,
                    error: 'Character not found',
                });
            }

            const built = buildSimpleHeadlessPrompt({
                character,
                chat: chatForPrompt,
            });

            const genStarted = new Date().toISOString();
            let reply;
            try {
                reply = await generateOpenAICompatibleChatCompletion({
                    provider,
                    settings,
                    messages: built.prompt.messages,
                });
            } catch (err) {
                if (err instanceof HeadlessProviderRequestError) {
                    return res.status(502).json({
                        ok: false,
                        error: 'LLM provider request failed',
                    });
                }
                throw err;
            }

            const genFinished = new Date().toISOString();
            const assistantResult = await appendHeadlessAssistantMessageUnlocked(req.user.directories, chatId, {
                content: reply.content,
                characterName: character.name,
                model: provider.model,
                providerType: provider.type,
                genStarted,
                genFinished,
                handle,
            });

            if (typeof assistantResult === 'string') {
                throw new Error(`Failed to save assistant message: ${assistantResult}`);
            }

            res.json({
                ok: true,
                userMessage,
                assistantMessage: assistantResult.message,
                chat: assistantResult.chat,
                provider: sanitizeProviderForResponse(provider),
                settings: sanitizeSettingsForResponse(settings),
                debug: {
                    saved: true,
                    stream: false,
                    promptMode: built.prompt.mode,
                    limitations: built.debug.limitations,
                },
            });
        });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'POST /chats/:chatId/generate', err, {
            chatId: req.params.chatId,
            defaultMessage: 'Generation failed',
        });
    }
});

router.post('/chats/:chatId/generate-dry-run', async (req, res) => {
    try {
        const provider = resolveHeadlessProvider(req.body?.provider);
        if (!provider) {
            return res.status(400).json({
                ok: false,
                error: 'Invalid provider config',
            });
        }

        const settings = normalizeGenerationSettings(req.body?.settings);

        const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
        const chatResult = await loadHeadlessChat(req.user.directories, req.params.chatId, { handle });
        if (chatResult === 'invalid_chat_id') {
            return res.status(400).json({
                ok: false,
                error: 'Invalid chat id',
            });
        }
        if (chatResult === 'character_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }
        if (chatResult === 'chat_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Chat not found',
            });
        }

        const character = await getHeadlessCharacter(req.user.directories, chatResult.chat.characterId);
        if (!character) {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        let latestUserMessage;
        const bodyMessage = req.body?.message;
        if (typeof bodyMessage === 'string' && bodyMessage.trim().length > 0) {
            latestUserMessage = bodyMessage;
        }

        const built = buildSimpleHeadlessPrompt({
            character,
            chat: chatResult.chat,
            latestUserMessage,
        });

        let reply;
        try {
            reply = await generateOpenAICompatibleChatCompletion({
                provider,
                settings,
                messages: built.prompt.messages,
            });
        } catch (err) {
            if (err instanceof HeadlessProviderRequestError) {
                return res.status(502).json({
                    ok: false,
                    error: 'LLM provider request failed',
                });
            }
            throw err;
        }

        res.json({
            ok: true,
            reply,
            prompt: {
                mode: built.prompt.mode,
                messageCount: built.debug.messageCount,
            },
            settings: sanitizeSettingsForResponse(settings),
            provider: sanitizeProviderForResponse(provider),
            debug: {
                dryRun: true,
                saved: false,
                stream: false,
                limitations: built.debug.limitations,
            },
        });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'POST /chats/:chatId/generate-dry-run', err, {
            chatId: req.params.chatId,
            defaultMessage: 'Generation failed',
        });
    }
});

router.post('/chats/:chatId/debug-prompt', async (req, res) => {
    try {
        const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
        const chatResult = await loadHeadlessChat(req.user.directories, req.params.chatId, { handle });
        if (chatResult === 'invalid_chat_id') {
            return res.status(400).json({
                ok: false,
                error: 'Invalid chat id',
            });
        }
        if (chatResult === 'character_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }
        if (chatResult === 'chat_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Chat not found',
            });
        }

        const character = await getHeadlessCharacter(req.user.directories, chatResult.chat.characterId);
        if (!character) {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        let latestUserMessage;
        const bodyMessage = req.body?.message;
        if (typeof bodyMessage === 'string' && bodyMessage.trim().length > 0) {
            latestUserMessage = bodyMessage;
        }

        const built = buildSimpleHeadlessPrompt({
            character,
            chat: chatResult.chat,
            latestUserMessage,
        });

        res.json({ ok: true, ...built });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'POST /chats/:chatId/debug-prompt', err, {
            chatId: req.params.chatId,
            defaultMessage: 'Failed to build prompt',
        });
    }
});

router.post('/chats/:chatId/messages', async (req, res) => {
    try {
        const result = await appendHeadlessUserMessage(req.user.directories, req.params.chatId, {
            message: req.body?.message,
            userName: req.user?.profile?.name,
            handle: req.user?.profile?.handle ?? DEFAULT_USER.handle,
        });

        if (result === 'invalid_chat_id') {
            return res.status(400).json({
                ok: false,
                error: 'Invalid chat id',
            });
        }
        if (result === 'invalid_message') {
            return res.status(400).json({
                ok: false,
                error: 'Message is required',
            });
        }
        if (result === 'character_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }
        if (result === 'chat_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Chat not found',
            });
        }

        res.json({ ok: true, message: result.message, chat: result.chat });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'POST /chats/:chatId/messages', err, {
            chatId: req.params.chatId,
            defaultMessage: 'Failed to append message',
        });
    }
});

router.get('/chats/:chatId', async (req, res) => {
    try {
        const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
        const result = await loadHeadlessChat(req.user.directories, req.params.chatId, { handle });
        if (result === 'invalid_chat_id') {
            return res.status(400).json({
                ok: false,
                error: 'Invalid chat id',
            });
        }
        if (result === 'character_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }
        if (result === 'chat_not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Chat not found',
            });
        }

        res.json({ ok: true, ...result });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'GET /chats/:chatId', err, {
            chatId: req.params.chatId,
            defaultMessage: 'Failed to load chat',
        });
    }
});

router.get('/characters', async (req, res) => {
    try {
        const characters = await listHeadlessCharacters(req.user.directories);
        res.json({ ok: true, characters });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            ok: false,
            error: 'Failed to list characters',
        });
    }
});

router.post('/characters/:characterId/chats', async (req, res) => {
    try {
        const safeId = assertSafeCharacterId(req.params.characterId);
        if (!safeId) {
            return res.status(400).json({
                ok: false,
                error: 'Invalid character id',
            });
        }

        const result = await createHeadlessCharacterChat(req.user.directories, safeId, {
            title: req.body?.title,
            handle: req.user?.profile?.handle ?? DEFAULT_USER.handle,
        });

        if (result === 'not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        res.status(201).json({ ok: true, ...result });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'POST /characters/:characterId/chats', err, {
            characterId: req.params.characterId,
            defaultMessage: 'Failed to create chat',
        });
    }
});

router.get('/characters/:characterId/chats', async (req, res) => {
    try {
        const safeId = assertSafeCharacterId(req.params.characterId);
        if (!safeId) {
            return res.status(400).json({
                ok: false,
                error: 'Invalid character id',
            });
        }

        const handle = req.user?.profile?.handle ?? DEFAULT_USER.handle;
        const result = await listHeadlessCharacterChats(req.user.directories, safeId, { handle });
        if (result === 'not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        res.json({ ok: true, ...result });
    } catch (err) {
        respondHeadlessStorageFailure(res, 'GET /characters/:characterId/chats', err, {
            characterId: req.params.characterId,
            defaultMessage: 'Failed to list chats',
        });
    }
});

router.get('/characters/:characterId', async (req, res) => {
    try {
        const safeId = assertSafeCharacterId(req.params.characterId);
        if (!safeId) {
            return res.status(400).json({
                ok: false,
                error: 'Invalid character id',
            });
        }

        const character = await getHeadlessCharacter(req.user.directories, safeId);
        if (!character) {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        res.json({ ok: true, character });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            ok: false,
            error: 'Failed to load character',
        });
    }
});
