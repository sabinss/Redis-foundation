import { Worker } from 'bullmq';
import connection from '../bullmq-connection.js';

// Simulates DB query + report generation + email delivery
// In production: query MongoDB, generate CSV/PDF, send via email queue
async function generateDailyReport() {
    await new Promise(resolve => setTimeout(resolve, 1000)); // simulate DB query
    return {
        date: new Date().toISOString().split('T')[0],
        totalUsers: 1200,
        newSignups: 45,
        revenue: 3800,
    };
}

const reportWorker = new Worker(
    'report',
    async (job) => {
        console.log(`[report] Processing job ${job.id} — type: ${job.name}`);

        const report = await generateDailyReport();

        console.log('[report] ✓ Report generated:', report);

        // In production: add to emailQueue to send the report to admins
        // await addWelcomeEmailJob({ email: 'admin@company.com', report });
    },
    {
        connection,
        concurrency: 1, // reports should run one at a time — avoid duplicate data
    }
);

reportWorker.on('completed', (job) => {
    console.log(`[report] Job ${job.id} completed`);
});

reportWorker.on('failed', (job, err) => {
    console.error(`[report] Job ${job.id} failed: ${err.message}`);
});

export default reportWorker;
