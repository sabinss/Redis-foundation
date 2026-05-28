import { Worker } from 'bullmq';
import connection from '../bullmq-connection.js';

// Simulates sending email via SMTP / SendGrid
// In production: replace with nodemailer or @sendgrid/mail
async function sendEmail({ to, subject, body }) {
    await new Promise(resolve => setTimeout(resolve, 300)); // simulate SMTP latency
    console.log(`[email] ✓ Sent "${subject}" to ${to}`);
}

const emailWorker = new Worker(
    'email',
    async (job) => {
        console.log(`[email] Processing job ${job.id} — type: ${job.name}`);

        if (job.name === 'welcome') {
            const { email, name } = job.data;
            await sendEmail({
                to: email,
                subject: 'Welcome aboard!',
                body: `Hi ${name}, thanks for signing up.`,
            });
        }

        if (job.name === 'password-reset') {
            const { email, resetLink } = job.data;
            await sendEmail({
                to: email,
                subject: 'Reset your password',
                body: `Click here to reset: ${resetLink}`,
            });
        }
    },
    {
        connection,
        concurrency: 10, // send up to 10 emails in parallel (I/O-bound, safe to go high)
    }
);

emailWorker.on('completed', (job) => {
    console.log(`[email] Job ${job.id} completed`);
});

emailWorker.on('failed', (job, err) => {
    console.error(`[email] Job ${job.id} failed (attempt ${job.attemptsMade}): ${err.message}`);
});

export default emailWorker;
