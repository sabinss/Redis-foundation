/**
 * workers.js — run this as a SEPARATE process from your Express app
 *
 *   node workers.js          ← single worker process
 *   node workers.js &        ← run in background
 *
 * For horizontal scaling, run multiple instances:
 *   node workers.js   (on machine A)
 *   node workers.js   (on machine B)
 *   node workers.js   (on machine C)
 *
 * All three will read from the same Redis queues.
 * Redis guarantees each job goes to exactly one worker (no duplicates).
 */

import emailWorker from './src/workers/email.worker.js';
import smsWorker from './src/workers/sms.worker.js';
import imageWorker from './src/workers/image.worker.js';
import webhookWorker from './src/workers/webhook.worker.js';
import reportWorker from './src/workers/report.worker.js';
import { scheduleDailyReport } from './src/queues/report.queue.js';

await scheduleDailyReport();

console.log('Workers started:');
console.log('  email   — concurrency: 10');
console.log('  sms     — concurrency: 3');
console.log('  image   — concurrency: 2');
console.log('  webhook — concurrency: 20');
console.log('  report  — concurrency: 1');

// Graceful shutdown — finish active jobs before exiting
// Without this, a SIGTERM (e.g. from docker stop) would kill mid-job
async function shutdown() {
    console.log('\nShutting down workers gracefully...');
    await Promise.all([
        emailWorker.close(),
        smsWorker.close(),
        imageWorker.close(),
        webhookWorker.close(),
        reportWorker.close(),
    ]);
    console.log('All workers stopped. Bye.');
    process.exit(0);
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
