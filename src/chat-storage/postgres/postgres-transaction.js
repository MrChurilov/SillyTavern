import { isTransientPgError } from './postgres-error-translation.js';

/**
 * @typedef {object} TransactionRetryOptions
 * @property {number} [maxRetries]
 * @property {(attempt: number) => number} [computeDelayMs]
 * @property {(ms: number) => Promise<void>} [sleep]
 */

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * @param {number} attempt
 * @returns {number}
 */
function defaultDelay(attempt) {
    const base = Math.min(100, 10 * Math.pow(2, attempt - 1));
    const jitter = Math.floor(Math.random() * 11);
    return base + jitter;
}

/**
 * @template T
 * @param {import('pg').Pool} pool
 * @param {(client: import('pg').PoolClient, attempt: number) => Promise<T>} runInTransaction
 * @param {TransactionRetryOptions} [options]
 * @returns {Promise<T>}
 */
export async function withRetryingTransaction(pool, runInTransaction, options = {}) {
    const maxRetries = options.maxRetries ?? 3;
    const sleep = options.sleep ?? defaultSleep;
    const computeDelayMs = options.computeDelayMs ?? defaultDelay;

    /** @type {Error | null} */
    let lastError = null;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const client = await pool.connect();
        let began = false;
        /** @type {Error | null} */
        let primaryError = null;
        try {
            await client.query('BEGIN');
            began = true;
            const result = await runInTransaction(client, attempt);
            await client.query('COMMIT');
            return result;
        } catch (error) {
            primaryError = /** @type {Error} */ (error);
            lastError = primaryError;
            if (began) {
                try {
                    await client.query('ROLLBACK');
                } catch {
                    // Preserve primary transactional failure.
                }
            }
        } finally {
            try {
                client.release();
            } catch {
                // Ignore release failures to preserve primary error.
            }
        }

        if (!primaryError || !isTransientPgError(primaryError) || attempt >= maxRetries) {
            throw primaryError ?? lastError ?? new Error('Transaction failed');
        }
        await sleep(computeDelayMs(attempt));
    }

    throw lastError ?? new Error('Transaction failed');
}
