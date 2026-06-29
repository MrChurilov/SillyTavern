import fs from 'node:fs';
import path from 'node:path';

import {
    CHAT_COMPLETION_MAIN_API,
    CHAT_COMPLETION_SOURCE_OPENROUTER,
    configureHeadlessOpenRouterProvider,
    DEFAULT_LLM_PROVIDER,
    ENV_LOCAL,
    findProjectRoot,
    maskSecret,
    OPENROUTER_SECRET_KEY,
    readDotEnvFile,
    validateOpenRouterDevEnv,
} from './dev-common.mjs';

const repoRoot = findProjectRoot();
const envPath = path.join(repoRoot, ENV_LOCAL);

if (!fs.existsSync(envPath)) {
    console.error(`Missing ${ENV_LOCAL}. Run: npm run dev:init`);
    process.exit(1);
}

/** @type {Record<string, string>} */
let envVars;
try {
    envVars = readDotEnvFile(repoRoot, ENV_LOCAL);
} catch (error) {
    console.error(`Failed to read ${ENV_LOCAL}:`, error instanceof Error ? error.message : error);
    process.exit(1);
}

const validation = validateOpenRouterDevEnv(envVars);
if (!validation.ok) {
    for (const message of validation.errors) {
        console.error(message);
    }
    if (validation.errors.some((message) => message.includes('OPENROUTER_MODEL'))) {
        console.error('Example: OPENROUTER_MODEL=google/gemma-2-9b-it');
        console.error('Use a valid model id from https://openrouter.ai/models');
    }
    process.exit(1);
}

const apiKey = envVars.OPENROUTER_API_KEY.trim();
const model = envVars.OPENROUTER_MODEL.trim();
const provider = (envVars.SILLYTAVERN_LLM_PROVIDER ?? DEFAULT_LLM_PROVIDER).trim();

try {
    configureHeadlessOpenRouterProvider(repoRoot, apiKey, model);
} catch (error) {
    console.error('Failed to configure headless OpenRouter provider:',
        error instanceof Error ? error.message : error);
    process.exit(1);
}

console.log(`LLM provider: ${provider}`);
console.log(`OpenRouter model: ${model}`);
console.log(`settings.json: main_api=${CHAT_COMPLETION_MAIN_API}, chat_completion_source=${CHAT_COMPLETION_SOURCE_OPENROUTER}`);
console.log(`secrets.json: ${OPENROUTER_SECRET_KEY} active entry written`);
console.log(`OpenRouter key: ${maskSecret(apiKey)}`);
console.log('Headless server env: HEADLESS_PROVIDER_* will be set when npm run dev:local starts Tavern');
