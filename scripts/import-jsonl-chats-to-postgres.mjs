#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { setConfigFilePath } from '../src/util.js';
import { createPostgresPool } from '../src/chat-storage/postgres/postgres-client.js';
import { loadPostgresConfig, sanitizePostgresErrorMessage } from '../src/chat-storage/postgres/postgres-config.js';
import {
    parseImportCliArgs,
    printImportCliUsage,
    resolveImportHandles,
} from '../src/chat-storage/postgres/jsonl-import-cli.js';
import {
    computeImportExitCode,
    printImportSummary,
    runJsonlImport,
} from '../src/chat-storage/postgres/jsonl-importer.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {string[]} argv
 * @returns {{ configPath: string, cliArgv: string[] }}
 */
function resolveConfigPath(argv) {
    let configPath = path.join(repoRoot, 'config.yaml');
    /** @type {string[]} */
    const cliArgv = [];

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--configPath') {
            const value = argv[++i];
            if (!value) {
                throw new Error('--configPath requires a file path');
            }
            configPath = path.resolve(value);
            continue;
        }
        cliArgv.push(token);
    }

    return { configPath, cliArgv };
}

async function main() {
    let resolvedArgs;
    try {
        resolvedArgs = resolveConfigPath(process.argv.slice(2));
    } catch (error) {
        console.error(`[chat-storage:import] ${sanitizePostgresErrorMessage(error)}`);
        printImportCliUsage();
        process.exitCode = 1;
        return;
    }

    setConfigFilePath(resolvedArgs.configPath);

    const parsed = parseImportCliArgs(resolvedArgs.cliArgv);
    if (!parsed.ok) {
        console.error(`[chat-storage:import] ${parsed.message}`);
        printImportCliUsage();
        process.exitCode = 1;
        return;
    }

    const args = parsed.value;
    if (args.help) {
        printImportCliUsage();
        process.exitCode = 0;
        return;
    }

    let pool;

    try {
        const config = loadPostgresConfig();
        pool = createPostgresPool(config);

        const handles = resolveImportHandles(args, args.dataRoot);
        if (handles.length === 0) {
            console.error('[chat-storage:import] No user handles found to import');
            process.exitCode = 1;
            return;
        }

        const report = await runJsonlImport({
            mode: args.mode,
            dataRoot: args.dataRoot,
            handles,
            batchSize: args.batchSize,
            replaceExisting: args.replaceExisting,
            pool,
        });

        printImportSummary(report);

        if (args.reportPath) {
            fs.writeFileSync(args.reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
            console.log(`[chat-storage:import] report written to ${args.reportPath}`);
        }

        process.exitCode = computeImportExitCode(report);
    } catch (error) {
        console.error(`[chat-storage:import] failed: ${sanitizePostgresErrorMessage(error)}`);
        process.exitCode = 1;
    } finally {
        if (pool) {
            await pool.end();
        }
    }
}

main();
