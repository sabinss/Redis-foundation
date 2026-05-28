import { Queue } from 'bullmq';
import connection from '../bullmq-connection.js';

const imageQueue = new Queue('image', {
    connection,
    defaultJobOptions: {
        attempts: 2,
        backoff: { type: 'fixed', delay: 3000 },
        removeOnComplete: { count: 50 },
        removeOnFail: { count: 200 },
    },
});

export async function addImageResizeJob(data) {
    return imageQueue.add('resize', data);
}

export default imageQueue;
