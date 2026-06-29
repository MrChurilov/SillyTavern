#!/usr/bin/env node

import process from 'node:process';

import pg from 'pg';

import { PostgresChatStore } from '../src/chat-storage/providers/postgres-chat-store.js';
import { sanitizePostgresErrorMessage } from '../src/chat-storage/postgres/postgres-config.js';
import { runMigrations } from '../src/chat-storage/postgres/migration-runner.js';
import { ChatNotFoundError } from '../src/chat-storage/chat-storage-errors.js';

const { Pool } = pg;

/**
 * @returns {string}
 */
function createSchemaName() {
    return `chat_smoke_${Math.random().toString(36).slice(2, 10)}`;
}

async function main() {
    const testDatabaseUrl = process.env.TEST_DATABASE_URL;
    if (!testDatabaseUrl) {
        console.error('[chat-storage:smoke-postgres] TEST_DATABASE_URL is required');
        process.exitCode = 1;
        return;
    }
    if (process.env.DATABASE_URL && testDatabaseUrl === process.env.DATABASE_URL) {
        console.error('[chat-storage:smoke-postgres] TEST_DATABASE_URL must not equal DATABASE_URL');
        process.exitCode = 1;
        return;
    }

    const schemaName = createSchemaName();
    /** @type {import('pg').Pool | null} */
    let adminPool = null;
    /** @type {import('pg').Pool | null} */
    let pool = null;
    /** @type {PostgresChatStore | null} */
    let store = null;

    try {
        adminPool = new Pool({
            connectionString: testDatabaseUrl,
            max: 2,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
        });
        const adminClient = await adminPool.connect();
        try {
            await adminClient.query(`CREATE SCHEMA "${schemaName}"`);
        } finally {
            adminClient.release();
        }

        pool = new Pool({
            connectionString: testDatabaseUrl,
            max: 5,
            connectionTimeoutMillis: 10_000,
            idleTimeoutMillis: 30_000,
            options: `-c search_path=${schemaName},public`,
        });

        await runMigrations(pool);
        store = new PostgresChatStore({ pool });

        const ref = {
            handle: 'smoke-user',
            scope: 'character',
            scopeId: 'SmokeChar',
            chatId: `smoke-${Date.now()}`,
        };
        const header = { chat_metadata: { integrity: 'smoke' }, user_name: 'unused', character_name: 'unused' };
        await store.createChat(ref, header, {
            initialMessages: [{ mes: '[smoke user]', is_user: true, send_date: new Date().toISOString() }],
        });
        await store.appendMessages(ref, [{ mes: '[smoke assistant]', is_user: false, send_date: new Date().toISOString() }]);

        const loaded = await store.getChat(ref);
        if (loaded.messages.length !== 2) {
            throw new Error('Smoke chat load message count mismatch');
        }

        const scopeRef = { handle: ref.handle, scope: ref.scope, scopeId: ref.scopeId };
        const listed = await store.listChats(scopeRef);
        if (!listed.items.some(item => item.file_id === ref.chatId)) {
            throw new Error('Smoke list did not include created chat');
        }

        const searched = await store.searchChats(scopeRef, { query: 'smoke' });
        if (!searched.items.some(item => item.file_id === ref.chatId)) {
            throw new Error('Smoke search did not include created chat');
        }

        const exportLines = [loaded.header, ...loaded.messages].map(line => JSON.stringify(line)).join('\n');
        const reparsed = exportLines.split('\n').filter(Boolean).map(line => JSON.parse(line));
        if (reparsed.length !== 3) {
            throw new Error('Smoke export line count mismatch');
        }

        await store.deleteChat(ref);
        let deletedWithNotFound = false;
        try {
            await store.getChat(ref);
        } catch (error) {
            if (error instanceof ChatNotFoundError) {
                deletedWithNotFound = true;
            } else {
                throw error;
            }
        }
        if (!deletedWithNotFound) {
            throw new Error('Smoke delete did not remove chat');
        }

        console.log('[chat-storage:smoke-postgres] OK');
    } catch (error) {
        console.error('[chat-storage:smoke-postgres] FAILED:', sanitizePostgresErrorMessage(error));
        process.exitCode = 1;
    } finally {
        if (store) {
            await store.shutdown();
        }
        if (pool) {
            await pool.end();
        }
        if (adminPool) {
            const adminClient = await adminPool.connect();
            try {
                await adminClient.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
            } finally {
                adminClient.release();
            }
            await adminPool.end();
        }
    }
}

await main();
