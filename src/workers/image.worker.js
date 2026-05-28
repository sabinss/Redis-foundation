import { Worker } from 'bullmq';
import connection from '../bullmq-connection.js';

// Simulates sharp image resizing
// In production: replace with sharp npm package
async function resizeImage(filePath, width) {
    await new Promise(resolve => setTimeout(resolve, 500)); // simulate CPU work
    console.log(`[image] Resized ${filePath} → ${width}px`);
    return `${filePath.replace('.jpg', '')}-${width}.jpg`;
}

const imageWorker = new Worker(
    'image',
    async (job) => {
        console.log(`[image] Processing job ${job.id} — file: ${job.data.filePath}`);

        const { filePath, sizes = [200, 400, 800] } = job.data;
        const results = [];

        for (let i = 0; i < sizes.length; i++) {
            const outputPath = await resizeImage(filePath, sizes[i]);
            results.push(outputPath);

            // Report progress so the UI / dashboard can show a progress bar
            await job.updateProgress(Math.round(((i + 1) / sizes.length) * 100));
        }

        return { resized: results };
    },
    {
        connection,
        // Keep concurrency low — image resizing is CPU-bound
        // High concurrency would starve the event loop
        concurrency: 2,
    }
);

imageWorker.on('completed', (job, result) => {
    console.log(`[image] Job ${job.id} completed — ${result.resized.length} sizes created`);
});

imageWorker.on('failed', (job, err) => {
    console.error(`[image] Job ${job.id} failed (attempt ${job.attemptsMade}): ${err.message}`);
});

imageWorker.on('progress', (job, progress) => {
    console.log(`[image] Job ${job.id} progress: ${progress}%`);
});

export default imageWorker;
