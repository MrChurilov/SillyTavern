import fs from 'node:fs';
import path from 'node:path';

import {
    DEFAULT_USER_HANDLE,
    ENV_LOCAL,
    findProjectRoot,
    getUserSecretsPath,
    isOpenRouterKeyPlaceholder,
    isValidOpenRouterKeyFormat,
    maskSecret,
    OPENROUTER_SECRET_KEY,
    readDotEnvFile,
    writeOpenRouterSecretFile,
} from './dev-common.mjs';

const repoRoot = findProjectRoot();
const envPath = path.join(repoRoot, ENV_LOCAL);

if (!fs.existsSync(envPath)) {
    console.error(`Missing ${ENV_LOCAL}. Run: npm run dev:init`);
    process.exit(1);
}

let apiKey;
try {
    const envVars = readDotEnvFile(repoRoot, ENV_LOCAL);
    apiKey = (envVars.OPENROUTER_API_KEY ?? '').trim();
} catch (error) {
    console.error(`Failed to read ${ENV_LOCAL}:`, error instanceof Error ? error.message : error);
    process.exit(1);
}

if (isOpenRouterKeyPlaceholder(apiKey)) {
    console.error(`OPENROUTER_API_KEY is missing or still a placeholder in ${ENV_LOCAL}.`);
    console.error('Edit .env.local and set a real OpenRouter key, then re-run this command.');
    process.exit(1);
}

if (!isValidOpenRouterKeyFormat(apiKey)) {
    console.error('OPENROUTER_API_KEY does not look like an OpenRouter key (expected prefix sk-or-).');
    process.exit(1);
}

const secretsPath = getUserSecretsPath(repoRoot);

try {
    writeOpenRouterSecretFile(secretsPath, apiKey);
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
}

console.log(`OpenRouter secret written to data/${DEFAULT_USER_HANDLE}/secrets.json (field: ${OPENROUTER_SECRET_KEY})`);
console.log(`OpenRouter key: ${maskSecret(apiKey)}`);
