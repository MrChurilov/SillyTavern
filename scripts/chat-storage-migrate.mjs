#!/usr/bin/env node

import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { setConfigFilePath } from '../src/util.js';
import { createPostgresPool } from '../src/chat-storage/postgres/postgres-client.js';
import { loadPostgresConfig, sanitizePostgresErrorMessage } from '../src/chat-storage/postgres/postgres-config.js';
import { runMigrations } from '../src/chat-storage/postgres/migration-runner.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string[]} argv
 * @returns {{ configPath: string, help: boolean } | null}
 */
function parseArgs(argv) {
    let configPath = path.join(repoRoot, 'config.yaml');
    let help = false;

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--help' || token === '-h') {
            help = true;
        } else if (token === '--configPath') {
            const value = argv[++i];
            if (!value) {
                return null;
            }
            configPath = path.resolve(value);
        } else {
            return null;
        }
    }

    return { configPath, help };
}

function printUsage() {
    console.log('Usage: npm run chat-storage:migrate -- [--configPath <path>] [--help]');
}

async function main() {
    const parsed = parseArgs(process.argv.slice(2));
    if (!parsed) {
        printUsage();
        process.exitCode = 1;
        return;
    }
    if (parsed.help) {
        printUsage();
        process.exitCode = 0;
        return;
    }

    setConfigFilePath(parsed.configPath);

    let pool;

    try {
        const config = loadPostgresConfig();
        pool = createPostgresPool(config);
        const result = await runMigrations(pool);

        console.log(`[chat-storage:migrate] complete applied=${result.applied.length} skipped=${result.skipped.length}`);
        process.exitCode = 0;
    } catch (error) {
        console.error(`[chat-storage:migrate] failed: ${sanitizePostgresErrorMessage(error)}`);
        process.exitCode = 1;
    } finally {
        if (pool) {
            await pool.end();
        }
    }
}

main();
