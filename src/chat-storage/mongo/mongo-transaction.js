/**
 * Run a callback inside a single MongoDB transaction.
 * Relies on the driver's session.withTransaction retry semantics only.
 *
 * @template T
 * @param {import('mongodb').MongoClient} client
 * @param {(session: import('mongodb').ClientSession) => Promise<T>} runInTransaction
 * @returns {Promise<T>}
 */
export async function withTransaction(client, runInTransaction) {
    const session = client.startSession();
    try {
        /** @type {T | undefined} */
        let result;
        await session.withTransaction(async () => {
            result = await runInTransaction(session);
        });
        return /** @type {T} */ (result);
    } finally {
        await session.endSession();
    }
}
