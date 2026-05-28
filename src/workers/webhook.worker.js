import { Worker } from 'bullmq';
import connection from '../bullmq-connection.js';

// Delivers a webhook to a customer-provided URL
// In production: use undici or node-fetch; verify HMAC signature on the other end
async function deliverWebhook(url, payload) {
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000), // 10s timeout — don't hang forever
    });

    if (!response.ok) {
        // Throw so BullMQ treats it as a failure and retries
        throw new Error(`Webhook delivery failed: HTTP ${response.status}`);
    }

    return { status: response.status };
}

const webhookWorker = new Worker(
    'webhook',
    async (job) => {
        const { url, payload, event } = job.data;
        console.log(`[webhook] Job ${job.id} — delivering "${event}" to ${url} (attempt ${job.attemptsMade + 1})`);

        const result = await deliverWebhook(url, { event, data: payload });
        console.log(`[webhook] ✓ Delivered to ${url} — HTTP ${result.status}`);

        return result;
    },
    {
        connection,
        concurrency: 20, // webhooks are pure I/O — high concurrency is fine
    }
);

webhookWorker.on('completed', (job) => {
    console.log(`[webhook] Job ${job.id} completed after ${job.attemptsMade + 1} attempt(s)`);
});

webhookWorker.on('failed', (job, err) => {
    const isLastAttempt = job.attemptsMade >= job.opts.attempts;
    if (isLastAttempt) {
        // In production: alert your team (Slack, PagerDuty) that webhook delivery gave up
        console.error(`[webhook] Job ${job.id} permanently failed after ${job.attemptsMade} attempts: ${err.message}`);
    } else {
        console.warn(`[webhook] Job ${job.id} attempt ${job.attemptsMade} failed — will retry`);
    }
});

export default webhookWorker;
