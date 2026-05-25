import express from 'express';

import { listHeadlessCharacterChats } from './chats.js';
import { assertSafeCharacterId, getHeadlessCharacter, listHeadlessCharacters } from './characters.js';

export const router = express.Router();

router.get('/health', (req, res) => {
    res.json({ ok: true, mode: 'headless' });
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

router.get('/characters/:characterId/chats', async (req, res) => {
    try {
        const safeId = assertSafeCharacterId(req.params.characterId);
        if (!safeId) {
            return res.status(400).json({
                ok: false,
                error: 'Invalid character id',
            });
        }

        const result = await listHeadlessCharacterChats(req.user.directories, safeId);
        if (result === 'not_found') {
            return res.status(404).json({
                ok: false,
                error: 'Character not found',
            });
        }

        res.json({ ok: true, ...result });
    } catch (err) {
        console.error(err);
        res.status(500).json({
            ok: false,
            error: 'Failed to list chats',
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
