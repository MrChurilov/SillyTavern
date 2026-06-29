import fs from 'node:fs';
import path from 'node:path';

import {
    ENV_EXAMPLE,
    ENV_LOCAL,
    findProjectRoot,
    parseDotEnv,
} from './dev-common.mjs';

const repoRoot = findProjectRoot();
const envLocalPath = path.join(repoRoot, ENV_LOCAL);
const envExamplePath = path.join(repoRoot, ENV_EXAMPLE);

if (fs.existsSync(envLocalPath)) {
    console.log(`${ENV_LOCAL} already exists — not overwriting.`);
    console.log(`Path: ${envLocalPath}`);
} else {
    if (!fs.existsSync(envExamplePath)) {
        console.error(`Missing ${ENV_EXAMPLE}. Cannot create ${ENV_LOCAL}.`);
        process.exit(1);
    }
    fs.copyFileSync(envExamplePath, envLocalPath);
    console.log(`Created ${ENV_LOCAL} from ${ENV_EXAMPLE}.`);
    console.log(`Path: ${envLocalPath}`);
}

let requiredKeys = [
    'SILLYTAVERN_CHATSTORAGE_DRIVER',
    'MONGODB_URL',
    'SILLYTAVERN_CHATSTORAGE_MONGO_DATABASENAME',
    'SILLYTAVERN_BASE_URL',
    'SILLYTAVERN_LLM_PROVIDER',
    'OPENROUTER_API_KEY',
    'OPENROUTER_MODEL',
];

try {
    const exampleText = fs.readFileSync(envExamplePath, 'utf8');
    const exampleKeys = Object.keys(parseDotEnv(exampleText));
    if (exampleKeys.length > 0) {
        requiredKeys = exampleKeys;
    }
} catch {
    // keep default list
}

console.log('');
console.log('Next steps:');
console.log(`  1. Edit ${ENV_LOCAL} and set:`);
console.log('       OPENROUTER_API_KEY=...');
console.log('       OPENROUTER_MODEL=...  (valid model id from https://openrouter.ai/models)');
console.log('  2. Run: npm run dev:local');
console.log('  3. In another terminal: npm run dev:console');
console.log('');
console.log('Fields in .env.local:');
for (const key of requiredKeys) {
    let note = '';
    if (key === 'OPENROUTER_API_KEY') {
        note = ' (required — get one at https://openrouter.ai/)';
    } else if (key === 'OPENROUTER_MODEL') {
        note = ' (required — OpenRouter model id, e.g. google/gemma-2-9b-it)';
    }
    console.log(`  - ${key}${note}`);
}
console.log('');
console.log(`${ENV_LOCAL} is gitignored — never commit it.`);
