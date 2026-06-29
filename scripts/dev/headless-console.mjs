import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
    CHAT_COMPLETION_MAIN_API,
    CHAT_COMPLETION_SOURCE_OPENROUTER,
    DEFAULT_BASE_URL,
    ENV_LOCAL,
    fetchHeadlessProviderStatus,
    findProjectRoot,
    readDotEnvFile,
    testHeadlessHealthEndpoint,
} from './dev-common.mjs';

const repoRoot = findProjectRoot();
let baseUrl = DEFAULT_BASE_URL;

const envPath = path.join(repoRoot, ENV_LOCAL);
if (fs.existsSync(envPath)) {
    try {
        const envVars = readDotEnvFile(repoRoot, ENV_LOCAL);
        if (envVars.SILLYTAVERN_BASE_URL?.trim()) {
            baseUrl = envVars.SILLYTAVERN_BASE_URL.trim();
        }
    } catch {
        // use default
    }
}

const healthOk = await testHeadlessHealthEndpoint(baseUrl);
if (!healthOk) {
    console.error(`Headless API is not reachable at ${baseUrl}`);
    console.error('Start Tavern first: npm run dev:local');
    process.exit(1);
}

const providerStatus = await fetchHeadlessProviderStatus(baseUrl);
if (!providerStatus?.configured) {
    console.error('Provider: configured false');
    console.error('');
    console.error('Headless generation needs HEADLESS_PROVIDER_* env vars on the running server process.');
    console.error('For local dev, check:');
    console.error('  1. OPENROUTER_MODEL is set in .env.local (valid OpenRouter model id)');
    console.error('  2. OPENROUTER_API_KEY is set in .env.local (not a placeholder)');
    console.error('  3. npm run dev:configure-provider');
    console.error('  4. Restart Tavern: npm run dev:local');
    console.error('  5. npm run dev:check');
    if (providerStatus?.missing?.length) {
        console.error('');
        console.error(`Server reports missing env: ${providerStatus.missing.join(', ')}`);
    }
    console.error('');
    console.error(`Expected settings: main_api=${CHAT_COMPLETION_MAIN_API}, chat_completion_source=${CHAT_COMPLETION_SOURCE_OPENROUTER}`);
    process.exit(1);
}

const demoScript = path.join(repoRoot, 'scripts', 'headless-demo-chat.mjs');
const extraArgs = process.argv.slice(2);
const child = spawn(process.execPath, [demoScript, '--base-url', baseUrl, ...extraArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
});

child.on('error', (error) => {
    console.error(`Failed to start headless console: ${error.message}`);
    process.exit(1);
});

child.on('exit', (code, signal) => {
    if (signal) {
        process.kill(process.pid, signal);
    } else {
        process.exit(code ?? 0);
    }
});
