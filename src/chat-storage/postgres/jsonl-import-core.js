import crypto from 'node:crypto';
import fs from 'node:fs';

import { tryParse } from '../../util.js';

/** First message sequence value (0-based, mirrors post-header array index). */
export const MESSAGE_SEQUENCE_START = 0;

/**
 * @typedef {object} ParsedChatImport
 * @property {object} header Complete line-zero object.
 * @property {object[]} messages Ordered message objects with preserved raw fields.
 * @property {string} checksum SHA-256 hex digest of the full source file content.
 */

/**
 * @typedef {object} ParseChatImportError
 * @property {'empty_file' | 'missing_header' | 'malformed_header' | 'malformed_line' | 'no_messages'} category
 * @property {string} message Safe error description without message bodies.
 */

/**
 * @param {string} ownerHandle
 * @param {'character' | 'group'} scope
 * @param {string} scopeId
 * @param {string} externalChatId
 * @returns {string}
 */
export function buildSourceKey(ownerHandle, scope, scopeId, externalChatId) {
    return `jsonl:${ownerHandle}:${scope}:${scopeId}:${externalChatId}`;
}

/**
 * @param {string} content
 * @returns {string}
 */
export function computeSourceChecksum(content) {
    return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

/**
 * Extract derived columns from a SillyTavern message object.
 *
 * @param {object} message
 * @returns {{
 *   role: string | null,
 *   name: string | null,
 *   content: string | null,
 *   isUser: boolean | null,
 *   isSystem: boolean | null,
 *   sendDate: Date | null,
 *   idempotencyKey: string | null,
 * }}
 */
export function deriveMessageColumns(message) {
    const explicitRole = typeof message.role === 'string' ? message.role.trim() : '';
    const role = explicitRole
        ? explicitRole
        : (message.is_system === true
            ? 'system'
            : (message.is_user === true
                ? 'user'
                : (message.is_user === false ? 'assistant' : null)));
    const name = typeof message.name === 'string' ? message.name : null;
    const content = typeof message.mes === 'string' ? message.mes : null;
    const isUser = typeof message.is_user === 'boolean' ? message.is_user : null;
    const isSystem = typeof message.is_system === 'boolean' ? message.is_system : null;

    let sendDate = null;
    if (message.send_date) {
        const parsed = new Date(message.send_date);
        if (!Number.isNaN(parsed.getTime())) {
            sendDate = parsed;
        }
    }

    const idempotencyKey = typeof message.idempotency_key === 'string'
        ? message.idempotency_key
        : (typeof message.idempotencyKey === 'string' ? message.idempotencyKey : null);

    return { role, name, content, isUser, isSystem, sendDate, idempotencyKey };
}

/**
 * Parse a JSONL chat file for PostgreSQL import.
 * Validates that every non-empty line is a JSON object and preserves message order.
 *
 * @param {string} filePath
 * @param {string} [rawContent] Optional pre-read content (for tests).
 * @returns {{ ok: true, value: ParsedChatImport } | { ok: false, error: ParseChatImportError }}
 */
export function parseChatJsonlForImport(filePath, rawContent) {
    const content = rawContent ?? fs.readFileSync(filePath, 'utf8');
    const checksum = computeSourceChecksum(content);

    if (content.length === 0) {
        return {
            ok: false,
            error: { category: 'empty_file', message: 'Chat file is empty' },
        };
    }

    const lines = content.split('\n');
    /** @type {object[]} */
    const parsedLines = [];

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex];
        if (!line.trim()) {
            continue;
        }

        const parsed = tryParse(line);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return {
                ok: false,
                error: {
                    category: lineIndex === 0 ? 'malformed_header' : 'malformed_line',
                    message: `Line ${lineIndex + 1} is not a valid JSON object`,
                },
            };
        }

        parsedLines.push(parsed);
    }

    if (parsedLines.length === 0) {
        return {
            ok: false,
            error: { category: 'missing_header', message: 'Chat file has no parseable lines' },
        };
    }

    const [header, ...messages] = parsedLines;

    if (!header || typeof header !== 'object') {
        return {
            ok: false,
            error: { category: 'malformed_header', message: 'Chat header is missing or invalid' },
        };
    }

    return {
        ok: true,
        value: {
            header,
            messages,
            checksum,
        },
    };
}

/**
 * @param {NodeJS.ErrnoException} error
 * @returns {'file_not_found' | 'permission_denied' | 'io_error'}
 */
export function mapReadErrorCategory(error) {
    if (error?.code === 'ENOENT') {
        return 'file_not_found';
    }
    if (error?.code === 'EACCES' || error?.code === 'EPERM') {
        return 'permission_denied';
    }
    return 'io_error';
}
