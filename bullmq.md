# BullMQ — Real World Guide

## What Problem Does BullMQ Solve?

Without a queue, every heavy task runs inside the HTTP request:

```
User → POST /signup → [send email → wait 2s] → response
```

With BullMQ:

```
User → POST /signup → [add job to queue] → response (instant)
                                ↓
                         Worker picks up job
                         Worker sends email (in background)
```

The user gets a response in milliseconds. The email is sent reliably in the background.

---

## Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│                         YOUR EXPRESS APP                            │
│                          (Producer)                                 │
│   POST /signup → emailQueue.add('welcome', { email, name })         │
└────────────────────────────┬────────────────────────────────────────┘
                             │ add job
                             ▼
┌─────────────────────────────────────────────────────────────────────┐
│                            REDIS                                    │
│                                                                     │
│   bull:email:waiting   [job-3, job-2, job-1]  ← new jobs go here   │
│   bull:email:active    [job-4]                ← being processed     │
│   bull:email:completed {job-5, job-6}         ← done               │
│   bull:email:failed    {job-7}                ← errored, will retry │
│   bull:email:delayed   {job-8 → t+60s}        ← scheduled future   │
│                                                                     │
│   bull:email:job:1  { name, email, attempts: 0 }  ← actual data    │
└────────────────────────────┬────────────────────────────────────────┘
                             │ worker polls (BLMOVE — blocking)
                             ▼
┌─────────────────────────────────────────────────────────────────────┐
│                      WORKER PROCESS                                 │
│                      (Consumer)                                     │
│                                                                     │
│   concurrency: 5  →  processes 5 jobs simultaneously               │
│                                                                     │
│   job-1: sendEmail(...)  ──▶ completed                             │
│   job-2: sendEmail(...)  ──▶ completed                             │
│   job-3: sendEmail(...)  ──▶ failed → retry in 2s                  │
│   job-4: sendEmail(...)  ──▶ completed                             │
│   job-5: sendEmail(...)  ──▶ completed                             │
└─────────────────────────────────────────────────────────────────────┘
```

---

## How Scaling Works — The 10 Users Scenario

### Scenario: 10 users sign up at exactly the same time

```
t=0ms  User-1  POST /signup ──▶ job added (id: 1) ──▶ 200 OK (5ms)
t=0ms  User-2  POST /signup ──▶ job added (id: 2) ──▶ 200 OK (5ms)
t=0ms  User-3  POST /signup ──▶ job added (id: 3) ──▶ 200 OK (5ms)
...
t=0ms  User-10 POST /signup ──▶ job added (id: 10) ──▶ 200 OK (5ms)

Redis waiting list: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
```

### Level 1 — Single Worker, concurrency: 1 (default)

```
Worker processes jobs one by one:
  t=0    → picks job-1 → sends email → 800ms
  t=800  → picks job-2 → sends email → 800ms
  ...
  t=7200 → picks job-10 → done

Total time: ~8 seconds. Fine for low traffic.
```

### Level 2 — Single Worker, concurrency: 5

```
Worker processes 5 jobs in parallel:
  t=0    → picks job-1, job-2, job-3, job-4, job-5 (all at once)
  t=800  → all 5 done → picks job-6, job-7, job-8, job-9, job-10
  t=1600 → all done

Total time: ~1.6 seconds. 5x faster, same process.
```

### Level 3 — 3 Worker Processes, each concurrency: 5 (horizontal scaling)

```
Worker-A (Process 1): picks job-1, 2, 3, 4, 5
Worker-B (Process 2): picks job-6, 7, 8, 9, 10
Worker-C (Process 3): idle (queue empty), waits for next batch

All 10 jobs done in ~800ms.
Redis coordinates automatically — no double-processing.
```

### Key Insight

- **Queue** = shared buffer in Redis (all workers read from same list)
- **Concurrency** = vertical scaling (more parallel work per process)
- **More worker processes** = horizontal scaling (more machines/processes)
- **Redis BLMOVE** = atomic operation that ensures one job goes to exactly one worker

---

## 5 Real-World Use Cases

| # | Use Case | Why Queue? | Queue Name |
|---|----------|------------|------------|
| 1 | Welcome Email | Don't block signup response | `email` |
| 2 | OTP via SMS | Rate-limit SMS provider calls | `sms` |
| 3 | Image Resizing | CPU-heavy, can't block request | `image` |
| 4 | Webhook Delivery | External URLs can fail, need retry | `webhook` |
| 5 | Daily Report | Scheduled, not user-triggered | `report` |

---

## Use Case 1: Welcome Email

**Flow:** User signs up → job queued → worker sends email via SMTP  
**Why queue?** Email providers are slow (1-3s). User shouldn't wait.  
**Production concerns:** Retry on SMTP failure, deduplicate on userId

```
POST /signup
  → emailQueue.add('welcome', { userId, email, name })
  → worker picks up, calls sendgrid/nodemailer
  → on failure: retries 3x with exponential backoff (2s, 4s, 8s)
```

---

## Use Case 2: OTP via SMS

**Flow:** User requests OTP → job queued → worker calls Twilio  
**Why queue?** Twilio has rate limits. Queue absorbs bursts.  
**Production concerns:** Job TTL (OTP useless after 5 min), deduplication

```
POST /otp/send
  → smsQueue.add('otp', { phone, code }, { delay: 0, removeOnComplete: 100 })
  → worker calls Twilio API
  → if Twilio is down: retry 3x, then move to failed
```

---

## Use Case 3: Image Resizing

**Flow:** User uploads image → job queued → worker resizes to multiple sizes  
**Why queue?** CPU-heavy work would block the Node event loop.  
**Production concerns:** Low concurrency (CPU-bound), report progress

```
POST /upload
  → imageQueue.add('resize', { filePath, sizes: [200, 400, 800] })
  → worker uses sharp to resize
  → job.updateProgress(33) → 66% → 100%
  → saves files to disk/S3
```

---

## Use Case 4: Webhook Delivery

**Flow:** Event happens → job queued → worker POSTs to customer URL  
**Why queue?** Customer endpoints can be down. Need reliable delivery with retry.  
**Production concerns:** Exponential backoff, record delivery attempts, give up after N tries

```
Event fires
  → webhookQueue.add('deliver', { url, payload, secret })
  → worker: POST to customer URL
  → if 5xx or timeout: retry with backoff (1s, 2s, 4s, 8s, 16s)
  → after 5 failures: job moves to failed, alert team
```

---

## Use Case 5: Daily Scheduled Report

**Flow:** Cron runs at 9am → worker generates report → emails it  
**Why queue?** Centralized scheduling, visible in dashboard, retry if server was down  
**Production concerns:** Prevent duplicate runs, idempotent job processing

```
Cron: '0 9 * * *'
  → reportQueue.add('daily', {}, { repeat: { cron: '0 9 * * *' } })
  → worker: query DB, aggregate, generate PDF/CSV
  → email report to admin list
```

---

## Production Patterns Used in Code

| Pattern | What it does |
|---------|-------------|
| `maxRetriesPerRequest: null` | Prevents worker crash when Redis is briefly unavailable |
| `removeOnComplete: { count: 100 }` | Keeps last 100 completed jobs, avoids Redis bloat |
| `removeOnFail: { count: 500 }` | Keeps last 500 failed jobs for debugging |
| `attempts: 3` | Retry failed jobs up to 3 times |
| `backoff: exponential` | Wait 2s, 4s, 8s between retries |
| `concurrency: N` | Process N jobs in parallel in one worker |
| Graceful shutdown | Worker finishes active jobs before stopping |

---

## File Structure

```
src/
  bullmq-connection.js      ← shared Redis connection config for BullMQ
  queues/
    email.queue.js           ← Queue instance + helper to add jobs
    sms.queue.js
    image.queue.js
    webhook.queue.js
    report.queue.js
  workers/
    email.worker.js          ← Worker instance + job processor function
    sms.worker.js
    image.worker.js
    webhook.worker.js
    report.worker.js
workers.js                   ← entry point: starts all workers together
index.js                     ← Express app: adds jobs via HTTP routes
```
