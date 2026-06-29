import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
    checkDockerAvailable,
    DEFAULT_BASE_URL,
    DEFAULT_LLM_PROVIDER,
    ENV_LOCAL,
    findProjectRoot,
    initializeLocalDevReplicaSet,
    isPortListening,
    MONGO_HOST_PORT,
    readDotEnvFile,
    REPLICA_SET,
    resolveLocalDevEnv,
    runDevScript,
    sanitizeEnv,
    startLocalDevMongoContainer,
    testMongoPing,
    testMongoTransaction,
    validateOpenRouterDevEnv,
    waitForMongoPrimary,
} from './dev-common.mjs';

const repoRoot = findProjectRoot();
const serverScript = path.join(repoRoot, 'server.js');
const envPath = path.join(repoRoot, ENV_LOCAL);

if (!fs.existsSync(envPath)) {
    console.error(`Missing ${ENV_LOCAL}. Run: npm run dev:init`);
    process.exit(1);
}

if (!fs.existsSync(serverScript)) {
    console.error(`Server entry not found: ${serverScript}`);
    process.exit(1);
}

/** @type {Record<string, string>} */
let envVars;
try {
    envVars = readDotEnvFile(repoRoot, ENV_LOCAL);
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
}

const validation = validateOpenRouterDevEnv(envVars);
if (!validation.ok) {
    for (const message of validation.errors) {
        console.error(message);
    }
    if (validation.errors.some((message) => message.includes('OPENROUTER_MODEL'))) {
        console.error('Set OPENROUTER_MODEL in .env.local. Example: OPENROUTER_MODEL=<model-id-from-openrouter>');
    }
    process.exit(1);
}

let config;
try {
    config = resolveLocalDevEnv(repoRoot);
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
}

const baseUrl = config.baseUrl || DEFAULT_BASE_URL;
const port = Number(new URL(baseUrl).port || '8000');

if (await isPortListening(port)) {
    console.error(`Port ${port} is already in use. Stop the process using it before starting Tavern.`);
    console.error(`Configured base URL: ${baseUrl}`);
    process.exit(1);
}

if (!checkDockerAvailable()) {
    console.error('Docker is not available. Start Docker Desktop (or the Docker daemon) and try again.');
    process.exit(1);
}

try {
    startLocalDevMongoContainer();
    initializeLocalDevReplicaSet();
    await waitForMongoPrimary();
} catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
}

if (!testMongoPing(repoRoot, config.mongoUrl)) {
    console.error('MongoDB ping failed from host.');
    process.exit(1);
}

if (!testMongoTransaction(repoRoot, config.mongoUrl)) {
    console.error('MongoDB transaction check failed.');
    process.exit(1);
}

const configureExit = runDevScript(repoRoot, 'configure-headless-provider.mjs');
if (configureExit !== 0) {
    process.exit(configureExit);
}

const childEnv = sanitizeEnv(process.env, {
    SILLYTAVERN_CHATSTORAGE_DRIVER: config.chatDriver,
    MONGODB_URL: config.mongoUrl,
    SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME: config.databaseName,
    ...config.headlessProviderEnv,
});

const compassUrl = `mongodb://127.0.0.1:${MONGO_HOST_PORT}/?replicaSet=${REPLICA_SET}&directConnection=true`;
const llmProvider = (envVars.SILLYTAVERN_LLM_PROVIDER ?? DEFAULT_LLM_PROVIDER).trim();

console.log('');
console.log('MongoDB: OK');
console.log(`Replica set: ${REPLICA_SET} PRIMARY`);
console.log(`Chat storage driver: ${config.chatDriver}`);
console.log(`Database: ${config.databaseName}`);
console.log(`LLM provider: ${llmProvider === DEFAULT_LLM_PROVIDER ? 'OpenRouter' : llmProvider}`);
console.log(`OpenRouter model: ${config.openRouterModel}`);
console.log('OpenRouter key: configured');
console.log(`Tavern: ${baseUrl}`);
console.log('Console client: npm run dev:console');
console.log(`MongoDB Compass: ${compassUrl}`);
console.log('');
console.log('Press Ctrl+C to stop the server.');
console.log('');

const child = spawn(process.execPath, [serverScript, '--disableCsrf'], {
    cwd: repoRoot,
    env: childEnv,
    stdio: 'inherit',
});

child.on('error', (error) => {
    console.error('');
    console.error('Failed to start SillyTavern server.');
    console.error(`Command: ${process.execPath} ${serverScript}`);
    console.error(`cwd: ${repoRoot}`);
    console.error(`Error: ${error.message}`);
    console.error('');
    console.error('Fallback — run manually from the project root:');
    console.error(`  SILLYTAVERN_CHATSTORAGE_DRIVER=${config.chatDriver} MONGODB_URL=${config.mongoUrl} SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME=${config.databaseName} HEADLESS_PROVIDER_BASE_URL=${config.headlessProviderEnv.HEADLESS_PROVIDER_BASE_URL} HEADLESS_PROVIDER_MODEL=${config.headlessProviderEnv.HEADLESS_PROVIDER_MODEL} node server.js --disableCsrf`);
    process.exit(1);
});

child.on('exit', (code, signal) => {
    if (signal) {
        process.kill(process.pid, signal);
    } else {
        process.exit(code ?? 0);
    }
});
