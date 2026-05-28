import { Queue } from 'bullmq';
import connection from '../bullmq-connection.js';

const emailQueue = new Queue('email', {
    connection,
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 }, // retry at 2s, 4s, 8s
        removeOnComplete: { count: 100 },               // keep last 100 completed jobs
        removeOnFail: { count: 500 },                   // keep last 500 failed jobs
    },
});

// Helper so routes don't need to know the job name or queue internals
export async function addWelcomeEmailJob(data) {
    return emailQueue.add('welcome', data);
}

export async function addPasswordResetEmailJob(data) {
    return emailQueue.add('password-reset', data);
}

export default emailQueue;
