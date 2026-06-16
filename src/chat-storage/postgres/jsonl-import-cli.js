import fs from 'node:fs';

import { listUserHandles } from './jsonl-discovery.js';

/**
 * @typedef {object} ImportCliArgs
 * @property {'dry-run' | 'apply' | null} mode
 * @property {string | null} dataRoot
 * @property {string | null} handle
 * @property {boolean} allUsers
 * @property {number} batchSize
 * @property {string | null} reportPath
 * @property {boolean} replaceExisting
 * @property {string | null} configPath
 * @property {boolean} help
 */

export const DEFAULT_BATCH_SIZE = 50;
export const MAX_BATCH_SIZE = 1000;

/**
 * @param {string[]} argv
 * @returns {{ ok: true, value: ImportCliArgs } | { ok: false, message: string }}
 */
export function parseImportCliArgs(argv) {
    /** @type {ImportCliArgs} */
    const args = {
        mode: null,
        dataRoot: null,
        handle: null,
        allUsers: false,
        batchSize: DEFAULT_BATCH_SIZE,
        reportPath: null,
        replaceExisting: false,
        configPath: null,
        help: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const token = argv[index];

        switch (token) {
            case '--help':
            case '-h':
                args.help = true;
                break;
            case '--dry-run':
                if (args.mode) {
                    return { ok: false, message: '--dry-run and --apply are mutually exclusive' };
                }
                args.mode = 'dry-run';
                break;
            case '--apply':
                if (args.mode) {
                    return { ok: false, message: '--dry-run and --apply are mutually exclusive' };
                }
                args.mode = 'apply';
                break;
            case '--data-root': {
                const value = argv[++index];
                if (!value) {
                    return { ok: false, message: '--data-root requires a path argument' };
                }
                args.dataRoot = value;
                break;
            }
            case '--handle': {
                const value = argv[++index];
                if (!value) {
                    return { ok: false, message: '--handle requires a value' };
                }
                args.handle = value;
                break;
            }
            case '--all-users':
                args.allUsers = true;
                break;
            case '--batch-size': {
                const value = argv[++index];
                const parsed = Number(value);
                const isWhole = Number.isInteger(parsed);
                if (!value || Number.isNaN(parsed) || !isWhole || parsed < 1 || parsed > MAX_BATCH_SIZE) {
                    return { ok: false, message: `--batch-size requires an integer between 1 and ${MAX_BATCH_SIZE}` };
                }
                args.batchSize = parsed;
                break;
            }
            case '--configPath': {
                const value = argv[++index];
                if (!value) {
                    return { ok: false, message: '--configPath requires a file path' };
                }
                args.configPath = value;
                break;
            }
            case '--report': {
                const value = argv[++index];
                if (!value) {
                    return { ok: false, message: '--report requires a file path' };
                }
                args.reportPath = value;
                break;
            }
            case '--replace-existing':
                args.replaceExisting = true;
                break;
            default:
                return { ok: false, message: `Unknown argument: ${token}` };
        }
    }

    if (args.help) {
        return { ok: true, value: args };
    }

    if (!args.mode) {
        return { ok: false, message: 'Specify exactly one mode: --dry-run or --apply' };
    }

    if (!args.dataRoot) {
        return { ok: false, message: '--data-root is required' };
    }

    if (!fs.existsSync(args.dataRoot)) {
        return { ok: false, message: `Data root does not exist: ${args.dataRoot}` };
    }

    if (!args.allUsers && !args.handle) {
        return { ok: false, message: 'Specify --handle <handle> or --all-users' };
    }

    if (args.allUsers && args.handle) {
        return { ok: false, message: '--handle and --all-users are mutually exclusive' };
    }

    return { ok: true, value: args };
}

export function printImportCliUsage() {
    console.log('Import SillyTavern JSONL chats into PostgreSQL (does not modify JSONL files).');
    console.log('');
    console.log('Usage: npm run chat-storage:import-jsonl -- [options]');
    console.log('');
    console.log('Modes (required, mutually exclusive):');
    console.log('  --dry-run              Analyze and report without writing');
    console.log('  --apply                Import chats into PostgreSQL');
    console.log('');
    console.log('Options:');
    console.log('  --data-root <path>     SillyTavern data directory (DATA_ROOT)');
    console.log('  --handle <handle>      Import a single user handle');
    console.log('  --all-users            Import all user directories under data root');
    console.log(`  --batch-size <n>       Message INSERT batch size (1-${MAX_BATCH_SIZE}, default: ${DEFAULT_BATCH_SIZE})`);
    console.log('  --configPath <path>    Optional config.yaml path');
    console.log('  --replace-existing     Replace chats when source checksum changed');
    console.log('  --report <file>        Write full JSON report to file');
    console.log('  --help, -h             Show this help');
    console.log('');
    console.log('Environment:');
    console.log('  DATABASE_URL           PostgreSQL connection string (required for apply/dry-run DB checks)');
    console.log('');
    console.log('Exit codes:');
    console.log('  0  Success (no failures or conflicts)');
    console.log('  1  Invalid arguments or configuration');
    console.log('  2  Import failures');
    console.log('  3  Checksum conflicts without --replace-existing');
}

/**
 * @param {ImportCliArgs} args
 * @param {string} dataRoot
 * @returns {string[]}
 */
export function resolveImportHandles(args, dataRoot) {
    if (args.handle) {
        return [args.handle];
    }

    return listUserHandles(dataRoot);
}
