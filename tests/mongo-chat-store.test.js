import { describe, test, expect, beforeAll, afterEach, jest } from '@jest/globals';
import { ObjectId } from 'mongodb';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MongoChatStore } from '../src/chat-storage/providers/mongo-chat-store.js';
import {
    ChatAlreadyExistsError,
    ChatConflictError,
    ChatDuplicateRequestError,
    ChatNotFoundError,
    ChatStorageUnavailableError,
    ChatValidationError,
} from '../src/chat-storage/chat-storage-errors.js';
import { loadMongoConfig, sanitizeMongoErrorMessage } from '../src/chat-storage/mongo/mongo-config.js';
import {
    getMongoErrorCode,
    isTransactionUnsupportedError,
    translateMongoError,
} from '../src/chat-storage/mongo/mongo-error-translation.js';
import {
    _setSharedMongoClientForTests,
    assertMongoTransactionReadiness,
    initializeSharedMongoClient,
    isSharedMongoClientInitialized,
    shutdownMongoClient,
} from '../src/chat-storage/mongo/mongo-client.js';
import { withTransaction } from '../src/chat-storage/mongo/mongo-transaction.js';

const ref = { handle: 'u', scope: 'character', scopeId: 'c', chatId: 'chat-a' };

beforeAll(async () => {
    const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
    const { setConfigFilePath } = await import('../src/util.js');
    setConfigFilePath(path.join(repoRoot, 'default/config.yaml'));
});

describe('mongo config', () => {
    test('requires connection string when driver config is loaded', () => {
        const previous = process.env.MONGODB_URL;
        delete process.env.MONGODB_URL;
        expect(() => loadMongoConfig()).toThrow(/MongoDB connection is not configured/);
        if (previous === undefined) {
            delete process.env.MONGODB_URL;
        } else {
            process.env.MONGODB_URL = previous;
        }
    });

    test('requires database name when URI has no path', () => {
        const previous = process.env.MONGODB_URL;
        process.env.MONGODB_URL = 'mongodb://127.0.0.1:27017';
        expect(() => loadMongoConfig()).toThrow(/database name is not configured/);
        if (previous === undefined) {
            delete process.env.MONGODB_URL;
        } else {
            process.env.MONGODB_URL = previous;
        }
    });

    test('sanitizeMongoErrorMessage strips connection string details', () => {
        const message = sanitizeMongoErrorMessage(new Error('failed mongodb://user:secret@host:27017/db'));
        expect(message).not.toContain('mongodb://');
        expect(message).not.toContain('secret');
    });
});

describe('mongo client lifecycle', () => {
    afterEach(async () => {
        await shutdownMongoClient();
        _setSharedMongoClientForTests(null);
    });

    test('shared client flag reflects initialization state', () => {
        expect(isSharedMongoClientInitialized()).toBe(false);
        _setSharedMongoClientForTests({ close: async () => {} }, 'test-db');
        expect(isSharedMongoClientInitialized()).toBe(true);
    });

    test('initializeSharedMongoClient closes client and leaves shared null on connect failure', async () => {
        await expect(initializeSharedMongoClient({
            connectionString: 'mongodb://127.0.0.1:1/unreachable',
            databaseName: 'unreachable',
        })).rejects.toThrow();
        expect(isSharedMongoClientInitialized()).toBe(false);
    }, 15_000);

    test('constructor requires explicit db', () => {
        expect(() => new MongoChatStore({ client: /** @type {import('mongodb').MongoClient} */ ({}) }))
            .toThrow(/explicit db/);
    });

    test('constructor resolves client from db when only db is provided', () => {
        const mockClient = {
            startSession: () => ({
                withTransaction: async () => {},
                endSession: async () => {},
            }),
        };
        const db = /** @type {import('mongodb').Db} */ ({
            client: mockClient,
            collection: () => ({
                find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }),
            }),
        });
        const store = new MongoChatStore({ db });
        expect(store.client).toBe(mockClient);
    });

    test('constructor rejects db without a usable client', () => {
        const db = /** @type {import('mongodb').Db} */ ({ collection: () => ({}) });
        expect(() => new MongoChatStore({ db })).toThrow(/startSession/);
    });
});

describe('mongo runtime startup order', () => {
    afterEach(() => {
        jest.resetModules();
    });

    test('prepareMongoRuntime follows connect ping indexes transaction register order', async () => {
        /** @type {string[]} */
        const order = [];
        const mockClient = {
            db: () => ({}),
            close: async () => {},
        };

        jest.unstable_mockModule('../src/chat-storage/mongo/mongo-config.js', () => ({
            loadMongoConfig: () => ({
                connectionString: 'mongodb://127.0.0.1:27017/test',
                databaseName: 'test',
            }),
            sanitizeMongoErrorMessage: (error) => error?.message ?? String(error),
        }));

        jest.unstable_mockModule('../src/chat-storage/mongo/mongo-client.js', () => ({
            initializeSharedMongoClient: async () => {
                order.push('connect');
                return mockClient;
            },
            getMongoDatabase: () => ({}),
            assertMongoConnectivity: async () => {
                order.push('ping');
            },
            assertMongoTransactionReadiness: async () => {
                order.push('transaction');
            },
            shutdownMongoClient: async () => {},
        }));

        jest.unstable_mockModule('../src/chat-storage/mongo/mongo-indexes.js', () => ({
            ensureMongoIndexes: async () => {
                order.push('indexes');
            },
            COLLECTION_SESSIONS: 'chat_sessions',
            COLLECTION_MESSAGES: 'chat_messages',
            COLLECTION_WRITE_REQUESTS: 'chat_write_requests',
        }));

        jest.unstable_mockModule('../src/chat-storage/providers/mongo-chat-store.js', () => ({
            MongoChatStore: class MongoChatStore {},
        }));

        const { prepareMongoRuntime } = await import('../src/chat-storage/mongo/mongo-runtime-init.js');
        const mockRegistry = {
            register: () => {
                order.push('register');
            },
        };
        await prepareMongoRuntime(/** @type {import('../src/chat-storage/chat-store-registry.js').ChatStoreRegistry} */ (mockRegistry));

        expect(order).toEqual(['connect', 'ping', 'indexes', 'transaction', 'register']);
    });
});

describe('mongo error translation', () => {
    test('maps duplicate key on logical identity to already exists', () => {
        const error = {
            code: 11000,
            message: 'E11000 duplicate key chat_sessions_logical_identity_unique',
            keyPattern: {
                owner_handle: 1,
                scope: 1,
                scope_id: 1,
                external_chat_id: 1,
            },
        };
        expect(translateMongoError(error)).toBeInstanceOf(ChatAlreadyExistsError);
    });

    test('maps duplicate sequence to conflict', () => {
        const error = {
            code: 11000,
            message: 'chat_messages_session_sequence_unique dup key',
            keyPattern: { chat_session_id: 1, sequence: 1 },
        };
        expect(translateMongoError(error)).toBeInstanceOf(ChatConflictError);
        expect(getMongoErrorCode({ code: 11000 })).toBe(11000);
    });

    test('maps duplicate idempotency key from keyPattern', () => {
        const error = {
            code: 11000,
            message: 'duplicate key',
            keyPattern: { chat_session_id: 1, idempotency_key: 1 },
        };
        expect(translateMongoError(error)).toBeInstanceOf(ChatDuplicateRequestError);
    });

    test('maps unknown duplicate key to conflict', () => {
        const error = { code: 11000, message: 'E11000 duplicate key on unknown_index' };
        expect(translateMongoError(error)).toBeInstanceOf(ChatConflictError);
        expect(translateMongoError(error)).not.toBeInstanceOf(ChatAlreadyExistsError);
    });

    test('distinguishes transaction unsupported from network errors', () => {
        expect(isTransactionUnsupportedError({ code: 20, message: 'Transaction numbers are only allowed on a replica set member' })).toBe(true);
        expect(isTransactionUnsupportedError({ message: 'MongoNetworkError: connection refused' })).toBe(false);
        expect(translateMongoError({ message: 'MongoNetworkError: connection refused' }, { operation: 'search' }))
            .toBeInstanceOf(ChatStorageUnavailableError);
    });
});

describe('mongo transaction helper', () => {
    test('withTransaction closes session in finally', async () => {
        let endSessionCalled = false;
        const client = {
            startSession: () => ({
                withTransaction: async (fn) => fn({}),
                endSession: async () => {
                    endSessionCalled = true;
                },
            }),
        };
        await withTransaction(/** @type {import('mongodb').MongoClient} */ (client), async () => 'ok');
        expect(endSessionCalled).toBe(true);
    });
});

describe('MongoChatStore unit', () => {
    test('invalid cursor produces ChatValidationError', async () => {
        const client = { startSession: () => ({ withTransaction: async () => {}, endSession: async () => {} }) };
        const db = { collection: () => ({ find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }) }) };
        const store = new MongoChatStore({ client, db });
        await expect(store.listChats({ handle: 'u', scope: 'character', scopeId: 'c' }, { cursor: 'not-valid' }))
            .rejects.toBeInstanceOf(ChatValidationError);
    });

    test('delete missing chat returns ChatNotFoundError', async () => {
        const client = {
            startSession: () => ({
                withTransaction: async (fn) => fn({}),
                endSession: async () => {},
            }),
        };
        const db = {
            collection: () => ({
                findOne: async () => null,
                updateOne: async () => ({}),
            }),
        };
        const store = new MongoChatStore({ client, db });
        await expect(store.deleteChat(ref)).rejects.toBeInstanceOf(ChatNotFoundError);
    });

    test('append with expectedVersion mismatch returns conflict before reservation', async () => {
        const sessionId = new ObjectId();
        let insertManyCalled = false;
        const client = {
            startSession: () => ({
                withTransaction: async (fn) => fn({}),
                endSession: async () => {},
            }),
        };
        const db = {
            collection: (name) => {
                if (name === 'chat_sessions') {
                    return {
                        findOne: async () => ({
                            _id: sessionId,
                            version: 4,
                            next_sequence: 0,
                            message_count: 0,
                            last_message_at: null,
                            metadata: {},
                        }),
                        findOneAndUpdate: async () => null,
                    };
                }
                if (name === 'chat_messages') {
                    return {
                        insertMany: async () => {
                            insertManyCalled = true;
                        },
                    };
                }
                return { findOne: async () => null, insertOne: async () => ({}) };
            },
        };
        const store = new MongoChatStore({ client, db });
        await expect(store.appendMessages(ref, [{ mes: 'x' }], { expectedVersion: 3 }))
            .rejects.toBeInstanceOf(ChatConflictError);
        expect(insertManyCalled).toBe(false);
    });

    test('append idempotency key reused with different payload conflicts', async () => {
        const sessionId = new ObjectId();
        const client = {
            startSession: () => ({
                withTransaction: async (fn) => fn({}),
                endSession: async () => {},
            }),
        };
        const db = {
            collection: (name) => {
                if (name === 'chat_write_requests') {
                    return {
                        findOne: async () => ({ payload_hash: 'different', result_payload: {} }),
                    };
                }
                if (name === 'chat_sessions') {
                    return {
                        findOne: async () => ({
                            _id: sessionId,
                            version: 1,
                            next_sequence: 0,
                            message_count: 0,
                            last_message_at: null,
                        }),
                    };
                }
                return {};
            },
        };
        const store = new MongoChatStore({ client, db });
        await expect(store.appendMessages(ref, [{ mes: 'hi', is_user: true }], { idempotencyKey: 'k1' }))
            .rejects.toBeInstanceOf(ChatDuplicateRequestError);
    });

    test('append reservation failure returns ChatConflictError', async () => {
        const sessionId = new ObjectId();
        let insertManyCalled = false;
        const client = {
            startSession: () => ({
                withTransaction: async (fn) => fn({}),
                endSession: async () => {},
            }),
        };
        const db = {
            collection: (name) => {
                if (name === 'chat_sessions') {
                    return {
                        findOne: async () => ({
                            _id: sessionId,
                            version: 2,
                            next_sequence: 1,
                            message_count: 1,
                            last_message_at: null,
                            metadata: {},
                        }),
                        findOneAndUpdate: async () => null,
                    };
                }
                if (name === 'chat_messages') {
                    return {
                        insertMany: async () => {
                            insertManyCalled = true;
                        },
                    };
                }
                return { findOne: async () => null, insertOne: async () => ({}) };
            },
        };
        const store = new MongoChatStore({ client, db });
        await expect(store.appendMessages(ref, [{ mes: 'x' }]))
            .rejects.toBeInstanceOf(ChatConflictError);
        expect(insertManyCalled).toBe(false);
    });

    test('searchChats translates mongo errors', async () => {
        const sessionId = new ObjectId();
        const client = {
            startSession: () => ({
                withTransaction: async () => {},
                endSession: async () => {},
            }),
        };
        const db = /** @type {import('mongodb').Db} */ ({
            client,
            collection: () => ({
                find: () => ({
                    project: () => ({
                        toArray: async () => [{ _id: sessionId }],
                    }),
                    toArray: async () => [],
                }),
                aggregate: () => ({
                    toArray: async () => {
                        throw new Error('MongoNetworkError: connection refused');
                    },
                }),
            }),
        });
        const store = new MongoChatStore({ db });
        await expect(store.searchChats({ handle: 'u', scope: 'character', scopeId: 'c' }, { query: 'needle' }))
            .rejects.toBeInstanceOf(ChatStorageUnavailableError);
    });

    test('searchChats preserves ChatValidationError', async () => {
        const client = {
            startSession: () => ({
                withTransaction: async () => {},
                endSession: async () => {},
            }),
        };
        const db = /** @type {import('mongodb').Db} */ ({ client, collection: () => ({}) });
        const store = new MongoChatStore({ db });
        await expect(store.searchChats({ handle: 'u', scope: 'character', scopeId: 'c' }, { query: 'x', limit: -1 }))
            .rejects.toBeInstanceOf(ChatValidationError);
    });
});

describe('assertMongoTransactionReadiness', () => {
    test('rethrows network errors without masking as unsupported transactions', async () => {
        const client = {
            startSession: () => ({
                withTransaction: async () => {
                    throw new Error('MongoNetworkError: connection refused');
                },
                endSession: async () => {},
            }),
        };
        const db = /** @type {import('mongodb').Db} */ ({
            client,
            collection: () => ({}),
        });
        await expect(assertMongoTransactionReadiness(db)).rejects.toThrow(/MongoNetworkError/);
    });

    test('maps standalone transaction errors to explicit readiness failure', async () => {
        const client = {
            startSession: () => ({
                withTransaction: async () => {
                    const error = new Error('Transaction numbers are only allowed on a replica set member');
                    Object.assign(error, { code: 20 });
                    throw error;
                },
                endSession: async () => {},
            }),
        };
        const db = /** @type {import('mongodb').Db} */ ({
            client,
            collection: () => ({}),
        });
        await expect(assertMongoTransactionReadiness(db)).rejects.toThrow(/does not support transactions/);
    });
});
