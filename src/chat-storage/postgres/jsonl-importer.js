import { requireMigrationsApplied } from './migration-runner.js';
import {
    buildSourceKey,
    deriveMessageColumns,
    mapReadErrorCategory,
    MESSAGE_SEQUENCE_START,
    parseChatJsonlForImport,
} from './jsonl-import-core.js';
import { discoverAllChats, listUserHandles } from './jsonl-discovery.js';
import { sanitizePostgresErrorMessage } from './postgres-config.js';

const MAX_IMPORT_BATCH_SIZE = 1000;

/**
 * @typedef {'dry-run' | 'apply'} ImportMode
 */

/**
 * @typedef {object} ImportErrorRecord
 * @property {string} relativePath
 * @property {string} [sourceKey]
 * @property {string} category
 * @property {string} message
 */

/**
 * @typedef {object} ImportReport
 * @property {string} startedAt
 * @property {string} finishedAt
 * @property {ImportMode} mode
 * @property {string} dataRoot
 * @property {string[]} selectedHandles
 * @property {number} filesDiscovered
 * @property {number} chatsValid
 * @property {number} chatsImported
 * @property {number} chatsSkippedUnchanged
 * @property {number} chatsReplaced
 * @property {number} chatsConflicted
 * @property {number} chatsFailed
 * @property {number} unresolvedGroupChats
 * @property {number} messagesImported
 * @property {ImportErrorRecord[]} errors
 */

/**
 * @typedef {object} ImportOptions
 * @property {ImportMode} mode
 * @property {string} dataRoot
 * @property {string[]} handles
 * @property {number} batchSize
 * @property {boolean} replaceExisting
 * @property {import('pg').Pool} pool
 * @property {(path: string) => string} [readFile]
 * @property {{ failOnMessageIndex?: number, batchSize?: number }} [testOptions]
 */

/**
 * @param {Partial<ImportReport>} partial
 * @returns {ImportReport}
 */
export function createEmptyReport(partial = {}) {
    return {
        startedAt: partial.startedAt ?? new Date().toISOString(),
        finishedAt: partial.finishedAt ?? '',
        mode: partial.mode ?? 'dry-run',
        dataRoot: partial.dataRoot ?? '',
        selectedHandles: partial.selectedHandles ?? [],
        filesDiscovered: 0,
        chatsValid: 0,
        chatsImported: 0,
        chatsSkippedUnchanged: 0,
        chatsReplaced: 0,
        chatsConflicted: 0,
        chatsFailed: 0,
        unresolvedGroupChats: 0,
        messagesImported: 0,
        errors: [],
        ...partial,
    };
}

/**
 * @param {ImportReport} report
 * @param {ImportErrorRecord} error
 */
function recordError(report, error) {
    report.errors.push(error);
}

/**
 * @param {'file_not_found' | 'permission_denied' | 'io_error'} category
 * @returns {string}
 */
function safeReadErrorMessage(category) {
    switch (category) {
        case 'file_not_found':
            return 'Source chat file was not found';
        case 'permission_denied':
            return 'Permission denied while reading source chat file';
        default:
            return 'Failed to read source chat file';
    }
}

/**
 * @param {import('pg').PoolClient} client
 * @param {string} sourceKey
 * @returns {Promise<{ id: string, source_checksum: string | null, version: string } | null>}
 */
async function findSessionBySourceKey(client, sourceKey) {
    const result = await client.query(
        `SELECT id, source_checksum, version
         FROM chat_sessions
         WHERE source_key = $1 AND deleted_at IS NULL`,
        [sourceKey],
    );
    return result.rows[0] ?? null;
}

/**
 * @param {import('pg').PoolClient} client
 * @param {object} discovered
 * @param {ReturnType<typeof parseChatJsonlForImport> & { ok: true }} parsed
 * @param {string} sourceKey
 * @param {boolean} replaceExisting
 * @param {{ failOnMessageIndex?: number, batchSize?: number }} [testOptions]
 * @returns {Promise<'imported' | 'skipped' | 'replaced' | 'conflicted'>}
 */
async function importChatTransaction(client, discovered, parsed, sourceKey, replaceExisting, testOptions) {
    const existing = await findSessionBySourceKey(client, sourceKey);

    if (existing) {
        if (existing.source_checksum === parsed.value.checksum) {
            return 'skipped';
        }

        if (!replaceExisting) {
            return 'conflicted';
        }
    }

    const integrityToken = parsed.value.header?.chat_metadata?.integrity ?? null;
    const now = new Date();
    const counters = deriveSessionCounters(parsed.value.messages);

    if (existing && replaceExisting) {
        await client.query('DELETE FROM chat_messages WHERE chat_id = $1', [existing.id]);
        await client.query(
            `UPDATE chat_sessions
             SET metadata = $2,
                 integrity_token = $3,
                 version = version + 1,
                 source_driver = 'jsonl',
                 source_key = $4,
                 source_checksum = $5,
                 scope_id = $6,
                 message_count = $7,
                 next_sequence = $8,
                 last_message_at = $9,
                 updated_at = $10
             WHERE id = $1`,
            [
                existing.id,
                JSON.stringify(parsed.value.header),
                integrityToken,
                sourceKey,
                parsed.value.checksum,
                discovered.scopeId,
                counters.messageCount,
                counters.nextSequence,
                counters.lastMessageAt,
                now,
            ],
        );

        await insertMessages(client, existing.id, parsed.value.messages, now, testOptions);
        return 'replaced';
    }

    const insertResult = await client.query(
        `INSERT INTO chat_sessions (
            owner_handle, scope, scope_id, external_chat_id, metadata, integrity_token,
            version, source_driver, source_key, source_checksum, message_count, next_sequence, last_message_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 1, 'jsonl', $7, $8, $9, $10, $11, $12, $12)
         RETURNING id`,
        [
            discovered.handle,
            discovered.scope,
            discovered.scopeId,
            discovered.externalChatId,
            JSON.stringify(parsed.value.header),
            integrityToken,
            sourceKey,
            parsed.value.checksum,
            counters.messageCount,
            counters.nextSequence,
            counters.lastMessageAt,
            now,
        ],
    );

    const chatId = insertResult.rows[0].id;
    await insertMessages(client, chatId, parsed.value.messages, now, testOptions);
    return 'imported';
}

/**
 * @param {object[]} messages
 * @returns {{ messageCount: number, nextSequence: number, lastMessageAt: Date | null }}
 */
function deriveSessionCounters(messages) {
    const messageCount = messages.length;
    const nextSequence = MESSAGE_SEQUENCE_START + messageCount;
    let lastMessageAt = null;
    for (let index = messages.length - 1; index >= 0; index--) {
        const candidate = messages[index]?.send_date ?? messages[index]?.sendDate;
        if (!candidate) {
            continue;
        }
        const parsed = new Date(candidate);
        if (!Number.isNaN(parsed.getTime())) {
            lastMessageAt = parsed;
            break;
        }
    }
    return { messageCount, nextSequence, lastMessageAt };
}

/**
 * @param {import('pg').PoolClient} client
 * @param {string} chatId
 * @param {object[]} messages
 * @param {Date} timestamp
 * @param {{ failOnMessageIndex?: number }} [testOptions]
 */
async function insertMessages(client, chatId, messages, timestamp, testOptions) {
    const requestedBatchSize = Number(testOptions?.batchSize ?? 50);
    const batchSize = Math.min(MAX_IMPORT_BATCH_SIZE, Math.max(1, Math.floor(requestedBatchSize)));

    for (let start = 0; start < messages.length; start += batchSize) {
        const batch = messages.slice(start, start + batchSize);
        /** @type {unknown[]} */
        const params = [];
        /** @type {string[]} */
        const values = [];
        for (let idx = 0; idx < batch.length; idx++) {
            const index = start + idx;
            if (testOptions?.failOnMessageIndex === index) {
                throw new Error('Simulated message insert failure');
            }

            const message = batch[idx];
            const sequence = MESSAGE_SEQUENCE_START + index;
            const derived = deriveMessageColumns(message);
            const paramBase = idx * 12;

            values.push(
                `($${paramBase + 1}, $${paramBase + 2}, $${paramBase + 3}, $${paramBase + 4}, $${paramBase + 5}, $${paramBase + 6}, $${paramBase + 7}, $${paramBase + 8}, $${paramBase + 9}, $${paramBase + 10}, $${paramBase + 11}, $${paramBase + 12})`,
            );
            params.push(
                chatId,
                sequence,
                derived.role,
                derived.name,
                derived.content,
                derived.isUser,
                derived.isSystem,
                derived.sendDate,
                JSON.stringify(message),
                derived.idempotencyKey,
                timestamp,
                timestamp,
            );
        }

        await client.query(
            `INSERT INTO chat_messages (
                chat_id, sequence, role, name, content, is_user, is_system, send_date,
                raw_payload, idempotency_key, created_at, updated_at
             ) VALUES ${values.join(', ')}`,
            params,
        );
    }
}

/**
 * @param {ImportOptions} options
 * @returns {Promise<ImportReport>}
 */
export async function runJsonlImport(options) {
    const report = createEmptyReport({
        startedAt: new Date().toISOString(),
        mode: options.mode,
        dataRoot: options.dataRoot,
        selectedHandles: options.handles,
    });

    const client = await options.pool.connect();

    try {
        await requireMigrationsApplied(client);

        const discovered = discoverAllChats(options.dataRoot, options.handles);
        report.filesDiscovered = discovered.length;

        for (const chatFile of discovered) {
            if (chatFile.unresolvedGroup) {
                report.unresolvedGroupChats++;
                report.chatsFailed++;
                recordError(report, {
                    relativePath: chatFile.relativePath,
                    category: 'unresolved_group',
                    message: chatFile.ambiguousGroupIds?.length
                        ? `Ambiguous group mapping (${chatFile.ambiguousGroupIds.length} candidates)`
                        : 'No group metadata references this chat file',
                });
                continue;
            }

            const sourceKey = buildSourceKey(
                chatFile.handle,
                chatFile.scope,
                chatFile.scopeId,
                chatFile.externalChatId,
            );

            let parsed;
            try {
                const rawContent = options.readFile ? options.readFile(chatFile.absolutePath) : undefined;
                parsed = parseChatJsonlForImport(chatFile.absolutePath, rawContent);
            } catch (error) {
                const category = mapReadErrorCategory(/** @type {NodeJS.ErrnoException} */ (error));
                report.chatsFailed++;
                recordError(report, {
                    relativePath: chatFile.relativePath,
                    sourceKey,
                    category,
                    message: safeReadErrorMessage(category),
                });
                continue;
            }

            if (!parsed.ok) {
                report.chatsFailed++;
                recordError(report, {
                    relativePath: chatFile.relativePath,
                    sourceKey,
                    category: parsed.error.category,
                    message: parsed.error.message,
                });
                continue;
            }

            report.chatsValid++;

            if (options.mode === 'dry-run') {
                const existing = await findSessionBySourceKey(client, sourceKey);
                if (existing?.source_checksum === parsed.value.checksum) {
                    report.chatsSkippedUnchanged++;
                } else if (existing && !options.replaceExisting) {
                    report.chatsConflicted++;
                } else if (existing && options.replaceExisting) {
                    report.chatsReplaced++;
                    report.messagesImported += parsed.value.messages.length;
                } else {
                    report.chatsImported++;
                    report.messagesImported += parsed.value.messages.length;
                }
                continue;
            }

            await client.query('BEGIN');
            try {
                const outcome = await importChatTransaction(
                    client,
                    chatFile,
                    parsed,
                    sourceKey,
                    options.replaceExisting,
                    { ...options.testOptions, batchSize: options.batchSize },
                );

                await client.query('COMMIT');

                switch (outcome) {
                    case 'imported':
                        report.chatsImported++;
                        report.messagesImported += parsed.value.messages.length;
                        break;
                    case 'skipped':
                        report.chatsSkippedUnchanged++;
                        break;
                    case 'replaced':
                        report.chatsReplaced++;
                        report.messagesImported += parsed.value.messages.length;
                        break;
                    case 'conflicted':
                        report.chatsConflicted++;
                        break;
                }
            } catch (error) {
                await client.query('ROLLBACK');
                report.chatsFailed++;
                recordError(report, {
                    relativePath: chatFile.relativePath,
                    sourceKey,
                    category: 'database_error',
                    message: sanitizePostgresErrorMessage(error),
                });
            }
        }
    } finally {
        client.release();
    }

    report.finishedAt = new Date().toISOString();
    return report;
}

/**
 * @param {ImportReport} report
 * @returns {number}
 */
export function computeImportExitCode(report) {
    if (report.chatsFailed > 0) {
        return 2;
    }
    if (report.chatsConflicted > 0) {
        return 3;
    }
    return 0;
}

/**
 * @param {ImportReport} report
 */
export function printImportSummary(report) {
    console.log(`[chat-storage:import] mode=${report.mode} handles=${report.selectedHandles.join(',')}`);
    console.log(`[chat-storage:import] discovered=${report.filesDiscovered} valid=${report.chatsValid}`);
    console.log(`[chat-storage:import] imported=${report.chatsImported} skipped=${report.chatsSkippedUnchanged} replaced=${report.chatsReplaced}`);
    console.log(`[chat-storage:import] conflicted=${report.chatsConflicted} failed=${report.chatsFailed} unresolved_groups=${report.unresolvedGroupChats}`);
    console.log(`[chat-storage:import] messages=${report.messagesImported} errors=${report.errors.length}`);
}

export { listUserHandles };

/**
 * Import one discovered chat inside a transaction (integration tests).
 *
 * @param {import('pg').Pool} pool
 * @param {import('./jsonl-discovery.js').DiscoveredChatFile} chatFile
 * @param {{ replaceExisting?: boolean, testOptions?: { failOnMessageIndex?: number, batchSize?: number } }} [options]
 * @returns {Promise<'imported' | 'skipped' | 'replaced' | 'conflicted'>}
 */
export async function importOneChatFile(pool, chatFile, options = {}) {
    const parsed = parseChatJsonlForImport(chatFile.absolutePath);
    if (!parsed.ok) {
        throw new Error(parsed.error.message);
    }

    const sourceKey = buildSourceKey(
        chatFile.handle,
        chatFile.scope,
        chatFile.scopeId,
        chatFile.externalChatId,
    );

    const client = await pool.connect();
    try {
        await requireMigrationsApplied(client);
        await client.query('BEGIN');
        try {
            const outcome = await importChatTransaction(
                client,
                chatFile,
                parsed,
                sourceKey,
                options.replaceExisting ?? false,
                options.testOptions,
            );
            await client.query('COMMIT');
            return outcome;
        } catch (error) {
            await client.query('ROLLBACK');
            throw error;
        }
    } finally {
        client.release();
    }
}
