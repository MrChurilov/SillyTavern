import fs from 'node:fs';
import path from 'node:path';

import {
    CHAT_COMPLETION_MAIN_API,
    CHAT_COMPLETION_SOURCE_OPENROUTER,
    checkDockerAvailable,
    checkDockerCli,
    checkNpm,
    checkNode,
    DEFAULT_BASE_URL,
    DEFAULT_LLM_PROVIDER,
    ENV_LOCAL,
    fetchHeadlessProviderStatus,
    findProjectRoot,
    getMongoContainerConfigIssues,
    getMongoContainerState,
    getOpenRouterSecretFromFile,
    getUserSecretsPath,
    getUserSettingsPath,
    hasLeadingBom,
    inspectOpenRouterChatCompletionSettings,
    isMongoReplicaSetPrimary,
    isOpenRouterKeyPlaceholder,
    isOpenRouterModelPlaceholder,
    isPortListening,
    loadUserSettings,
    maskSecret,
    MONGO_CONTAINER_NAME,
    readDotEnvFile,
    readJsonSafe,
    REPLICA_SET,
    resolveLocalDevEnv,
    testHeadlessCharactersEndpoint,
    testHeadlessHealthEndpoint,
    testMongoPing,
    testMongoTransaction,
} from './dev-common.mjs';

const requireServer = process.argv.includes('--require-server');

const repoRoot = findProjectRoot();
let failures = 0;
let warnings = 0;

/**
 * @param {string} label
 * @param {boolean} ok
 * @param {string} [detail]
 */
function report(label, ok, detail = '') {
    if (ok) {
        console.log(`[OK] ${label}`);
        if (detail) {
            console.log(`     ${detail}`);
        }
    } else {
        console.log(`[FAIL] ${label}`);
        if (detail) {
            console.log(`       ${detail}`);
        }
        failures++;
    }
}

/**
 * @param {string} label
 * @param {string} [detail]
 */
function warn(label, detail = '') {
    console.log(`[WARN] ${label}`);
    if (detail) {
        console.log(`       ${detail}`);
    }
    warnings++;
}

console.log('Local stack diagnostics');
if (requireServer) {
    console.log('Mode: --require-server (Tavern must be running)');
}
console.log('');

const nodeVersion = process.versions.node;
report('Node.js', checkNode(), `v${nodeVersion} (requires >= 20)`);
report('npm', checkNpm());
report('Docker CLI', checkDockerCli());
const dockerOk = checkDockerAvailable();
report('Docker daemon', dockerOk, dockerOk ? '' : 'Start Docker Desktop or the Docker daemon');

const container = getMongoContainerState();
const containerRunning = dockerOk && container.exists && container.running;
report(`Container ${MONGO_CONTAINER_NAME} running`, containerRunning);

if (container.exists) {
    const issues = getMongoContainerConfigIssues(container);
    report('Container configuration', issues.length === 0, issues.join('; '));
}

const primaryOk = containerRunning && isMongoReplicaSetPrimary();
report(`Replica set ${REPLICA_SET} PRIMARY`, primaryOk);

let config;
try {
    config = resolveLocalDevEnv(repoRoot);
} catch {
    config = undefined;
}

const mongoUrl = config?.mongoUrl;

let pingOk = false;
if (primaryOk && mongoUrl) {
    try {
        pingOk = testMongoPing(repoRoot, mongoUrl);
    } catch {
        pingOk = false;
    }
}
report('Mongo host ping', pingOk);

let txnOk = false;
if (pingOk && mongoUrl) {
    try {
        txnOk = testMongoTransaction(repoRoot, mongoUrl);
    } catch {
        txnOk = false;
    }
}
report('Mongo transaction support', txnOk);

const envPath = path.join(repoRoot, ENV_LOCAL);
const envExists = fs.existsSync(envPath);
report(`${ENV_LOCAL} exists`, envExists, envExists ? '' : 'Run: npm run dev:init');

/** @type {Record<string, string>} */
let envVars = {};
if (envExists) {
    try {
        envVars = readDotEnvFile(repoRoot, ENV_LOCAL);
    } catch {
        envVars = {};
    }
}

const llmProvider = (envVars.SILLYTAVERN_LLM_PROVIDER ?? DEFAULT_LLM_PROVIDER).trim();
report('SILLYTAVERN_LLM_PROVIDER=openrouter', llmProvider === DEFAULT_LLM_PROVIDER,
    llmProvider === DEFAULT_LLM_PROVIDER ? llmProvider : `Found: ${llmProvider || '(empty)'}`);

const envKey = (envVars.OPENROUTER_API_KEY ?? '').trim();
const openRouterKeyConfigured = !isOpenRouterKeyPlaceholder(envKey);
report('OPENROUTER_API_KEY in .env.local', openRouterKeyConfigured,
    openRouterKeyConfigured ? maskSecret(envKey) : 'Set a real key (not placeholder)');

const envModel = (envVars.OPENROUTER_MODEL ?? '').trim();
const openRouterModelConfigured = !isOpenRouterModelPlaceholder(envModel);
report('OPENROUTER_MODEL in .env.local', openRouterModelConfigured,
    openRouterModelConfigured ? envModel : 'Set a valid OpenRouter model id (not placeholder)');

const secretsPath = getUserSecretsPath(repoRoot);
const secretsExists = fs.existsSync(secretsPath);
report('secrets.json exists', secretsExists, secretsExists ? '' : 'Run: npm run dev:configure-provider');

let secretsJsonOk = false;
let secretsBomFree = false;
if (secretsExists) {
    secretsBomFree = !hasLeadingBom(secretsPath);
    report('secrets.json has no BOM', secretsBomFree, secretsBomFree ? '' : 'Re-run: npm run dev:configure-provider');
    try {
        readJsonSafe(secretsPath);
        secretsJsonOk = true;
    } catch {
        secretsJsonOk = false;
    }
    report('secrets.json valid JSON', secretsJsonOk);
} else {
    report('secrets.json has no BOM', false, 'File missing');
    report('secrets.json valid JSON', false, 'File missing');
}

const secretValue = getOpenRouterSecretFromFile(secretsPath);
const activeOpenRouter = Boolean(secretValue?.trim());
report('api_key_openrouter active entry', activeOpenRouter,
    activeOpenRouter ? maskSecret(secretValue) : 'Run: npm run dev:configure-provider');

const settingsPath = getUserSettingsPath(repoRoot);
const settingsExists = fs.existsSync(settingsPath);
report('settings.json exists', settingsExists, settingsExists ? '' : 'Run: npm run dev:configure-provider');

if (settingsExists && openRouterModelConfigured) {
    try {
        const settings = loadUserSettings(repoRoot);
        const inspected = inspectOpenRouterChatCompletionSettings(settings, envModel);
        report(`settings.json main_api=${CHAT_COMPLETION_MAIN_API}`, inspected.mainApiOk,
            inspected.mainApiOk ? inspected.mainApi : `Found: ${inspected.mainApi || '(empty)'}`);
        report(`settings.json chat_completion_source=${CHAT_COMPLETION_SOURCE_OPENROUTER}`, inspected.sourceOk,
            inspected.sourceOk ? inspected.source : `Found: ${inspected.source || '(empty)'}`);
        report('settings.json openrouter_model matches OPENROUTER_MODEL', inspected.modelOk,
            inspected.modelOk ? inspected.model : `Found: ${inspected.model || '(empty)'}`);
    } catch (error) {
        report('settings.json OpenRouter configuration', false,
            error instanceof Error ? error.message : String(error));
    }
} else if (!settingsExists) {
    report(`settings.json main_api=${CHAT_COMPLETION_MAIN_API}`, false, 'File missing');
    report(`settings.json chat_completion_source=${CHAT_COMPLETION_SOURCE_OPENROUTER}`, false, 'File missing');
    report('settings.json openrouter_model matches OPENROUTER_MODEL', false, 'File missing');
}

const baseUrl = config?.baseUrl || DEFAULT_BASE_URL;
const port = Number(new URL(baseUrl).port || '8000');
const portListening = await isPortListening(port);

if (!portListening) {
    if (requireServer) {
        report(`Port ${port} listening`, false, 'Tavern is not running');
    } else {
        warn('Tavern is not running yet', `Port ${port} is not listening (start with npm run dev:local)`);
    }
} else {
    report(`Port ${port} listening`, true);
}

let headlessHealthOk = false;
if (portListening) {
    headlessHealthOk = await testHeadlessHealthEndpoint(baseUrl);
    report('Headless API /api/headless/health', headlessHealthOk,
        headlessHealthOk ? '' : 'Endpoint did not return ok');
} else if (requireServer) {
    report('Headless API /api/headless/health', false, 'Skipped because server is not listening');
} else {
    warn('Headless API /api/headless/health skipped', 'Server is not listening (start with npm run dev:local)');
}

let headlessCharactersOk = false;
if (portListening) {
    headlessCharactersOk = await testHeadlessCharactersEndpoint(baseUrl);
    report('Headless API /api/headless/characters', headlessCharactersOk,
        headlessCharactersOk ? '' : 'Endpoint did not return success');
} else if (requireServer) {
    report('Headless API /api/headless/characters', false, 'Skipped because server is not listening');
} else {
    warn('Headless API /api/headless/characters skipped', 'Server is not listening (start with npm run dev:local)');
}

if (portListening) {
    const providerStatus = await fetchHeadlessProviderStatus(baseUrl);
    if (providerStatus) {
        report('Headless provider configured (/api/headless/provider/status)', providerStatus.configured,
            providerStatus.configured
                ? `model: ${providerStatus.provider?.model ?? '(unknown)'}`
                : `missing: ${providerStatus.missing.join(', ') || '(invalid env)'}`);
    } else if (requireServer) {
        report('Headless provider configured (/api/headless/provider/status)', false, 'Could not read provider status');
    } else {
        warn('Headless provider status skipped', 'Could not read /api/headless/provider/status');
    }
} else if (requireServer) {
    report('Headless provider configured (/api/headless/provider/status)', false, 'Skipped because server is not listening');
} else {
    warn('Headless provider status skipped', 'Server is not listening (start with npm run dev:local)');
}

console.log('');
if (failures === 0) {
    if (warnings > 0) {
        console.log(`Prerequisites OK (${warnings} warning(s) — optional checks).`);
    } else {
        console.log('All checks passed.');
    }
    process.exit(0);
}

console.log(`${failures} check(s) failed.`);
process.exit(1);
