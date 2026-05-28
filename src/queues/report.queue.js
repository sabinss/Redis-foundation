import { Queue } from 'bullmq';
import connection from '../bullmq-connection.js';

const reportQueue = new Queue('report', {
    connection,
    defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'fixed', delay: 5000 },
        removeOnComplete: { count: 30 },
        removeOnFail: { count: 100 },
    },
});

// Called once at app start — BullMQ ensures only one cron instance runs
export async function scheduleDailyReport() {
    await reportQueue.add(
        'daily',
        { type: 'daily-analytics' },
        { repeat: { cron: '0 9 * * *' } } // every day at 9am
    );
    console.log('[report] Daily report cron scheduled');
}

export async function addManualReportJob(data) {
    return reportQueue.add('manual', data);
}

export default reportQueue;
