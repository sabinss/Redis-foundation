import { Queue } from 'bullmq';
import connection from '../bullmq-connection.js';

const smsQueue = new Queue('sms', {
    connection,
    defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: { count: 100 },
        removeOnFail: { count: 500 },
    },
});

export async function addOtpSmsJob(data) {
    // TTL of 5 min — OTP is useless after expiry, no point retrying late
    return smsQueue.add('otp', data, { ttl: 300_000 });
}

export default smsQueue;
