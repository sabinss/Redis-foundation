# Test Guide — BullMQ + Redis

## Before You Start

Make sure these 3 things are running. Each needs its own terminal.

**Terminal 1 — Redis**
```bash
# If using Docker
docker compose up -d

# Verify Redis is alive
redis-cli ping
# Expected: PONG
```

**Terminal 2 — Express app**
```bash
npm start
# Expected: Server is running on port 3000
```

**Terminal 3 — Workers**
```bash
npm run workers
# Expected:
# Workers started:
#   email   — concurrency: 10
#   sms     — concurrency: 3
#   image   — concurrency: 2
#   webhook — concurrency: 20
#   report  — concurrency: 1
# [report] Daily report cron scheduled
```

**Dashboard** — open in browser and keep it open the whole time
```
http://localhost:3000/queues
```

---

## Test 1 — Welcome Email (Use Case 1)

**What it tests:** Job is created on signup, worker picks it up and sends email in background.

```bash
curl -X POST http://localhost:3000/signup \
  -H "Content-Type: application/json" \
  -d '{"name": "Sabin", "email": "dev@noveltytechnology.com"}'
```

**Expected API response (instant):**
```json
{
  "success": true,
  "message": "Signed up! Check your email.",
  "jobId": "1"
}
```

**Expected in Terminal 3 (worker):**
```
[email] Processing job 1 — type: welcome
[email] ✓ Sent "Welcome aboard!" to dev@noveltytechnology.com
[email] Job 1 completed
```

**Expected in Dashboard:**
- `email` queue → Completed tab → job #1 visible
- Click the job to see the data: `{ name: "Sabin", email: "..." }`

---

## Test 2 — Password Reset Email (Use Case 1b)

```bash
curl -X POST http://localhost:3000/forgot-password \
  -H "Content-Type: application/json" \
  -d '{"email": "dev@noveltytechnology.com"}'
```

**Expected in worker terminal:**
```
[email] Processing job 2 — type: password-reset
[email] ✓ Sent "Reset your password" to dev@noveltytechnology.com
```

---

## Test 3 — OTP via SMS (Use Case 2)

```bash
curl -X POST http://localhost:3000/otp/send \
  -H "Content-Type: application/json" \
  -d '{"phone": "+9779800000000"}'
```

**Expected API response:**
```json
{
  "success": true,
  "message": "OTP sent",
  "jobId": "3"
}
```

**Expected in worker terminal:**
```
[sms] Processing job 3 — type: otp
[sms] ✓ Sent to +9779800000000: "Your OTP is 847291. Valid for 5 minutes."
[sms] Job 3 completed
```

**In Dashboard:** Check `sms` queue → Completed tab.

---

## Test 4 — Image Resizing with Progress (Use Case 3)

```bash
curl -X POST http://localhost:3000/upload \
  -H "Content-Type: application/json" \
  -d '{"filePath": "uploads/photo.jpg"}'
```

**Expected in worker terminal (notice progress updates):**
```
[image] Processing job 4 — file: uploads/photo.jpg
[image] Resized uploads/photo.jpg → 200px
[image] Job 4 progress: 33%
[image] Resized uploads/photo.jpg → 400px
[image] Job 4 progress: 66%
[image] Resized uploads/photo.jpg → 800px
[image] Job 4 progress: 100%
[image] Job 4 completed — 3 sizes created
```

**In Dashboard:** While job is active you can see the progress bar live.

---

## Test 5 — Webhook Delivery with Retry (Use Case 4)

### 5a — Successful delivery (use a real URL)

```bash
curl -X POST http://localhost:3000/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://httpbin.org/post",
    "event": "user.signup",
    "payload": {"userId": 42}
  }'
```

**Expected in worker terminal:**
```
[webhook] Job 5 — delivering "user.signup" to https://httpbin.org/post (attempt 1)
[webhook] ✓ Delivered to https://httpbin.org/post — HTTP 200
[webhook] Job 5 completed after 1 attempt(s)
```

### 5b — Failed delivery with retries (use a bad URL to see retry behavior)

```bash
curl -X POST http://localhost:3000/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{
    "url": "http://localhost:9999/does-not-exist",
    "event": "payment.completed",
    "payload": {"amount": 500}
  }'
```

**Expected in worker terminal (watch it retry 5 times with backoff):**
```
[webhook] Job 6 — delivering "payment.completed" to http://localhost:9999/... (attempt 1)
[webhook] Job 6 attempt 1 failed — will retry
[webhook] Job 6 — delivering "payment.completed" to http://localhost:9999/... (attempt 2)
[webhook] Job 6 attempt 2 failed — will retry
...
[webhook] Job 6 permanently failed after 5 attempts: fetch failed
```

**In Dashboard:**
- Watch job move: `active → failed`
- Failed tab → click job → see all retry attempts and the error message
- Click **Retry** button → job goes back to `waiting` → worker picks it up again

---

## Test 6 — Manual Report (Use Case 5)

```bash
curl -X POST http://localhost:3000/report/run \
  -H "Content-Type: application/json" \
  -d '{"email": "dev@noveltytechnology.com"}'
```

**Expected in worker terminal:**
```
[report] Processing job 7 — type: manual
[report] ✓ Report generated: {
  date: '2026-05-28',
  totalUsers: 1200,
  newSignups: 45,
  revenue: 3800
}
[report] Job 7 completed
```

---

## Test 7 — Scaling Demo (10 Users at Once)

This is the most important test. It shows how the queue handles burst traffic.

```bash
curl -X POST http://localhost:3000/demo/scale
```

**Expected API response:**
```json
{
  "message": "10 jobs added to email queue simultaneously",
  "jobIds": ["8", "9", "10", "11", "12", "13", "14", "15", "16", "17"],
  "note": "Worker will process up to 10 in parallel (concurrency: 10)"
}
```

**Expected in worker terminal (all 10 processed simultaneously):**
```
[email] Processing job 8  — type: welcome
[email] Processing job 9  — type: welcome
[email] Processing job 10 — type: welcome
[email] Processing job 11 — type: welcome
[email] Processing job 12 — type: welcome
[email] Processing job 13 — type: welcome
[email] Processing job 14 — type: welcome
[email] Processing job 15 — type: welcome
[email] Processing job 16 — type: welcome
[email] Processing job 17 — type: welcome
[email] ✓ Sent "Welcome aboard!" to user1@example.com
[email] ✓ Sent "Welcome aboard!" to user3@example.com
[email] ✓ Sent "Welcome aboard!" to user7@example.com
... (order of completion is random — parallel processing)
```

**In Dashboard:** Click `email` queue → Active tab while it's running. You'll see all 10 jobs active at the same time.

---

## Test 8 — What Happens Without Workers

Stop the workers terminal (Ctrl+C), then add a job:

```bash
curl -X POST http://localhost:3000/signup \
  -H "Content-Type: application/json" \
  -d '{"name": "Test", "email": "test@test.com"}'
```

**In Dashboard:** Job appears in `Waiting` tab and stays there.

Now restart workers (`npm run workers`) — the waiting job gets picked up immediately.

This proves: **the queue is durable. Jobs don't disappear if the worker is down.**

---

## Test 9 — Pause and Resume a Queue

1. In Dashboard → click `email` queue → click **Pause** button
2. Hit `POST /demo/scale` — 10 jobs added
3. Jobs sit in **Waiting** tab even though worker is running
4. Click **Resume** → all 10 jobs start processing immediately

Use case: deploy a new worker version without losing jobs.

---

## Dashboard Tabs Explained

| Tab | What's in it |
|-----|-------------|
| **Latest** | Most recently added jobs |
| **Active** | Currently being processed by a worker |
| **Waiting** | Queued, waiting for a free worker slot |
| **Completed** | Successfully finished |
| **Failed** | Errored — click to see reason and retry |
| **Delayed** | Scheduled for future execution |
| **Paused** | Queue is paused, jobs waiting |

---

## Quick Cheat Sheet

```bash
# Use Case 1 — Email
curl -X POST http://localhost:3000/signup \
  -H "Content-Type: application/json" \
  -d '{"name": "Sabin", "email": "dev@noveltytechnology.com"}'

# Use Case 2 — SMS OTP
curl -X POST http://localhost:3000/otp/send \
  -H "Content-Type: application/json" \
  -d '{"phone": "+9779800000000"}'

# Use Case 3 — Image resize
curl -X POST http://localhost:3000/upload \
  -H "Content-Type: application/json" \
  -d '{"filePath": "uploads/photo.jpg"}'

# Use Case 4a — Webhook (success)
curl -X POST http://localhost:3000/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{"url": "https://httpbin.org/post", "event": "test", "payload": {}}'

# Use Case 4b — Webhook (fail + retry)
curl -X POST http://localhost:3000/webhook/trigger \
  -H "Content-Type: application/json" \
  -d '{"url": "http://localhost:9999/bad", "event": "test", "payload": {}}'

# Use Case 5 — Manual report
curl -X POST http://localhost:3000/report/run \
  -H "Content-Type: application/json" \
  -d '{"email": "dev@noveltytechnology.com"}'

# Scaling demo — 10 jobs at once
curl -X POST http://localhost:3000/demo/scale
```
