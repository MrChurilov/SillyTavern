import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MONGO_CONTAINER_NAME = 'sillytavern-mongo-test';
export const MONGO_IMAGE = 'mongo:7';
export const MONGO_HOST_PORT = '27018';
export const MONGO_VOLUME = 'sillytavern-mongo-test-data';
export const REPLICA_SET = 'rs0';
export const OPENROUTER_SECRET_KEY = 'api_key_openrouter';
export const LOCAL_DEV_BOOTSTRAP_LABEL = 'Local dev bootstrap';
export const DEFAULT_MONGO_URL = 'mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true';
export const DEFAULT_DATABASE_NAME = 'sillytavern_dev';
export const DEFAULT_BASE_URL = 'http://127.0.0.1:8000';
export const DEFAULT_USER_HANDLE = 'default-user';
export const ENV_LOCAL = '.env.local';
export const ENV_EXAMPLE = '.env.example';
export const SETTINGS_FILE = 'settings.json';
export const DEFAULT_LLM_PROVIDER = 'openrouter';
export const OPENROUTER_PROVIDER_BASE_URL = 'https://openrouter.ai/api/v1';
export const CHAT_COMPLETION_MAIN_API = 'openai';
export const CHAT_COMPLETION_SOURCE_OPENROUTER = 'openrouter';
export const OPENROUTER_WEBSITE_MODEL_PLACEHOLDER = 'OR_Website';

const OPENROUTER_PLACEHOLDERS = new Set([
    'sk-or-v1-PASTE_YOUR_KEY_HERE',
    'sk-or-v1-your-real-key-here',
    'PASTE_YOUR_KEY_HERE',
    'YOUR_KEY_HERE',
    'CHANGE_ME',
    'changeme',
    'replace-me',
    'REPLACE_ME',
]);

const OPENROUTER_MODEL_PLACEHOLDERS = new Set([
    'openrouter-model-id-here',
    'openrouter/auto',
    'your-model-here',
    'YOUR_MODEL_HERE',
    'CHANGE_ME',
    'changeme',
    'replace-me',
    'REPLACE_ME',
    OPENROUTER_WEBSITE_MODEL_PLACEHOLDER,
]);

/**
 * @param {string} [fromDir]
 * @returns {string}
 */
export function findProjectRoot(fromDir) {
    let dir = fromDir ?? path.dirname(fileURLToPath(import.meta.url));
    for (;;) {
        if (fs.existsSync(path.join(dir, 'package.json')) && fs.existsSync(path.join(dir, 'server.js'))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) {
            throw new Error('Could not find SillyTavern project root');
        }
        dir = parent;
    }
}

/**
 * @param {string} text
 * @returns {string}
 */
export function stripBom(text) {
    return text.replace(/^\uFEFF/, '');
}

/**
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
export function parseDotEnv(text) {
    /** @type {Record<string, string>} */
    const vars = {};
    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) {
            continue;
        }
        const eqIndex = line.indexOf('=');
        if (eqIndex < 1) {
            continue;
        }
        const key = line.slice(0, eqIndex).trim();
        let value = line.slice(eqIndex + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"')) ||
            (value.startsWith("'") && value.endsWith("'"))
        ) {
            value = value.slice(1, -1);
        }
        vars[key] = value;
    }
    return vars;
}

/**
 * @param {string} repoRoot
 * @param {string} [envFile]
 * @returns {Record<string, string>}
 */
export function readDotEnvFile(repoRoot, envFile = ENV_LOCAL) {
    const filePath = path.join(repoRoot, envFile);
    if (!fs.existsSync(filePath)) {
        throw new Error(`Env file not found: ${filePath}`);
    }
    const text = fs.readFileSync(filePath, 'utf8');
    return parseDotEnv(text);
}

/**
 * @param {string} apiKey
 * @returns {string}
 */
export function maskSecret(apiKey) {
    if (!apiKey || !apiKey.trim()) {
        return '(empty)';
    }
    if (apiKey.length <= 12) {
        return '***';
    }
    return `${apiKey.slice(0, 8)}...${apiKey.slice(-4)}`;
}

/**
 * @param {string} apiKey
 * @returns {boolean}
 */
export function isOpenRouterKeyPlaceholder(apiKey) {
    if (!apiKey || !apiKey.trim()) {
        return true;
    }
    const normalized = apiKey.trim();
    if (OPENROUTER_PLACEHOLDERS.has(normalized)) {
        return true;
    }
    if (/your[-_]?real[-_]?key/i.test(normalized)) {
        return true;
    }
    return false;
}

/**
 * @param {string} apiKey
 * @returns {boolean}
 */
export function isValidOpenRouterKeyFormat(apiKey) {
    return typeof apiKey === 'string' && apiKey.trim().startsWith('sk-or-');
}

/**
 * @param {string} model
 * @returns {boolean}
 */
export function isOpenRouterModelPlaceholder(model) {
    if (!model || !model.trim()) {
        return true;
    }
    const normalized = model.trim();
    if (OPENROUTER_MODEL_PLACEHOLDERS.has(normalized)) {
        return true;
    }
    if (/model[-_]?id[-_]?here/i.test(normalized)) {
        return true;
    }
    if (/your[-_]?model/i.test(normalized)) {
        return true;
    }
    return false;
}

/**
 * @param {Record<string, string>} envVars
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateOpenRouterDevEnv(envVars) {
    /** @type {string[]} */
    const errors = [];
    const provider = (envVars.SILLYTAVERN_LLM_PROVIDER ?? DEFAULT_LLM_PROVIDER).trim();
    if (provider !== DEFAULT_LLM_PROVIDER) {
        errors.push(`SILLYTAVERN_LLM_PROVIDER must be "${DEFAULT_LLM_PROVIDER}" (found: ${provider || '(empty)'})`);
    }

    const apiKey = (envVars.OPENROUTER_API_KEY ?? '').trim();
    if (isOpenRouterKeyPlaceholder(apiKey)) {
        errors.push('OPENROUTER_API_KEY is missing or still a placeholder in .env.local');
    } else if (!isValidOpenRouterKeyFormat(apiKey)) {
        errors.push('OPENROUTER_API_KEY does not look like an OpenRouter key (expected prefix sk-or-)');
    }

    const model = (envVars.OPENROUTER_MODEL ?? '').trim();
    if (isOpenRouterModelPlaceholder(model)) {
        errors.push('OPENROUTER_MODEL is missing or still a placeholder in .env.local');
    }

    return { ok: errors.length === 0, errors };
}

/**
 * @param {string} apiKey
 * @param {string} model
 * @returns {Record<string, string>}
 */
export function buildHeadlessProviderEnvOverrides(apiKey, model) {
    return {
        HEADLESS_PROVIDER_TYPE: 'openai-compatible',
        HEADLESS_PROVIDER_BASE_URL: OPENROUTER_PROVIDER_BASE_URL,
        HEADLESS_PROVIDER_MODEL: model.trim(),
        HEADLESS_PROVIDER_API_KEY: apiKey.trim(),
    };
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function getUserDataDir(repoRoot) {
    return path.join(repoRoot, 'data', DEFAULT_USER_HANDLE);
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function getUserSettingsPath(repoRoot) {
    return path.join(getUserDataDir(repoRoot), SETTINGS_FILE);
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function getUserSecretsPath(repoRoot) {
    return path.join(getUserDataDir(repoRoot), 'secrets.json');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function getDefaultSettingsTemplatePath(repoRoot) {
    return path.join(repoRoot, 'default', 'content', SETTINGS_FILE);
}

/**
 * @param {string} repoRoot
 * @returns {Record<string, unknown>}
 */
export function loadUserSettings(repoRoot) {
    const settingsPath = getUserSettingsPath(repoRoot);
    if (fs.existsSync(settingsPath)) {
        return /** @type {Record<string, unknown>} */ (readJsonSafe(settingsPath));
    }

    const templatePath = getDefaultSettingsTemplatePath(repoRoot);
    if (fs.existsSync(templatePath)) {
        return /** @type {Record<string, unknown>} */ (readJsonSafe(templatePath));
    }

    return {};
}

/**
 * @param {Record<string, unknown>} settings
 * @param {string} model
 * @returns {Record<string, unknown>}
 */
export function applyOpenRouterChatCompletionSettings(settings, model) {
    const next = structuredClone(settings);
    next.main_api = CHAT_COMPLETION_MAIN_API;

    if (!next.oai_settings || typeof next.oai_settings !== 'object') {
        next.oai_settings = {};
    }

    /** @type {Record<string, unknown>} */
    const oaiSettings = /** @type {Record<string, unknown>} */ (next.oai_settings);
    oaiSettings.chat_completion_source = CHAT_COMPLETION_SOURCE_OPENROUTER;
    oaiSettings.openrouter_model = model.trim();

    return next;
}

/**
 * @param {Record<string, unknown>} settings
 * @param {string} expectedModel
 * @returns {{ mainApiOk: boolean, sourceOk: boolean, modelOk: boolean, mainApi: string, source: string, model: string }}
 */
export function inspectOpenRouterChatCompletionSettings(settings, expectedModel) {
    const mainApi = typeof settings.main_api === 'string' ? settings.main_api : '';
    const oaiSettings = settings.oai_settings && typeof settings.oai_settings === 'object'
        ? /** @type {Record<string, unknown>} */ (settings.oai_settings)
        : {};
    const source = typeof oaiSettings.chat_completion_source === 'string'
        ? oaiSettings.chat_completion_source
        : '';
    const model = typeof oaiSettings.openrouter_model === 'string'
        ? oaiSettings.openrouter_model
        : '';

    return {
        mainApiOk: mainApi === CHAT_COMPLETION_MAIN_API,
        sourceOk: source === CHAT_COMPLETION_SOURCE_OPENROUTER,
        modelOk: model === expectedModel.trim() && !isOpenRouterModelPlaceholder(model),
        mainApi,
        source,
        model,
    };
}

/**
 * @param {string} secretsPath
 * @param {string} apiKey
 */
export function writeOpenRouterSecretFile(secretsPath, apiKey) {
    const userDir = path.dirname(secretsPath);
    fs.mkdirSync(userDir, { recursive: true });

    /** @type {Record<string, unknown>} */
    let secrets = {};

    if (fs.existsSync(secretsPath)) {
        const raw = fs.readFileSync(secretsPath, 'utf8');
        const hadBom = raw.charCodeAt(0) === 0xfeff || (raw.length >= 1 && raw.startsWith('\uFEFF'));
        const text = stripBom(raw);

        if (hadBom) {
            console.log('Detected UTF-8 BOM in secrets.json — will rewrite without BOM.');
        }

        secrets = /** @type {Record<string, unknown>} */ (JSON.parse(text));
    }

    /** @type {Array<{ id: string; value: string; label: string; active: boolean }>} */
    let entries = [];
    if (Array.isArray(secrets[OPENROUTER_SECRET_KEY])) {
        entries = secrets[OPENROUTER_SECRET_KEY].map((entry) => ({
            id: String(entry.id || newSecretId()),
            value: String(entry.value ?? ''),
            label: String(entry.label || 'Unlabeled'),
            active: false,
        }));
    }

    const bootstrapIndex = entries.findIndex((e) => e.label === LOCAL_DEV_BOOTSTRAP_LABEL);
    if (bootstrapIndex >= 0) {
        entries[bootstrapIndex].value = apiKey;
        entries[bootstrapIndex].active = true;
    } else {
        entries.push({
            id: newSecretId(),
            value: apiKey,
            label: LOCAL_DEV_BOOTSTRAP_LABEL,
            active: true,
        });
    }

    for (const entry of entries) {
        if (entry.label !== LOCAL_DEV_BOOTSTRAP_LABEL) {
            entry.active = false;
        }
    }

    secrets[OPENROUTER_SECRET_KEY] = entries;
    writeJsonSafe(secretsPath, secrets);
    readJsonSafe(secretsPath);

    if (hasLeadingBom(secretsPath)) {
        throw new Error('secrets.json was written with a BOM — this should not happen.');
    }
}

/**
 * @param {string} repoRoot
 * @param {string} apiKey
 * @param {string} model
 */
export function configureHeadlessOpenRouterProvider(repoRoot, apiKey, model) {
    const secretsPath = getUserSecretsPath(repoRoot);
    writeOpenRouterSecretFile(secretsPath, apiKey);

    const userDir = getUserDataDir(repoRoot);
    fs.mkdirSync(userDir, { recursive: true });

    const settingsPath = getUserSettingsPath(repoRoot);
    const settings = applyOpenRouterChatCompletionSettings(loadUserSettings(repoRoot), model);
    writeJsonSafe(settingsPath, settings);
    readJsonSafe(settingsPath);

    if (hasLeadingBom(settingsPath)) {
        throw new Error('settings.json was written with a BOM — this should not happen.');
    }
}

/**
 * @param {string} filePath
 * @returns {unknown}
 */
export function readJsonSafe(filePath) {
    const raw = fs.readFileSync(filePath, 'utf8');
    const text = stripBom(raw);
    return JSON.parse(text);
}

/**
 * @param {string} filePath
 * @param {unknown} data
 */
export function writeJsonSafe(filePath, data) {
    const text = `${JSON.stringify(data, null, 4)}\n`;
    fs.writeFileSync(filePath, text, 'utf8');
}

/**
 * @param {string} filePath
 * @returns {boolean}
 */
export function hasLeadingBom(filePath) {
    const buf = fs.readFileSync(filePath);
    return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, inherit?: boolean }} [options]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
export function runCommand(command, args, options = {}) {
    const result = spawnSync(command, args, {
        cwd: options.cwd,
        env: { ...process.env, ...options.env },
        encoding: 'utf8',
        shell: false,
        stdio: options.inherit ? 'inherit' : 'pipe',
    });
    return result;
}

/**
 * @returns {boolean}
 */
export function checkNode() {
    const result = runCommand('node', ['--version']);
    return result.status === 0;
}

/**
 * @returns {boolean}
 */
export function checkNpm() {
    try {
        if (process.platform === 'win32') {
            const result = spawnSync('cmd.exe', ['/d', '/s', '/c', 'npm --version'], {
                encoding: 'utf8',
                stdio: 'pipe',
            });
            return result.status === 0;
        }
        return runCommand('npm', ['--version']).status === 0;
    } catch {
        return false;
    }
}

/**
 * @returns {boolean}
 */
export function checkDockerCli() {
    const result = runCommand('docker', ['--version']);
    return result.status === 0;
}

/**
 * @returns {boolean}
 */
export function checkDockerDaemon() {
    const result = runCommand('docker', ['version']);
    return result.status === 0;
}

/**
 * @returns {boolean}
 */
export function checkDockerAvailable() {
    return checkDockerCli() && checkDockerDaemon();
}

/**
 * @param {string} repoRoot
 * @param {string} [mongoUrl]
 * @returns {boolean}
 */
export function testMongoPing(repoRoot, mongoUrl = DEFAULT_MONGO_URL) {
    const scriptPath = path.join(repoRoot, 'scripts', 'dev', 'check-mongo-ping.mjs');
    const result = runCommand('node', [scriptPath], { env: { MONGODB_URL: mongoUrl } });
    return result.status === 0 && (result.stdout ?? '').includes('PING_OK');
}

/**
 * @param {string} repoRoot
 * @param {string} [mongoUrl]
 * @returns {boolean}
 */
export function testMongoTransaction(repoRoot, mongoUrl = DEFAULT_MONGO_URL) {
    const scriptPath = path.join(repoRoot, 'scripts', 'dev', 'check-mongo-transaction.mjs');
    const result = runCommand('node', [scriptPath], { env: { MONGODB_URL: mongoUrl } });
    return result.status === 0 && (result.stdout ?? '').includes('TRANSACTION_OK');
}

/**
 * @returns {string}
 */
export function getNpmCommand() {
    return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * @param {number} port
 * @param {string} [host]
 * @returns {Promise<boolean>}
 */
export function isPortListening(port, host = '127.0.0.1') {
    return new Promise((resolve) => {
        const req = http.get(`http://${host}:${port}/`, (res) => {
            res.resume();
            resolve(true);
        });
        req.on('error', (error) => {
            resolve(error?.code !== 'ECONNREFUSED');
        });
        req.setTimeout(1500, () => {
            req.destroy();
            resolve(false);
        });
    });
}

/**
 * @param {string} baseUrl
 * @returns {Promise<boolean>}
 */
/**
 * @param {string} baseUrl
 * @param {string} routePath
 * @returns {Promise<{ statusCode: number, body: unknown } | null>}
 */
export async function fetchHeadlessJson(baseUrl, routePath) {
    const url = `${baseUrl.replace(/\/$/, '')}${routePath}`;
    return new Promise((resolve) => {
        const req = http.get(url, (res) => {
            /** @type {Buffer[]} */
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                try {
                    resolve({
                        statusCode: res.statusCode ?? 0,
                        body: JSON.parse(text),
                    });
                } catch {
                    resolve(null);
                }
            });
        });
        req.on('error', () => resolve(null));
        req.setTimeout(5000, () => {
            req.destroy();
            resolve(null);
        });
    });
}

/**
 * @param {string} baseUrl
 * @returns {Promise<boolean>}
 */
export async function testHeadlessCharactersEndpoint(baseUrl = DEFAULT_BASE_URL) {
    const response = await fetchHeadlessJson(baseUrl, '/api/headless/characters');
    return Boolean(response && response.statusCode >= 200 && response.statusCode < 300);
}

/**
 * @param {string} baseUrl
 * @returns {Promise<{ configured: boolean, provider: Record<string, unknown> | null, missing: string[] } | null>}
 */
export async function fetchHeadlessProviderStatus(baseUrl = DEFAULT_BASE_URL) {
    const response = await fetchHeadlessJson(baseUrl, '/api/headless/provider/status');
    if (!response || response.statusCode < 200 || response.statusCode >= 300) {
        return null;
    }
    const body = response.body;
    if (!body || typeof body !== 'object') {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (body);
    return {
        configured: Boolean(record.configured),
        provider: record.provider && typeof record.provider === 'object'
            ? /** @type {Record<string, unknown>} */ (record.provider)
            : null,
        missing: Array.isArray(record.missing)
            ? record.missing.map((item) => String(item))
            : [],
    };
}

/**
 * @param {string} baseUrl
 * @returns {Promise<boolean>}
 */
export async function testHeadlessHealthEndpoint(baseUrl = DEFAULT_BASE_URL) {
    const response = await fetchHeadlessJson(baseUrl, '/api/headless/health');
    if (!response || response.statusCode < 200 || response.statusCode >= 300) {
        return false;
    }
    const body = response.body;
    return Boolean(body && typeof body === 'object' && /** @type {Record<string, unknown>} */ (body).ok === true);
}

/**
 * @param {string} containerName
 * @returns {{
 *   exists: boolean;
 *   running: boolean;
 *   image: string | null;
 *   hostPort: string | null;
 *   hasReplicaSetArg: boolean;
 *   volumeName: string | null;
 * }}
 */
export function getMongoContainerState(containerName = MONGO_CONTAINER_NAME) {
    const state = {
        exists: false,
        running: false,
        image: null,
        hostPort: null,
        hasReplicaSetArg: false,
        volumeName: null,
    };

    const result = runCommand('docker', ['inspect', containerName, '--format', '{{json .}}']);
    if (result.status !== 0 || !result.stdout?.trim()) {
        return state;
    }

    try {
        const inspect = JSON.parse(result.stdout.trim());
        state.exists = true;
        state.running = inspect?.State?.Status === 'running';
        state.image = inspect?.Config?.Image ?? null;

        const bindings = inspect?.HostConfig?.PortBindings?.['27017/tcp'];
        if (Array.isArray(bindings) && bindings[0]?.HostPort) {
            state.hostPort = String(bindings[0].HostPort);
        }

        const cmdParts = [
            ...(inspect?.Config?.Entrypoint ?? []),
            ...(inspect?.Config?.Cmd ?? []),
        ];
        const cmdText = cmdParts.join(' ');
        state.hasReplicaSetArg = /--replSet/.test(cmdText) && cmdText.includes(REPLICA_SET);

        for (const mount of inspect?.Mounts ?? []) {
            if (mount?.Destination === '/data/db' && mount?.Name) {
                state.volumeName = String(mount.Name);
                break;
            }
        }
    } catch {
        return state;
    }

    return state;
}

/**
 * @param {ReturnType<typeof getMongoContainerState>} containerState
 * @returns {string[]}
 */
export function getMongoContainerConfigIssues(containerState) {
    const issues = [];
    if (!containerState.exists) {
        return ['Container does not exist'];
    }
    if (!containerState.image?.includes('mongo:7')) {
        issues.push(`Image must be mongo:7 (found: ${containerState.image ?? 'unknown'})`);
    }
    if (containerState.hostPort !== MONGO_HOST_PORT) {
        issues.push(`Host port must be ${MONGO_HOST_PORT} (found: ${containerState.hostPort ?? 'none'})`);
    }
    if (!containerState.hasReplicaSetArg) {
        issues.push(`Container command must include --replSet ${REPLICA_SET}`);
    }
    if (containerState.volumeName && containerState.volumeName !== MONGO_VOLUME) {
        issues.push(`Volume must be ${MONGO_VOLUME} (found: ${containerState.volumeName})`);
    }
    return issues;
}

/**
 * @param {string} [containerName]
 */
export function startLocalDevMongoContainer(containerName = MONGO_CONTAINER_NAME) {
    const existing = getMongoContainerState(containerName);
    if (existing.exists) {
        const issues = getMongoContainerConfigIssues(existing);
        if (issues.length > 0) {
            throw new Error([
                `Container '${containerName}' exists but has unexpected configuration:`,
                issues.join('; '),
                'Stop and remove it manually, then re-run:',
                `  docker rm -f ${containerName}`,
            ].join(' '));
        }
        if (!existing.running) {
            console.log(`Starting existing container ${containerName}...`);
            const startResult = runCommand('docker', ['start', containerName]);
            if (startResult.status !== 0) {
                throw new Error(`Failed to start container ${containerName}`);
            }
        }
        return;
    }

    console.log(`Creating MongoDB container ${containerName}...`);
    const runResult = runCommand('docker', [
        'run', '-d',
        '--name', containerName,
        '-p', `127.0.0.1:${MONGO_HOST_PORT}:27017`,
        '-v', `${MONGO_VOLUME}:/data/db`,
        MONGO_IMAGE,
        '--replSet', REPLICA_SET,
        '--bind_ip_all',
    ]);
    if (runResult.status !== 0) {
        throw new Error(`Failed to create MongoDB container ${containerName}: ${runResult.stderr ?? runResult.stdout ?? ''}`);
    }
}

/**
 * @param {string} [containerName]
 */
export function initializeLocalDevReplicaSet(containerName = MONGO_CONTAINER_NAME) {
    const probe = runCommand('docker', [
        'exec', containerName, 'mongosh', '--quiet', '--eval',
        "try { rs.status().ok } catch (e) { 0 }",
    ]);
    if (probe.status === 0 && probe.stdout?.trim() === '1') {
        return;
    }

    console.log(`Initializing replica set ${REPLICA_SET}...`);
    const init = runCommand('docker', [
        'exec', containerName, 'mongosh', '--quiet', '--eval',
        `rs.initiate({_id:'${REPLICA_SET}',members:[{_id:0,host:'localhost:27017'}]})`,
    ]);
    if (init.status !== 0) {
        const initText = `${init.stdout ?? ''}${init.stderr ?? ''}`;
        if (/already initialized/i.test(initText)) {
            return;
        }
        throw new Error(`Failed to initialize MongoDB replica set: ${initText}`);
    }
}

/**
 * @param {string} [containerName]
 * @param {number} [timeoutSeconds]
 */
export async function waitForMongoPrimary(containerName = MONGO_CONTAINER_NAME, timeoutSeconds = 60) {
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
        const result = runCommand('docker', [
            'exec', containerName, 'mongosh', '--quiet', '--eval',
            "try { rs.status().members.find(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'NOT_PRIMARY' } catch (e) { 'NO_RS' }",
        ]);
        if (result.status === 0 && result.stdout?.trim() === 'PRIMARY') {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error(`Replica set ${REPLICA_SET} did not reach PRIMARY within ${timeoutSeconds} seconds`);
}

/**
 * @param {string} [containerName]
 * @returns {boolean}
 */
export function isMongoReplicaSetPrimary(containerName = MONGO_CONTAINER_NAME) {
    const result = runCommand('docker', [
        'exec', containerName, 'mongosh', '--quiet', '--eval',
        "try { rs.status().members.find(m => m.stateStr === 'PRIMARY') ? 'PRIMARY' : 'NOT_PRIMARY' } catch (e) { 'NO_RS' }",
    ]);
    return result.status === 0 && result.stdout?.trim() === 'PRIMARY';
}

/**
 * @param {string} secretsPath
 * @returns {string | null}
 */
export function getOpenRouterSecretFromFile(secretsPath) {
    if (!fs.existsSync(secretsPath)) {
        return null;
    }
    try {
        const secrets = /** @type {Record<string, Array<{ value?: string; active?: boolean }>>} */ (
            readJsonSafe(secretsPath)
        );
        const entries = secrets[OPENROUTER_SECRET_KEY];
        if (!Array.isArray(entries)) {
            return null;
        }
        const active = entries.find((e) => e.active && e.value?.trim());
        if (active?.value) {
            return active.value;
        }
        const any = entries.find((e) => e.value?.trim());
        return any?.value ?? null;
    } catch {
        return null;
    }
}

/**
 * @param {string} repoRoot
 * @param {string} [envFile]
 * @returns {Record<string, string>}
 */
export function resolveLocalDevEnv(repoRoot, envFile = ENV_LOCAL) {
    const envVars = readDotEnvFile(repoRoot, envFile);
    return {
        chatDriver: envVars.SILLYTAVERN_CHATSTORAGE_DRIVER || 'mongo',
        mongoUrl: envVars.MONGODB_URL || DEFAULT_MONGO_URL,
        databaseName: envVars.SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME || DEFAULT_DATABASE_NAME,
        baseUrl: envVars.SILLYTAVERN_BASE_URL || DEFAULT_BASE_URL,
        llmProvider: envVars.SILLYTAVERN_LLM_PROVIDER || DEFAULT_LLM_PROVIDER,
        openRouterApiKey: envVars.OPENROUTER_API_KEY || '',
        openRouterModel: envVars.OPENROUTER_MODEL || '',
        headlessProviderEnv: buildHeadlessProviderEnvOverrides(
            envVars.OPENROUTER_API_KEY || '',
            envVars.OPENROUTER_MODEL || '',
        ),
    };
}

/**
 * @param {string} repoRoot
 * @param {string} scriptName
 * @param {string[]} [extraArgs]
 * @param {NodeJS.ProcessEnv} [extraEnv]
 * @returns {number}
 */
export function runDevScript(repoRoot, scriptName, extraArgs = [], extraEnv = {}) {
    const scriptPath = path.join(repoRoot, 'scripts', 'dev', scriptName);
    const result = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
        cwd: repoRoot,
        env: { ...process.env, ...extraEnv },
        stdio: 'inherit',
    });
    return result.status ?? 1;
}

/**
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {Record<string, string | undefined | null>} overrides
 * @returns {NodeJS.ProcessEnv}
 */
export function sanitizeEnv(baseEnv, overrides = {}) {
    /** @type {NodeJS.ProcessEnv} */
    const env = { ...baseEnv };
    for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined || value === null) {
            delete env[key];
        } else {
            env[key] = String(value);
        }
    }
    return env;
}

/**
 * @returns {string}
 */
export function newSecretId() {
    return crypto.randomUUID();
}
