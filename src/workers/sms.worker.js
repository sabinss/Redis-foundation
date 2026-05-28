import { Worker } from 'bullmq';
import connection from '../bullmq-connection.js';

// Simulates Twilio API call
// In production: replace with twilio SDK
async function sendSms(to, message) {
    await new Promise(resolve => setTimeout(resolve, 200));
    console.log(`[sms] ✓ Sent to ${to}: "${message}"`);
}

const smsWorker = new Worker(
    'sms',
    async (job) => {
        console.log(`[sms] Processing job ${job.id} — type: ${job.name}`);

        if (job.name === 'otp') {
            const { phone, code } = job.data;
            await sendSms(phone, `Your OTP is ${code}. Valid for 5 minutes.`);
        }
    },
    {
        connection,
        // Keep concurrency low — SMS providers (Twilio) have per-second rate limits
        concurrency: 3,
    }
);

smsWorker.on('completed', (job) => {
    console.log(`[sms] Job ${job.id} completed`);
});

smsWorker.on('failed', (job, err) => {
    console.error(`[sms] Job ${job.id} failed (attempt ${job.attemptsMade}): ${err.message}`);
});

export default smsWorker;
