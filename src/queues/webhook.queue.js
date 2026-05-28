import { Queue } from 'bullmq';
import connection from '../bullmq-connection.js';

const webhookQueue = new Queue('webhook', {
    connection,
    defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 1000 }, // 1s, 2s, 4s, 8s, 16s
        removeOnComplete: { count: 200 },
        removeOnFail: { count: 1000 },                 // keep more — useful for debugging customer issues
    },
});

export async function addWebhookJob(data) {
    return webhookQueue.add('deliver', data);
}

export default webhookQueue;
