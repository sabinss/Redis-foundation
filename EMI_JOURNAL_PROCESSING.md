# EMI Journal Entry Processing — Problem Statement & Solution Design

---

## 1. Problem Statement

Every **5th day of the month**, the system must:

1. Scan **all projects** in MongoDB (potentially millions of records)
2. For each project, find the **EMI schedule** whose due date falls in the current month
3. If a matching schedule is found, **compute journal entries** (debit/credit line items)
4. **Validate** that total DR = total CR (double-entry accounting rule)
5. If balanced, **persist the journal entry** to the database
6. **Track every project** — what succeeded, what failed, and exactly *why* it failed

### Failure Categories to Track

| Code | Meaning |
|------|---------|
| `NO_EMI_SCHEDULE` | No EMI schedule found for the current month |
| `DR_CR_MISMATCH` | Computed entries don't balance (DR ≠ CR) |
| `DB_WRITE_ERROR` | Journal entry insert failed (DB error) |
| `CALCULATION_ERROR` | Unexpected error during computation |

---

## 2. Core Challenges

### Challenge 1 — Scale (Millions of Projects)
You cannot load all projects into memory at once. A naive `Project.find({})` will:
- Exhaust Node.js heap memory
- Time out on large collections
- Block the event loop

**Solution:** Use a MongoDB **cursor** to stream projects in pages of ~500, never holding more than one batch in memory.

### Challenge 2 — Reliability (No Project Left Behind)
If the server crashes mid-run, you need to know which projects were processed and which were not. You can't just restart from zero.

**Solution:** Write a **JournalRun** record to MongoDB at the start. Each project gets a **ProjectProcessingLog** record that moves from `pending → success/failed`.

### Challenge 3 — Speed (Can't Process Millions Sequentially)
Processing one project at a time at even 50ms/project = 50,000 seconds for 1 million projects.

**Solution:** Fan out one **BullMQ job per project**. Workers process them in parallel (concurrency: 50 = 50 projects simultaneously). At 100ms/project with 50 concurrency = ~33 minutes for 1 million projects.

### Challenge 4 — Observability (What Failed and Why)
A simple pass/fail count is not enough. You need to know: which projects failed, at which step, and what the error was.

**Solution:** Structured `ProjectProcessingLog` MongoDB document per project per run, with `failureCategory`, `failureReason`, and `failedAt` fields.

---

## 3. Architecture

```
┌────────────────────────────────────────────────────────────────────┐
│  CRON (BullMQ repeat)                                              │
│  Fires on: 0 9 5 * * (9am on the 5th of every month)             │
│  Adds one job to: emi-dispatch queue                               │
└────────────────────────┬───────────────────────────────────────────┘
                         │  1 job
                         ▼
┌────────────────────────────────────────────────────────────────────┐
│  emi-dispatch WORKER (concurrency: 1)                              │
│                                                                    │
│  1. Creates JournalRun record in MongoDB → gets runId             │
│  2. Opens MongoDB cursor on `projects` collection                  │
│  3. Pages through in batches of 500                                │
│  4. For each project → adds 1 job to emi-process queue            │
│  5. Updates JournalRun.totalProjectsDispatched when done          │
└────────────────────────┬───────────────────────────────────────────┘
                         │  N jobs (one per project)
                         ▼
┌────────────────────────────────────────────────────────────────────┐
│  emi-process WORKER (concurrency: 50)                              │
│                                                                    │
│  Per job:                                                          │
│  1. Find EMI schedule matching current month → or fail with       │
│     NO_EMI_SCHEDULE                                                │
│  2. Compute DR/CR line items from schedule                         │
│  3. Validate sum(DR) === sum(CR) → or fail with DR_CR_MISMATCH   │
│  4. Insert journal entry to DB → or fail with DB_WRITE_ERROR      │
│  5. Mark ProjectProcessingLog as success / failed + reason        │
└────────────────────────┬───────────────────────────────────────────┘
                         │
                         ▼
┌────────────────────────────────────────────────────────────────────┐
│  MongoDB                                                           │
│  ├── projects            (existing, read-only here)               │
│  ├── emi_schedules        (existing, read-only here)              │
│  ├── journal_entries      (created by worker)                     │
│  ├── journal_run_logs     (one per monthly run)                   │
│  └── project_processing_logs (one per project per run)           │
└────────────────────────────────────────────────────────────────────┘
```

---

## 4. MongoDB Schema Design

### `journal_run_logs` — one document per monthly run

```js
{
  _id: ObjectId,
  runId: "2026-05",                        // "YYYY-MM" — unique per month
  triggeredAt: ISODate,
  status: "running" | "completed" | "failed",
  totalProjectsDispatched: Number,
  totalSuccess: Number,                    // updated by workers via $inc
  totalFailed: Number,                     // updated by workers via $inc
  completedAt: ISODate,
}
```

### `project_processing_logs` — one document per project per run

```js
{
  _id: ObjectId,
  runId: "2026-05",
  projectId: ObjectId,
  status: "pending" | "success" | "failed",
  journalEntryId: ObjectId | null,         // set on success
  failureCategory: null | "NO_EMI_SCHEDULE" | "DR_CR_MISMATCH" | "DB_WRITE_ERROR" | "CALCULATION_ERROR",
  failureReason: null | String,            // human-readable error message
  processedAt: ISODate | null,
  createdAt: ISODate,
}
// Index: { runId: 1, projectId: 1 } unique
// Index: { runId: 1, status: 1 }           ← for querying all failed in a run
// Index: { runId: 1, failureCategory: 1 }  ← for querying by failure type
```

### `journal_entries` — the actual accounting record

```js
{
  _id: ObjectId,
  projectId: ObjectId,
  runId: "2026-05",
  emiScheduleId: ObjectId,
  entryDate: ISODate,
  lines: [
    { account: "Loan Receivable",  type: "DR", amount: 10000 },
    { account: "Interest Income",  type: "CR", amount: 833  },
    { account: "Principal Income", type: "CR", amount: 9167 },
  ],
  totalDR: 10000,
  totalCR: 10000,
  createdAt: ISODate,
}
```

---

## 5. Queue Design

### Queue: `emi-dispatch`
- **Purpose:** Triggers the fan-out (one job per monthly run)
- **Concurrency:** 1 (only one dispatch at a time)
- **Job data:** `{ runId: "2026-05", month: 5, year: 2026 }`
- **Retry:** 1 attempt (if dispatch fails, you need to investigate — don't re-dispatch blindly)

### Queue: `emi-process`
- **Purpose:** Process one project's EMI → journal entry
- **Concurrency:** 50 (tune based on MongoDB capacity)
- **Job data:** `{ runId, projectId, month, year }`
- **Retry:** 3 attempts with exponential backoff
- **Important:** Retries are safe because step 1 is to check if a log record already exists — idempotent

---

## 6. The Two-Step Fan-Out Pattern (Why This Works at Scale)

This is the key architectural insight — do NOT query all projects in the worker that processes EMI:

```
WRONG ✗ — one giant job that processes everything:
  emi-job → loop 1M projects → create journals
  Problem: if it crashes at project 500,000 you restart from 0

RIGHT ✓ — dispatcher creates one job per project:
  dispatch-job → create 1M jobs in Redis
  project-job-1 → process project 1  (independently retryable)
  project-job-2 → process project 2  (independently retryable)
  ...
  project-job-1M → process project 1M
```

Each project job is **independently retryable**. If project #789,432 fails due to a transient DB error, BullMQ retries just that one job — not the entire million.

---

## 7. Idempotency (Safe Re-runs)

If you run the job twice for the same month (e.g., a bug, manual re-trigger), you must not create duplicate journal entries.

**Guard in the process worker:**

```js
// At the top of the processor, before doing any work:
const existingLog = await ProjectProcessingLog.findOne({
  runId: job.data.runId,
  projectId: job.data.projectId,
  status: 'success'
});

if (existingLog) {
  console.log(`[emi] Project ${projectId} already processed, skipping`);
  return; // idempotent exit
}
```

---

## 8. File Structure (Fits Your Existing Codebase)

```
src/
├── queues/
│   ├── emi-dispatch.queue.js     ← dispatch queue + cron setup
│   └── emi-process.queue.js      ← per-project processing queue
├── workers/
│   ├── emi-dispatch.worker.js    ← fans out project jobs
│   └── emi-process.worker.js     ← DR/CR logic + journal entry creation
└── models/
    ├── JournalRunLog.js           ← Mongoose model
    ├── ProjectProcessingLog.js    ← Mongoose model
    └── JournalEntry.js            ← Mongoose model
```

Register both workers in `workers.js` alongside the existing ones.

---

## 9. Key Code Patterns

### Pattern 1 — MongoDB Cursor (No Memory Overload)

```js
// WRONG — loads everything into memory:
const projects = await Project.find({});

// RIGHT — streams 500 at a time:
const cursor = Project.find({}).select('_id').lean().cursor({ batchSize: 500 });

for await (const project of cursor) {
  await emiProcessQueue.add('process', {
    runId,
    projectId: project._id,
    month,
    year,
  });
}
```

### Pattern 2 — DR/CR Validation

```js
function validateBalance(lines) {
  const totalDR = lines
    .filter(l => l.type === 'DR')
    .reduce((sum, l) => sum + l.amount, 0);

  const totalCR = lines
    .filter(l => l.type === 'CR')
    .reduce((sum, l) => sum + l.amount, 0);

  // Use integer arithmetic or toFixed(2) to avoid floating point issues
  // e.g. 0.1 + 0.2 !== 0.3 in JavaScript
  const balanced = Math.round(totalDR * 100) === Math.round(totalCR * 100);

  return { balanced, totalDR, totalCR };
}
```

### Pattern 3 — Structured Failure Logging

```js
async function failProject(logId, runId, category, reason) {
  await ProjectProcessingLog.findByIdAndUpdate(logId, {
    status: 'failed',
    failureCategory: category,
    failureReason: reason,
    processedAt: new Date(),
  });

  await JournalRunLog.findOneAndUpdate(
    { runId },
    { $inc: { totalFailed: 1 } }
  );
}
```

### Pattern 4 — Tracking Dashboard Query

```js
// How many failed per category in the May 2026 run?
ProjectProcessingLog.aggregate([
  { $match: { runId: '2026-05', status: 'failed' } },
  { $group: { _id: '$failureCategory', count: { $sum: 1 } } },
  { $sort: { count: -1 } }
]);

// Output:
// [
//   { _id: 'NO_EMI_SCHEDULE', count: 1240 },
//   { _id: 'DR_CR_MISMATCH',  count: 3   },
//   { _id: 'DB_WRITE_ERROR',  count: 1   },
// ]
```

---

## 10. Observability at a Glance

| What you want to know | Where to look |
|----------------------|---------------|
| Did the monthly run start? | `JournalRunLog.findOne({ runId: '2026-05' })` |
| How many processed so far? | `totalSuccess + totalFailed` on JournalRunLog |
| Which projects failed? | `ProjectProcessingLog.find({ runId, status: 'failed' })` |
| Why did project X fail? | `ProjectProcessingLog.findOne({ runId, projectId: X })` → `failureCategory + failureReason` |
| Are DR/CR issues systemic? | Aggregate on `failureCategory: 'DR_CR_MISMATCH'` |
| Bull Board UI | `http://localhost:3000/queues` — see job states live |

---

## 11. Cron Expression

```
0 9 5 * *
│ │ │ │ │
│ │ │ │ └── Any day of week
│ │ │ └──── Any month
│ │ └────── 5th day of month
│ └──────── 9:00 AM
└────────── 0 minutes
```

In BullMQ:
```js
await emiDispatchQueue.add(
  'monthly-emi',
  { type: 'monthly-emi-run' },
  { repeat: { pattern: '0 9 5 * *' } }
);
```

---

## 12. Implementation Order

1. Create Mongoose models: `JournalRunLog`, `ProjectProcessingLog`, `JournalEntry`
2. Create `emi-dispatch.queue.js` with cron setup
3. Create `emi-process.queue.js`
4. Create `emi-dispatch.worker.js` — cursor loop + job fan-out
5. Create `emi-process.worker.js` — EMI lookup + DR/CR logic + journal write
6. Register both workers in `workers.js`
7. Add `/emi-run/status/:runId` route to `index.js` for manual monitoring
8. Add to Bull Board dashboard in `index.js`
