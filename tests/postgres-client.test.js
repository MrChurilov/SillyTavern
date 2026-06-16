import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, test, expect, beforeAll } from '@jest/globals';

import {
    _setSharedPoolForTests,
    getPostgresPool,
    shutdownPostgresPool,
    withPostgresPool,
} from '../src/chat-storage/postgres/postgres-client.js';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('postgres pool ownership', () => {
    beforeAll(async () => {
        const { setConfigFilePath } = await import('../src/util.js');
        setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
    });

    test('injected pool is closed when ownPool is true', async () => {
        let endCalls = 0;
        const injectedPool = {
            end: async () => { endCalls++; },
        };

        await withPostgresPool(async () => {}, {
            pool: /** @type {import('pg').Pool} */ (injectedPool),
            ownPool: true,
        });

        expect(endCalls).toBe(1);
    });

    test('injected pool is not closed by default', async () => {
        let endCalls = 0;
        const injectedPool = {
            end: async () => { endCalls++; },
        };

        await withPostgresPool(async () => {}, {
            pool: /** @type {import('pg').Pool} */ (injectedPool),
        });

        expect(endCalls).toBe(0);
    });

    test('private internally created pool is closed exactly once', async () => {
        const previous = process.env.DATABASE_URL;
        process.env.DATABASE_URL = 'postgres://user:pass@localhost:5432/synthetic';
        try {
            await withPostgresPool(async (pool) => {
                expect(pool).toBeDefined();
            }, { ownPool: true });
        } finally {
            if (previous === undefined) {
                delete process.env.DATABASE_URL;
            } else {
                process.env.DATABASE_URL = previous;
            }
        }
    });

    test('shared pool is not closed by withPostgresPool', async () => {
        let endCalls = 0;
        const fakePool = {
            end: async () => { endCalls++; },
        };
        _setSharedPoolForTests(/** @type {import('pg').Pool} */ (fakePool));

        await withPostgresPool(async () => {}, { ownPool: false });
        expect(endCalls).toBe(0);
    });

    test('shared pool can be obtained again after shutdown', async () => {
        let endCalls = 0;
        const fakePool = {
            end: async () => { endCalls++; },
        };
        _setSharedPoolForTests(/** @type {import('pg').Pool} */ (fakePool));

        const first = getPostgresPool();
        expect(first).toBe(fakePool);

        await shutdownPostgresPool();
        expect(endCalls).toBe(1);
        _setSharedPoolForTests(/** @type {import('pg').Pool} */ ({ end: async () => {} }));

        const second = getPostgresPool();
        expect(second).not.toBe(first);
    });
});
