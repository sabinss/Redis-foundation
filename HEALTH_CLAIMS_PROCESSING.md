# Health Insurance Claims Adjudication — Problem Statement & Solution Design

---

## 1. Real-World Context

A health insurance platform processes claims submitted by hospitals and policyholders.
Every day at midnight, all claims submitted during the day must be **adjudicated** —
validated against the member's policy, deductibles applied, reimbursement calculated,
and payment vouchers (DR/CR entries) created.

Volumes at scale:
- 500,000+ active policies
- 10,000–50,000 claims submitted per day
- Each claim may have multiple line items (consultation, lab tests, medicine, surgery)
- Fraud detection must run on every claim before approval

---

## 2. Problem Statement

Every day at **midnight (00:00)**, the system must:

1. Pick up all claims with status `submitted` from that day
2. For each claim:
   a. **Validate member eligibility** — is the policy active? Is the claim within the policy period?
   b. **Check coverage limits** — has the member exhausted their annual sum insured?
   c. **Apply deductible** — subtract the member's deductible from the claimable amount
   d. **Run fraud flags** — flag if the same procedure was claimed within 30 days, or amount exceeds typical range
   e. **Calculate reimbursement** — what the insurer will pay vs what the member pays
   f. **Create accounting voucher** — DR/CR entries in the insurer's books
   g. **Update claim status** — `approved`, `rejected`, or `flagged-for-review`
3. Track every claim: what happened, at which step it stopped, why

### Failure / Outcome Categories

| Code | Meaning |
|------|---------|
| `POLICY_INACTIVE` | Member's policy is expired or lapsed |
| `SUM_INSURED_EXHAUSTED` | Member has no remaining cover for this year |
| `OUTSIDE_COVERAGE` | The procedure is not covered under this policy |
| `FRAUD_FLAGGED` | Triggered one or more fraud detection rules |
| `DEDUCTIBLE_NOT_MET` | Claim amount is less than the remaining deductible |
| `DR_CR_MISMATCH` | Accounting voucher doesn't balance |
| `DB_WRITE_ERROR` | Failed to persist the final record |

---

## 3. Core Challenges

### Challenge 1 — 50,000 Claims × Multiple Validations = High Compute

Each claim requires 4–5 sequential database lookups:
1. Policy details
2. Annual utilisation so far
3. Procedure coverage table
4. Recent claims history (fraud check)
5. Deductible balance

**Solution:** Per-claim BullMQ job. Each job runs its own DB queries independently. 50 concurrent workers = 50 claims processed in parallel. Total time for 50,000 claims at 200ms/claim with concurrency 50 = ~3.3 minutes.

### Challenge 2 — Fraud Detection is Stateful

To check "was this procedure claimed in the last 30 days?", you need to query previous claims. This cannot be done in isolation — it needs context.

**Solution:** Redis `SETEX` cache for recent claims per member. When a claim is approved, write `claim:member:{memberId}:recent` to Redis with a 30-day TTL. The fraud checker reads from Redis first (fast), falls back to MongoDB (slow) if cache is cold.

```
Redis key:  claim:member:abc123:recent
Value:      JSON array of { procedureCode, claimDate, amount }
TTL:        30 days (2592000 seconds)
```

### Challenge 3 — Annual Sum Insured is a Shared Counter

Two claims for the same member could be processed simultaneously by different workers. Both read "remaining cover = ₹50,000", both approve, but together they exceed the limit.

**Solution:** Use a **Redis distributed lock** per member during the utilisation check + update step. Lock key: `lock:member:{memberId}:utilisation`. Lock TTL: 5 seconds. If a worker cannot acquire the lock within 5 seconds, it puts the job back in the queue with a 10-second delay.

### Challenge 4 — Partial Day Re-runs

If the midnight run crashes at claim #30,000, you need to resume — not restart from claim #1.

**Solution:** Same two-queue fan-out pattern. The dispatch worker creates one job per claim. Each job checks: "does a `ClaimProcessingLog` record already exist with status `approved` or `rejected` for this claimId + runId?" If yes, skip. This makes every job idempotent.

---

## 4. Architecture

```
┌──────────────────────────────────────────────────────────────────────┐
│  CRON: 0 0 * * *  (midnight every day)                              │
│  Adds one job to: claims-dispatch queue                              │
└────────────────────────┬─────────────────────────────────────────────┘
                         │  1 job
                         ▼
┌──────────────────────────────────────────────────────────────────────┐
│  claims-dispatch WORKER (concurrency: 1)                             │
│                                                                      │
│  1. Create ClaimsRunLog → get runId (e.g. "2026-05-05")             │
│  2. Cursor through claims where:                                     │
│       status: "submitted"                                            │
│       submittedAt: { $gte: startOfDay, $lte: endOfDay }             │
│  3. For each claim → add 1 job to claims-adjudicate queue           │
│  4. Update ClaimsRunLog.totalDispatched                              │
└────────────────────────┬─────────────────────────────────────────────┘
                         │  N jobs
                         ▼
┌──────────────────────────────────────────────────────────────────────┐
│  claims-adjudicate WORKER (concurrency: 50)                          │
│                                                                      │
│  Step 1:  Check idempotency (skip if already processed)             │
│  Step 2:  Validate policy eligibility  → POLICY_INACTIVE            │
│  Step 3:  Check sum insured (with Redis lock) → SUM_INSURED_EXHAUSTED│
│  Step 4:  Check procedure coverage     → OUTSIDE_COVERAGE           │
│  Step 5:  Run fraud detection          → FRAUD_FLAGGED              │
│  Step 6:  Apply deductible             → DEDUCTIBLE_NOT_MET         │
│  Step 7:  Calculate reimbursement      → compute DR/CR lines        │
│  Step 8:  Validate DR = CR             → DR_CR_MISMATCH             │
│  Step 9:  Insert JournalVoucher to DB  → DB_WRITE_ERROR             │
│  Step 10: Update claim status + log    → success                    │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 5. MongoDB Schema Design

### `claims_run_logs` — one document per daily run

```js
{
  _id: ObjectId,
  runId: "2026-05-05",           // date string, unique per day
  triggeredAt: ISODate,
  status: "running" | "completed" | "failed",
  totalDispatched: Number,
  totalApproved: Number,
  totalRejected: Number,
  totalFlagged: Number,          // fraud-flagged, needs manual review
  totalFailed: Number,           // system errors
  completedAt: ISODate,
}
```

### `claim_processing_logs` — one document per claim per run

```js
{
  _id: ObjectId,
  runId: "2026-05-05",
  claimId: ObjectId,
  memberId: ObjectId,
  status: "pending" | "approved" | "rejected" | "flagged" | "failed",
  outcome: null | "approved" | "rejected",
  failureCategory: null | "POLICY_INACTIVE" | "SUM_INSURED_EXHAUSTED" | ...,
  failureReason: null | String,
  fraudFlags: [ String ],         // e.g. ["DUPLICATE_PROCEDURE_30D"]
  approvedAmount: Number | null,
  memberPayable: Number | null,
  voucherId: ObjectId | null,
  processedAt: ISODate | null,
  createdAt: ISODate,
}
// Indexes:
// { runId: 1, claimId: 1 }  unique
// { runId: 1, status: 1 }
// { memberId: 1, runId: 1 }
```

### `journal_vouchers` — accounting record per approved claim

```js
{
  _id: ObjectId,
  claimId: ObjectId,
  memberId: ObjectId,
  runId: "2026-05-05",
  voucherDate: ISODate,
  lines: [
    { account: "Claims Payable",    type: "DR", amount: 45000 },
    { account: "Member Deductible", type: "DR", amount: 5000  },
    { account: "Claims Liability",  type: "CR", amount: 50000 },
  ],
  totalDR: 50000,
  totalCR: 50000,
  createdAt: ISODate,
}
```

---

## 6. Redis Usage in This System

### 6a — Fraud Detection Cache

```
Key:   claim:member:{memberId}:recent-claims
Value: JSON → [{ procedureCode, claimDate, amount }, ...]
TTL:   2592000 (30 days)

Write: after every approved claim
Read:  at the start of fraud detection step
```

### 6b — Distributed Lock (Sum Insured)

```
Key:   lock:member:{memberId}:sum-insured
Value: workerJobId (to identify the lock holder)
TTL:   5000ms (auto-releases if worker crashes)

Acquire:  SET lock:member:X NX PX 5000
Release:  DEL lock:member:X  (only if value === workerJobId)
```

### 6c — Annual Utilisation Cache

```
Key:   member:{memberId}:utilisation:{year}
Value: total claimed so far (Number, in paise)
TTL:   until end of policy year

Increment: redis.incrby(key, approvedAmount) after each approval
Read:      before every sum-insured check
```

This avoids a MongoDB aggregation query on every single claim.

---

## 7. Fraud Detection Rules

Each rule returns a flag string if triggered, or null if clean:

```js
const fraudRules = [
  {
    code: 'DUPLICATE_PROCEDURE_30D',
    check: async (claim, recentClaims) => {
      const recent = recentClaims.find(
        c => c.procedureCode === claim.procedureCode
      );
      return recent ? 'Same procedure claimed within 30 days' : null;
    }
  },
  {
    code: 'AMOUNT_EXCEEDS_TYPICAL',
    check: async (claim, _) => {
      const typical = PROCEDURE_TYPICAL_AMOUNTS[claim.procedureCode];
      return claim.amount > typical * 2 ? 'Amount 2x above typical range' : null;
    }
  },
  {
    code: 'MULTIPLE_HOSPITALS_SAME_DAY',
    check: async (claim, recentClaims) => {
      const sameDay = recentClaims.filter(
        c => c.claimDate === claim.claimDate && c.hospitalId !== claim.hospitalId
      );
      return sameDay.length > 0 ? 'Claims from multiple hospitals on same day' : null;
    }
  }
];

// A flagged claim is NOT auto-rejected — it goes to manual review queue
// Only a system failure or eligibility failure is auto-rejected
```

---

## 8. The Deductible + Reimbursement Calculation

```
Member's annual deductible:     ₹10,000
Already paid this year:         ₹7,000
Remaining deductible:           ₹3,000

Claim amount:                   ₹50,000
After deductible:               ₹50,000 - ₹3,000 = ₹47,000
Co-pay (20%):                   ₹47,000 × 0.20 = ₹9,400
Insurer pays:                   ₹47,000 - ₹9,400 = ₹37,600
Member pays total:              ₹3,000 (deductible) + ₹9,400 (co-pay) = ₹12,400

Journal Voucher:
  DR  Claims Payable      ₹37,600   ← insurer's liability to hospital
  DR  Member Receivable   ₹12,400   ← member owes this
  CR  Claims Liability    ₹50,000   ← original claim amount
  ─────────────────────────────────
  DR Total = CR Total = ₹50,000   ✓ balanced
```

---

## 9. Observability Queries

```js
// Claims breakdown for today's run
ClaimProcessingLog.aggregate([
  { $match: { runId: '2026-05-05' } },
  { $group: { _id: '$status', count: { $sum: 1 } } }
]);
// → approved: 43200, rejected: 4100, flagged: 180, failed: 12

// Most common rejection reason
ClaimProcessingLog.aggregate([
  { $match: { runId: '2026-05-05', status: 'rejected' } },
  { $group: { _id: '$failureCategory', count: { $sum: 1 } } },
  { $sort: { count: -1 } }
]);
// → DEDUCTIBLE_NOT_MET: 2100, POLICY_INACTIVE: 1200, SUM_INSURED_EXHAUSTED: 800

// All flagged claims for manual review
ClaimProcessingLog.find({ runId: '2026-05-05', status: 'flagged' })
  .populate('claimId');

// A specific member's claim history
ClaimProcessingLog.find({ memberId: ObjectId('...') })
  .sort({ createdAt: -1 });
```

---

## 10. Implementation Order

1. Mongoose models: `ClaimsRunLog`, `ClaimProcessingLog`, `JournalVoucher`
2. `claims-dispatch.queue.js` + cron at `0 0 * * *`
3. `claims-adjudicate.queue.js`
4. `claims-dispatch.worker.js` — cursor + fan-out
5. `claims-adjudicate.worker.js` — all 10 steps with structured failure logging
6. Redis helpers: fraud cache, distributed lock, utilisation counter
7. Register both workers in `workers.js`
8. Add `/claims-run/status/:runId` route in `index.js`
9. Add both queues to Bull Board dashboard

---

## 11. Key Lessons From This Use Case

| Concept | Where It Appears |
|---------|-----------------|
| Two-queue fan-out | dispatch → per-claim jobs |
| Idempotency | Skip already-processed claims |
| Distributed lock | Prevent double-spend on sum insured |
| Redis cache | Utilisation counter, fraud detection history |
| Structured failure categories | 7 distinct outcome codes |
| Floating-point safety | All amounts stored in paise (integers) |
| Partial re-run safety | Cursor-based dispatch, per-claim logs |
