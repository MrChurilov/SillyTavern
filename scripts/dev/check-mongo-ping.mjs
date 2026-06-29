import { MongoClient } from 'mongodb';

const url = process.env.MONGODB_URL || 'mongodb://127.0.0.1:27018/?replicaSet=rs0&directConnection=true';

const client = new MongoClient(url, { serverSelectionTimeoutMS: 10_000 });

try {
    await client.connect();
    const result = await client.db('admin').command({ ping: 1 });
    if (result?.ok !== 1) {
        console.error('PING_FAILED', result);
        process.exit(1);
    }
    console.log('PING_OK');
} catch (error) {
    console.error('PING_FAILED', error?.message ?? error);
    process.exit(1);
} finally {
    await client.close();
}
