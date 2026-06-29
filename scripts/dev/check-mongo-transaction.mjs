import { MongoClient } from 'mongodb';

const url = process.env.MONGODB_URL || 'mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true';
const dbName = `txn_probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const collectionName = 'probe';

const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });
const session = client.startSession();

try {
    await client.connect();
    const db = client.db(dbName);
    const collection = db.collection(collectionName);

    await session.withTransaction(async () => {
        const insertResult = await collection.insertOne({ value: 'before' }, { session });
        await collection.updateOne(
            { _id: insertResult.insertedId },
            { $set: { value: 'after' } },
            { session },
        );
    });

    const doc = await collection.findOne({});
    if (!doc || doc.value !== 'after') {
        console.error('TRANSACTION_FAILED', doc);
        process.exit(1);
    }

    await db.dropDatabase();
    console.log('TRANSACTION_OK');
} catch (error) {
    console.error('TRANSACTION_FAILED', error?.message ?? error);
    process.exit(1);
} finally {
    await session.endSession();
    await client.close();
}
