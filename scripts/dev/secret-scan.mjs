#!/usr/bin/env node
/**
 * Scan tracked/staged files for accidental secret leaks.
 * No external dependencies.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { findProjectRoot } from './dev-common.mjs';

const repoRoot = findProjectRoot();

const FORBIDDEN_PATHS = [
    '.env.local',
    'data/default-user/secrets.json',
];

const SK_OR_PATTERN = /sk-or-v1-[A-Za-z0-9_-]{20,}/g;

/** @type {string[]} */
const findings = [];

const gitLs = spawnSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8' });
const trackedSet = new Set();
if (gitLs.status === 0 && gitLs.stdout) {
    const tracked = gitLs.stdout.split(/\r?\n/).filter(Boolean);
    for (const rel of tracked) {
        trackedSet.add(rel);
    }
}

for (const rel of FORBIDDEN_PATHS) {
    if (trackedSet.has(rel)) {
        findings.push(`Forbidden path is tracked by git: ${rel}`);
    }
}

if (gitLs.status === 0 && gitLs.stdout) {
    const tracked = gitLs.stdout.split(/\r?\n/).filter(Boolean);
    for (const rel of tracked) {
        if (rel.startsWith('runs/')) {
            findings.push(`Tracked runs/ artifact: ${rel}`);
        }
        if (rel === '.env.local' || rel.endsWith('/secrets.json') || rel === 'data/default-user/secrets.json') {
            findings.push(`Tracked secret path: ${rel}`);
        }

        const full = path.join(repoRoot, rel);
        if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
            continue;
        }

        let text;
        try {
            text = fs.readFileSync(full, 'utf8');
        } catch {
            continue;
        }

        const matches = text.match(SK_OR_PATTERN);
        if (matches) {
            for (const match of matches) {
                if (/your-real-key|paste|placeholder|example/i.test(match)) {
                    continue;
                }
                findings.push(`Possible real OpenRouter key in tracked file ${rel}: ${match.slice(0, 12)}...`);
            }
        }
    }
}

const checkIgnore = (target) => {
    const result = spawnSync('git', ['check-ignore', '-v', target], { cwd: repoRoot, encoding: 'utf8' });
    return result.status === 0 ? (result.stdout?.trim() || '(ignored)') : null;
};

console.log('Secret scan');
console.log('============');
console.log('');
console.log('git check-ignore .env.local:', checkIgnore('.env.local') ?? 'NOT IGNORED');
console.log('git check-ignore data/default-user/secrets.json:', checkIgnore('data/default-user/secrets.json') ?? 'NOT IGNORED');
console.log('');

if (findings.length === 0) {
    console.log('No issues found.');
    process.exit(0);
}

console.log(`${findings.length} issue(s):`);
for (const item of findings) {
    console.log(`  - ${item}`);
}
process.exit(1);
