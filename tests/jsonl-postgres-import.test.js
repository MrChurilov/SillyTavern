import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeEach } from '@jest/globals';

import {
    buildGroupChatIndex,
    discoverAllChats,
    discoverCharacterChats,
    discoverGroupChats,
    toDataRootRelativePath,
} from '../src/chat-storage/postgres/jsonl-discovery.js';
import {
    buildSourceKey,
    computeSourceChecksum,
    deriveMessageColumns,
    MESSAGE_SEQUENCE_START,
    parseChatJsonlForImport,
} from '../src/chat-storage/postgres/jsonl-import-core.js';
import {
    MAX_BATCH_SIZE,
    parseImportCliArgs,
    resolveImportHandles,
} from '../src/chat-storage/postgres/jsonl-import-cli.js';
import {
    computeImportExitCode,
    createEmptyReport,
    runJsonlImport,
} from '../src/chat-storage/postgres/jsonl-importer.js';
import { resolvePoolNumberOption } from '../src/chat-storage/postgres/postgres-config.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtureRoot = path.join(repoRoot, 'tests/fixtures/chat-storage-postgres');

describe('JSONL discovery', () => {
    test('discovers character chats under handle/chats/{character}/', () => {
        const discovered = discoverCharacterChats(fixtureRoot, 'default-user');
        const chat = discovered.find(entry => entry.externalChatId === 'synthetic-char-chat');

        expect(chat).toBeDefined();
        expect(chat.scope).toBe('character');
        expect(chat.scopeId).toBe('SyntheticChar');
        expect(chat.relativePath).toBe('default-user/chats/SyntheticChar/synthetic-char-chat.jsonl');
    });

    test('discovers group chats and resolves scope_id from group metadata', () => {
        const groupIndex = buildGroupChatIndex(path.join(fixtureRoot, 'default-user/groups'));
        const discovered = discoverGroupChats(fixtureRoot, 'default-user', groupIndex);
        const chat = discovered.find(entry => entry.externalChatId === 'synthetic-group-chat');

        expect(chat).toBeDefined();
        expect(chat.scope).toBe('group');
        expect(chat.scopeId).toBe('synthetic-group-42');
        expect(chat.unresolvedGroup).toBe(false);
    });

    test('marks group chats unresolved when metadata mapping is missing', () => {
        const groupIndex = buildGroupChatIndex(path.join(fixtureRoot, 'default-user/groups'));
        const discovered = discoverGroupChats(fixtureRoot, 'default-user', groupIndex);
        const orphan = discovered.find(entry => entry.externalChatId === 'orphan-group-chat');

        expect(orphan).toBeDefined();
        expect(orphan.unresolvedGroup).toBe(true);
    });

    test('discoverAllChats combines character and group chats', () => {
        const discovered = discoverAllChats(fixtureRoot, ['default-user']);
        expect(discovered.some(entry => entry.scope === 'character')).toBe(true);
        expect(discovered.some(entry => entry.scope === 'group')).toBe(true);
    });
});

describe('JSONL parsing for import', () => {
    const characterChatPath = path.join(
        fixtureRoot,
        'default-user/chats/SyntheticChar/synthetic-char-chat.jsonl',
    );

    test('parses header and messages preserving order', () => {
        const parsed = parseChatJsonlForImport(characterChatPath);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }

        expect(parsed.value.header.chat_metadata.integrity).toBe('synthetic-char-001');
        expect(parsed.value.messages).toHaveLength(4);
        expect(parsed.value.messages[0].mes).toBe('[synthetic user message alpha]');
        expect(parsed.value.messages[3].mes).toBe('[synthetic assistant with metadata]');
    });

    test('preserves raw unknown fields in messages', () => {
        const parsed = parseChatJsonlForImport(characterChatPath);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }

        const lastMessage = parsed.value.messages.at(-1);
        expect(lastMessage.custom_extension_field).toBe('fixture-value');
        expect(lastMessage.extra.reasoning).toBe('[synthetic chain-of-thought]');
    });

    test('preserves consecutive same-role messages', () => {
        const parsed = parseChatJsonlForImport(characterChatPath);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }

        expect(parsed.value.messages[0].is_user).toBe(true);
        expect(parsed.value.messages[1].is_user).toBe(true);
    });

    test('handles missing optional fields without requiring swipes or extra', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-jsonl-parse-'));
        const filePath = path.join(tmpDir, 'minimal.jsonl');
        fs.writeFileSync(filePath, [
            '{"chat_metadata":{},"user_name":"u","character_name":"c"}',
            '{"mes":"[minimal message]","is_user":true}',
        ].join('\n'));

        const parsed = parseChatJsonlForImport(filePath);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }

        expect(parsed.value.messages[0].swipes).toBeUndefined();
        expect(parsed.value.messages[0].extra).toBeUndefined();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('reports malformed JSONL without throwing', () => {
        const malformedPath = path.join(
            fixtureRoot,
            'default-user/chats/SyntheticChar/malformed-chat.jsonl',
        );
        const parsed = parseChatJsonlForImport(malformedPath);
        expect(parsed.ok).toBe(false);
        if (parsed.ok) {
            return;
        }
        expect(parsed.error.category).toBe('malformed_header');
    });

    test('uses documented message sequence start constant', () => {
        expect(MESSAGE_SEQUENCE_START).toBe(0);
    });

    test('derives query columns from message payload', () => {
        const derived = deriveMessageColumns({
            name: 'SyntheticChar',
            mes: '[synthetic]',
            is_user: false,
            is_system: false,
            send_date: '2026-01-01T00:00:00.000Z',
        });

        expect(derived.name).toBe('SyntheticChar');
        expect(derived.content).toBe('[synthetic]');
        expect(derived.isUser).toBe(false);
        expect(derived.sendDate).toBeInstanceOf(Date);
    });

    test('derives role user from is_user true', () => {
        const derived = deriveMessageColumns({ is_user: true, mes: 'u' });
        expect(derived.role).toBe('user');
    });

    test('derives role assistant from is_user false', () => {
        const derived = deriveMessageColumns({ is_user: false, mes: 'a' });
        expect(derived.role).toBe('assistant');
    });

    test('derives role system from is_system true', () => {
        const derived = deriveMessageColumns({ is_system: true, mes: 's' });
        expect(derived.role).toBe('system');
    });

    test('explicit role takes precedence', () => {
        const derived = deriveMessageColumns({ role: 'tool', is_system: true, is_user: true, mes: 'x' });
        expect(derived.role).toBe('tool');
    });

    test('missing role and flags returns null role', () => {
        const derived = deriveMessageColumns({ mes: 'n/a' });
        expect(derived.role).toBeNull();
    });
});

describe('source identity', () => {
    test('builds deterministic source key from logical identity', () => {
        const key = buildSourceKey('default-user', 'character', 'SyntheticChar', 'synthetic-char-chat');
        expect(key).toBe('jsonl:default-user:character:SyntheticChar:synthetic-char-chat');
    });

    test('computes deterministic SHA-256 checksum of file content', () => {
        const content = '{"chat_metadata":{},"user_name":"u","character_name":"c"}\n';
        const checksumA = computeSourceChecksum(content);
        const checksumB = computeSourceChecksum(content);
        expect(checksumA).toBe(checksumB);
        expect(checksumA).toMatch(/^[a-f0-9]{64}$/);
    });
});

describe('import CLI argument validation', () => {
    test('requires explicit dry-run or apply mode', () => {
        const parsed = parseImportCliArgs(['--data-root', fixtureRoot, '--handle', 'default-user']);
        expect(parsed.ok).toBe(false);
    });

    test('rejects mutually exclusive dry-run and apply', () => {
        const parsed = parseImportCliArgs([
            '--dry-run',
            '--apply',
            '--data-root',
            fixtureRoot,
            '--handle',
            'default-user',
        ]);
        expect(parsed.ok).toBe(false);
    });

    test('accepts dry-run with data root and handle', () => {
        const parsed = parseImportCliArgs([
            '--dry-run',
            '--data-root',
            fixtureRoot,
            '--handle',
            'default-user',
        ]);
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) {
            return;
        }
        expect(parsed.value.mode).toBe('dry-run');
        expect(parsed.value.dataRoot).toBe(fixtureRoot);
    });

    test('resolveImportHandles returns single handle', () => {
        const handles = resolveImportHandles({ handle: 'default-user', allUsers: false }, fixtureRoot);
        expect(handles).toEqual(['default-user']);
    });

    test('accepts --configPath argument', () => {
        const parsed = parseImportCliArgs([
            '--dry-run',
            '--data-root',
            fixtureRoot,
            '--handle',
            'default-user',
            '--configPath',
            './config.yaml',
        ]);
        expect(parsed.ok).toBe(true);
    });

    test('rejects out-of-range batch size', () => {
        const parsed = parseImportCliArgs([
            '--dry-run',
            '--data-root',
            fixtureRoot,
            '--handle',
            'default-user',
            '--batch-size',
            String(MAX_BATCH_SIZE + 1),
        ]);
        expect(parsed.ok).toBe(false);
    });
});

describe('dry-run import performs no database writes', () => {
    /** @type {import('pg').Pool} */
    let mockPool;

    beforeEach(() => {
        /** @type {string[]} */
        const sqlLog = [];
        mockPool = {
            connect: async () => ({
                query: async (sql) => {
                    const text = String(sql).trim();
                    sqlLog.push(text);
                    if (text.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (text.includes('chat_storage_migrations') && text.includes('SELECT version')) {
                        return { rows: [{ version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    if (text.includes('FROM chat_sessions')) {
                        return { rows: [] };
                    }
                    if (/^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|TRUNCATE|BEGIN|COMMIT|ROLLBACK)\b/i.test(text)) {
                        throw new Error(`dry-run must not write to database: ${text}`);
                    }
                    return { rows: [] };
                },
                release: () => {},
            }),
            end: async () => {},
            _sqlLog: sqlLog,
        };
    });

    test('dry-run analyzes fixtures without INSERT statements', async () => {
        const report = await runJsonlImport({
            mode: 'dry-run',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 50,
            replaceExisting: false,
            pool: mockPool,
        });

        expect(report.chatsValid).toBeGreaterThan(0);
        expect(report.chatsImported).toBeGreaterThan(0);
        expect(mockPool._sqlLog.some(sql => /^SELECT\b/i.test(sql))).toBe(true);
    });
});

describe('batch import behavior', () => {
    /**
     * @param {{ failOnMessageIndex?: number, batchSize?: number }} [testOptions]
     * @returns {import('../src/chat-storage/postgres/jsonl-importer.js').ImportOptions}
     */
    function buildApplyOptions(testOptions = {}) {
        /** @type {string[]} */
        const sqlLog = [];
        /** @type {{ sessions: number, messages: number }} */
        const counters = { sessions: 0, messages: 0 };
        const mockPool = {
            connect: async () => ({
                query: async (sql) => {
                    const text = String(sql).trim();
                    sqlLog.push(text);
                    if (text.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (text.includes('chat_storage_migrations') && text.includes('SELECT version')) {
                        return { rows: [{ version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    if (text.startsWith('SELECT id, source_checksum, version')) {
                        return { rows: [] };
                    }
                    if (text.startsWith('INSERT INTO chat_sessions')) {
                        counters.sessions++;
                        return { rows: [{ id: 'chat-session-id' }] };
                    }
                    if (text.startsWith('INSERT INTO chat_messages')) {
                        counters.messages++;
                        return { rows: [] };
                    }
                    return { rows: [] };
                },
                release: () => {},
            }),
            end: async () => {},
            _sqlLog: sqlLog,
            _counters: counters,
        };

        return {
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: testOptions.batchSize ?? 50,
            replaceExisting: false,
            pool: /** @type {import('pg').Pool} */ (mockPool),
            testOptions,
        };
    }

    test('batch size 1 inserts one message row per statement', async () => {
        const options = buildApplyOptions({ batchSize: 1 });
        const report = await runJsonlImport(options);
        expect(report.messagesImported).toBeGreaterThan(0);
        expect(options.pool._counters.messages).toBe(report.messagesImported);
    });

    test('larger batch preserves order and reduces insert statements', async () => {
        const options = buildApplyOptions({ batchSize: 3 });
        const report = await runJsonlImport(options);
        expect(report.messagesImported).toBeGreaterThan(0);
        expect(options.pool._counters.messages).toBeLessThan(report.messagesImported);
    });

    test('failure in later batch rolls back complete chat transaction', async () => {
        const options = buildApplyOptions({ batchSize: 2, failOnMessageIndex: 3 });
        const report = await runJsonlImport(options);
        expect(report.chatsFailed).toBeGreaterThan(0);
    });

    test('raw payload remains preserved by import', async () => {
        /** @type {any[]} */
        const insertedMessages = [];
        const mockPool = {
            connect: async () => ({
                query: async (sql, params = []) => {
                    const text = String(sql).trim();
                    if (text.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (text.includes('chat_storage_migrations') && text.includes('SELECT version')) {
                        return { rows: [{ version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    if (text.startsWith('SELECT id, source_checksum, version')) {
                        return { rows: [] };
                    }
                    if (text.startsWith('INSERT INTO chat_sessions')) {
                        return { rows: [{ id: 'chat-session-id' }] };
                    }
                    if (text.startsWith('INSERT INTO chat_messages')) {
                        for (let i = 8; i < params.length; i += 12) {
                            insertedMessages.push(JSON.parse(String(params[i])));
                        }
                        return { rows: [] };
                    }
                    return { rows: [] };
                },
                release: () => {},
            }),
            end: async () => {},
        };

        const report = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 2,
            replaceExisting: false,
            pool: /** @type {import('pg').Pool} */ (mockPool),
        });
        expect(report.messagesImported).toBeGreaterThan(0);
        expect(insertedMessages.length).toBeGreaterThan(0);
        expect(insertedMessages.some(message => message.custom_extension_field === 'fixture-value')).toBe(true);
    });
});

describe('import exit codes', () => {
    test('returns non-zero for failures and conflicts', () => {
        expect(computeImportExitCode(createEmptyReport({ chatsFailed: 1 }))).toBe(2);
        expect(computeImportExitCode(createEmptyReport({ chatsConflicted: 1 }))).toBe(3);
        expect(computeImportExitCode(createEmptyReport({ unresolvedGroupChats: 1, chatsFailed: 1 }))).toBe(2);
        expect(computeImportExitCode(createEmptyReport())).toBe(0);
    });
});

describe('relative path helper', () => {
    test('normalizes separators for reports', () => {
        const root = path.join(os.tmpdir(), 'st-root');
        const file = path.join(root, 'default-user', 'chats', 'A', 'chat.jsonl');
        const relative = toDataRootRelativePath(root, file);
        expect(relative).toBe('default-user/chats/A/chat.jsonl');
    });
});

describe('per-file read failure behavior', () => {
    test('continues import when one file read throws ENOENT', async () => {
        const failName = 'synthetic-group-chat.jsonl';
        const mockPool = {
            connect: async () => ({
                query: async (sql) => {
                    const text = String(sql).trim();
                    if (text.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (text.includes('chat_storage_migrations') && text.includes('SELECT version')) {
                        return { rows: [{ version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    if (text.startsWith('SELECT id, source_checksum, version')) {
                        return { rows: [] };
                    }
                    if (text.startsWith('INSERT INTO chat_sessions')) {
                        return { rows: [{ id: 'chat-session-id' }] };
                    }
                    return { rows: [] };
                },
                release: () => {},
            }),
            end: async () => {},
        };

        const report = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 2,
            replaceExisting: false,
            pool: /** @type {import('pg').Pool} */ (mockPool),
            readFile: (filePath) => {
                if (filePath.endsWith(failName)) {
                    /** @type {NodeJS.ErrnoException} */
                    const error = new Error('synthetic missing file');
                    error.code = 'ENOENT';
                    throw error;
                }
                return fs.readFileSync(filePath, 'utf8');
            },
        });

        expect(report.chatsFailed).toBeGreaterThan(0);
        expect(report.errors.some(error => error.category === 'file_not_found')).toBe(true);
        expect(report.chatsImported).toBeGreaterThan(0);
    });

    test('report hides absolute paths and private text in file read errors', async () => {
        const mockPool = {
            connect: async () => ({
                query: async (sql) => {
                    const text = String(sql).trim();
                    if (text.includes('to_regclass')) {
                        return { rows: [{ table_name: 'chat_storage_migrations' }] };
                    }
                    if (text.includes('chat_storage_migrations') && text.includes('SELECT version')) {
                        return { rows: [{ version: '002_add_postgres_chat_runtime_support' }] };
                    }
                    if (text.startsWith('SELECT id, source_checksum, version')) {
                        return { rows: [] };
                    }
                    if (text.startsWith('INSERT INTO chat_sessions')) {
                        return { rows: [{ id: 'chat-session-id' }] };
                    }
                    return { rows: [] };
                },
                release: () => {},
            }),
            end: async () => {},
        };

        const report = await runJsonlImport({
            mode: 'apply',
            dataRoot: fixtureRoot,
            handles: ['default-user'],
            batchSize: 2,
            replaceExisting: false,
            pool: /** @type {import('pg').Pool} */ (mockPool),
            readFile: () => {
                /** @type {NodeJS.ErrnoException} */
                const error = new Error('EACCES: C:\\Users\\Alice\\Private\\chat.jsonl /home/alice/private/chat.jsonl [private chat text]');
                error.code = 'EACCES';
                throw error;
            },
        });

        const errorEntry = report.errors.find(error => error.category === 'permission_denied');
        expect(errorEntry).toBeDefined();
        expect(errorEntry.message).toBe('Permission denied while reading source chat file');
        expect(JSON.stringify(report.errors)).not.toContain('C:\\Users\\Alice\\Private\\chat.jsonl');
        expect(JSON.stringify(report.errors)).not.toContain('/home/alice/private/chat.jsonl');
        expect(JSON.stringify(report.errors)).not.toContain('[private chat text]');
    });
});

describe('postgres config loading', () => {
    test('resolvePoolNumberOption prefers env over config over default', () => {
        expect(resolvePoolNumberOption('8', 17, 10, { min: 1 })).toBe(8);
        expect(resolvePoolNumberOption(undefined, 17, 10, { min: 1 })).toBe(17);
        expect(resolvePoolNumberOption(undefined, undefined, 10, { min: 1 })).toBe(10);
    });

    /**
     * @param {string} yaml
     * @param {Record<string, string | undefined>} envOverrides
     * @returns {{ connectionString: string, pool: { max: number, connectionTimeoutMillis: number, idleTimeoutMillis: number } }}
     */
    function runLoadConfigInIsolatedProcess(yaml, envOverrides) {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pg-config-'));
        const configPath = path.join(tempDir, 'config.yaml');
        fs.writeFileSync(configPath, yaml, 'utf8');

        const script = [
            'import { setConfigFilePath } from "./src/util.js";',
            'import { loadPostgresConfig } from "./src/chat-storage/postgres/postgres-config.js";',
            'setConfigFilePath(process.env.TMP_CONFIG_PATH);',
            'const cfg = loadPostgresConfig();',
            'console.log(JSON.stringify(cfg));',
        ].join('\n');

        const child = spawnSync(
            process.execPath,
            ['--input-type=module', '--eval', script],
            {
                cwd: repoRoot,
                env: {
                    ...process.env,
                    ...envOverrides,
                    TMP_CONFIG_PATH: configPath,
                },
                encoding: 'utf8',
            },
        );

        fs.rmSync(tempDir, { recursive: true, force: true });

        if (child.status !== 0) {
            throw new Error(`Child process failed: ${child.stderr || child.stdout}`);
        }

        return JSON.parse(child.stdout.trim());
    }

    test('DATABASE_URL + YAML pool max 17 without env override uses 17', () => {
        const cfg = runLoadConfigInIsolatedProcess(
            [
                'chatStorage:',
                '  postgres:',
                '    pool:',
                '      max: 17',
            ].join('\n'),
            {
                DATABASE_URL: 'postgres://user:pass@localhost:5432/synthetic',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_MAX: undefined,
            },
        );
        expect(cfg.connectionString).toBe('postgres://user:pass@localhost:5432/synthetic');
        expect(cfg.pool.max).toBe(17);
    });

    test('environment pool max overrides YAML pool max', () => {
        const cfg = runLoadConfigInIsolatedProcess(
            [
                'chatStorage:',
                '  postgres:',
                '    pool:',
                '      max: 17',
            ].join('\n'),
            {
                DATABASE_URL: 'postgres://user:pass@localhost:5432/synthetic',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_MAX: '8',
            },
        );
        expect(cfg.pool.max).toBe(8);
    });

    test('invalid environment pool max falls back to YAML value', () => {
        const cfg = runLoadConfigInIsolatedProcess(
            [
                'chatStorage:',
                '  postgres:',
                '    pool:',
                '      max: 17',
            ].join('\n'),
            {
                DATABASE_URL: 'postgres://user:pass@localhost:5432/synthetic',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_MAX: 'invalid',
            },
        );
        expect(cfg.pool.max).toBe(17);
    });

    test('invalid YAML and invalid env fall back to hard defaults', () => {
        const cfg = runLoadConfigInIsolatedProcess(
            [
                'chatStorage:',
                '  postgres:',
                '    pool:',
                '      max: nope',
                '      connectionTimeoutMillis: nope',
                '      idleTimeoutMillis: nope',
            ].join('\n'),
            {
                DATABASE_URL: 'postgres://user:pass@localhost:5432/synthetic',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_MAX: 'invalid',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_CONNECTIONTIMEOUTMILLIS: 'invalid',
            },
        );
        expect(cfg.pool.max).toBe(10);
        expect(cfg.pool.connectionTimeoutMillis).toBe(10000);
        expect(cfg.pool.idleTimeoutMillis).toBe(30000);
    });

    test('connection timeout env override beats YAML timeout', () => {
        const cfg = runLoadConfigInIsolatedProcess(
            [
                'chatStorage:',
                '  postgres:',
                '    pool:',
                '      connectionTimeoutMillis: 17000',
            ].join('\n'),
            {
                DATABASE_URL: 'postgres://user:pass@localhost:5432/synthetic',
                SILLYTAVERN_CHATSTORAGE_POSTGRES_POOL_CONNECTIONTIMEOUTMILLIS: '8000',
            },
        );
        expect(cfg.pool.connectionTimeoutMillis).toBe(8000);
    });
});
