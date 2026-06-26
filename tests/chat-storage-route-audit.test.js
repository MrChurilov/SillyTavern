import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect } from '@jest/globals';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @type {string[]} */
const ROUTE_FILES = [
    'src/endpoints/chats-service.js',
    'src/endpoints/characters.js',
    'src/endpoints/headless/chats.js',
    'src/endpoints/headless/generation.js',
];

/** @type {RegExp[]} */
const FORBIDDEN_PATTERNS = [
    /from\s+['"].*\/providers\/jsonl-chat-store/,
    /from\s+['"].*\/providers\/postgres-chat-store/,
    /from\s+['"].*\/providers\/mongo-chat-store/,
    /from\s+['"].*\/mongo\/mongo-client/,
    /from\s+['"].*\/mongo\/mongo-runtime/,
    /from\s+['"].*\/mongo\/mongo-indexes/,
    /\bnew\s+JsonlChatStore\b/,
    /\bnew\s+PostgresChatStore\b/,
    /\bnew\s+MongoChatStore\b/,
    /chatStorage\.driver\s*===\s*['"]postgres['"]/,
    /chatStorage\.driver\s*===\s*['"]jsonl['"]/,
    /chatStorage\.driver\s*===\s*['"]mongo['"]/,
    /\btrySaveChat\s*\(/,
    /\bgetChatData\s*\(/,
];

/**
 * @param {string} filePath
 * @returns {string[]}
 */
function readSourceLines(filePath) {
    const absolutePath = path.join(repoRoot, filePath);
    return fs.readFileSync(absolutePath, 'utf8').split(/\r?\n/);
}

describe('chat storage route source audit', () => {
    for (const relativePath of ROUTE_FILES) {
        test(`${relativePath} avoids forbidden provider-level persistence access`, () => {
            const lines = readSourceLines(relativePath);
            /** @type {string[]} */
            const violations = [];
            for (let index = 0; index < lines.length; index++) {
                const line = lines[index];
                if (line.trim().startsWith('//') || line.trim().startsWith('*')) {
                    continue;
                }
                for (const pattern of FORBIDDEN_PATTERNS) {
                    if (pattern.test(line)) {
                        violations.push(`${relativePath}:${index + 1}: ${line.trim()}`);
                    }
                }
            }
            expect(violations).toEqual([]);
        });
    }

    test('route modules use getChatStore accessor', () => {
        const serviceLines = readSourceLines('src/endpoints/chats-service.js');
        const headlessLines = readSourceLines('src/endpoints/headless/chats.js');
        expect(serviceLines.some(line => line.includes('getChatStore()'))).toBe(true);
        expect(headlessLines.some(line => line.includes('getChatStore()'))).toBe(true);
    });
});
