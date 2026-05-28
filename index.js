import express from 'express';
import mongoose from 'mongoose';
import redis from './src/redis-connection.js';
import { addWelcomeEmailJob, addPasswordResetEmailJob } from './src/queues/email.queue.js';
import { addOtpSmsJob } from './src/queues/sms.queue.js';
import { addImageResizeJob } from './src/queues/image.queue.js';
import { addWebhookJob } from './src/queues/webhook.queue.js';
import { addManualReportJob } from './src/queues/report.queue.js';

// Bull Board dashboard
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import emailQueue from './src/queues/email.queue.js';
import smsQueue from './src/queues/sms.queue.js';
import imageQueue from './src/queues/image.queue.js';
import webhookQueue from './src/queues/webhook.queue.js';
import reportQueue from './src/queues/report.queue.js';

mongoose.connect('mongodb://localhost:27017/redis-foundation-db');

const BANNER_KEY = 'app::banner';

function otpKey(phone) {
    return `otp:${phone}`;
}

function userProfileKey(userId) {
    return `user:${userId}:profile`;
}

const app = express();
app.use(express.json());

// ─── Bull Board Dashboard — http://localhost:3000/queues ──────────────────────
const serverAdapter = new ExpressAdapter();
serverAdapter.setBasePath('/queues');

createBullBoard({
    queues: [
        new BullMQAdapter(emailQueue),
        new BullMQAdapter(smsQueue),
        new BullMQAdapter(imageQueue),
        new BullMQAdapter(webhookQueue),
        new BullMQAdapter(reportQueue)
    ],
    serverAdapter
});

app.use('/queues', serverAdapter.getRouter());
// ─────────────────────────────────────────────────────────────────────────────

app.get('/redis', async (req, res) => {
    const rply = await redis.ping();
    res.json({
        message: 'Redis is running',
        reply: rply
    });
});

app.get('/mongo', async (req, res) => {
    const url = process.env.MONGO_URI || 'mongodb://localhost:27017/redis-foundation-db';
    try {
        if (mongoose.connection.readyState === 1) {
            await mongoose.connect(url);
        }
        res.json({
            mongo: 'connected',
            database: mongoose.connection.name
        });
    } catch (err) {
        console.log(err);
    }
});

// OTP Redis example
app.post('/otp', async (req, res) => {
    const { phone } = req.body;
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    await redis.set(otpKey(phone), otp, 'EX', 300); // OTP expires in 5 minutes
    res.json({ success: true, otp: otp });
});

app.post('/otp/verify', async (req, res) => {
    const { phone, otp } = req.body;
    const storedOtp = await redis.get(otpKey(phone));
    if (!storedOtp) {
        return res.json({ success: false, message: 'OTP expired or not found' });
    }
    if (storedOtp === otp) {
        await redis.del(otpKey(phone)); // OTP is valid, delete it
        res.json({ success: true, message: 'OTP verified successfully' });
    } else {
        res.json({ success: false, message: 'Invalid OTP' });
    }
});

app.get('/otp/:phone/ttl', async (req, res) => {
    const ttl = await redis.ttl(otpKey(req.params.phone));
    res.json({ phone: req.params.phone, ttl: ttl });
});

// Banner Redis example
app.post('/banner', async (req, res) => {
    await redis.set(BANNER_KEY, 'Welcome to Redis Foundation!');
    res.json({ success: true });
});

app.get('/banner', async (req, res) => {
    const banner = await redis.get(BANNER_KEY);
    res.json({ banner: banner });
});
/**
 * Redis command
 * redis.del(BANNER_KEY)
 * redis.exists(BANNER_KEY)
 */

// ─── BullMQ Routes ───────────────────────────────────────────────────────────
//
// Use Case 1: Welcome email on signup
app.post('/signup', async (req, res) => {
    const { name, email } = req.body;

    // In production: save user to MongoDB here, then queue the email
    const job = await addWelcomeEmailJob({ name, email });

    // Response is instant — email is sent in the background by the worker
    res.json({ success: true, message: 'Signed up! Check your email.', jobId: job.id });
});

// Use Case 1b: Password reset email
app.post('/forgot-password', async (req, res) => {
    const { email } = req.body;
    const resetLink = `https://myapp.com/reset?token=abc123`;
    const job = await addPasswordResetEmailJob({ email, resetLink });
    res.json({ success: true, jobId: job.id });
});

// Use Case 2: OTP via SMS
// Shows scaling: 10 users hit this → 10 jobs queued → worker sends 3 at a time (rate-limited)
app.post('/otp/send', async (req, res) => {
    const { phone } = req.body;
    const code = Math.floor(100000 + Math.random() * 900000).toString();
    const job = await addOtpSmsJob({ phone, code });
    res.json({ success: true, message: 'OTP sent', jobId: job.id });
});

// Use Case 3: Image resizing after upload
app.post('/upload', async (req, res) => {
    const { filePath } = req.body;
    const job = await addImageResizeJob({
        filePath,
        sizes: [200, 400, 800]
    });
    res.json({ success: true, message: 'Upload received, resizing in background', jobId: job.id });
});

// Use Case 4: Webhook delivery with retries
app.post('/webhook/trigger', async (req, res) => {
    const { url, event, payload } = req.body;
    const job = await addWebhookJob({ url, event, payload });
    res.json({ success: true, message: 'Webhook queued for delivery', jobId: job.id });
});

// Use Case 5: Manual report trigger
app.post('/report/run', async (req, res) => {
    const job = await addManualReportJob({ requestedBy: req.body.email });
    res.json({ success: true, message: 'Report generation started', jobId: job.id });
});

// Scaling demo: simulate 10 concurrent signups hitting the queue at once
app.post('/demo/scale', async (_req, res) => {
    const users = Array.from({ length: 10 }, (_, i) => ({
        name: `User ${i + 1}`,
        email: `user${i + 1}@example.com`
    }));

    const jobs = await Promise.all(users.map(u => addWelcomeEmailJob(u)));

    res.json({
        message: '10 jobs added to email queue simultaneously',
        jobIds: jobs.map(j => j.id),
        note: 'Worker will process up to 10 in parallel (concurrency: 10)'
    });
});

// ─── User Profile — hset / hgetall example ───────────────────────────────────
//
// Real-world use case: cache user profile data so you don't hit MongoDB
// on every request. Profile fields are stored as a Redis Hash.
//
// SET   → banner / OTP above (single scalar value)
// HSET  → save multiple fields of a user profile object in one key
// HGETALL → read the entire profile object back

app.post('/user/:id/profile', async (req, res) => {
    const { name, email, plan, country } = req.body;
    const key = userProfileKey(req.params.id);

    // hset stores an object — each field becomes a separate hash field
    await redis.hset(key, { name, email, plan, country });

    res.json({ success: true, message: 'Profile cached in Redis' });
});

app.get('/user/:id/profile', async (req, res) => {
    const key = userProfileKey(req.params.id);

    // hgetall returns the entire hash as a plain JS object
    const profile = await redis.hgetall(key);

    if (!profile || Object.keys(profile).length === 0) {
        return res.status(404).json({ success: false, message: 'Profile not found' });
    }

    res.json({ success: true, profile });
});

app.patch('/user/:id/profile', async (req, res) => {
    const key = userProfileKey(req.params.id);

    // hset also works for partial updates — only the provided fields are changed
    await redis.hset(key, req.body);

    const updated = await redis.hgetall(key);
    res.json({ success: true, profile: updated });
});

// ─────────────────────────────────────────────────────────────────────────────

app.listen(3000, () => {
    console.log('Server is running on port 3000');
});
