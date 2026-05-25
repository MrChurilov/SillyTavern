import express from 'express';

import { listHeadlessCharacters } from './characters.js';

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
