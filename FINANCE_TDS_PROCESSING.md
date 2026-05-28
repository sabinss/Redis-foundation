# Quarterly TDS Processing System — Problem Statement & Solution Design

---

## 1. Real-World Context

A bank or NBFC (Non-Banking Financial Company) manages millions of Fixed Deposits (FDs)
and Recurring Deposits (RDs). Under Indian tax law (Section 194A), the bank must deduct
**Tax Deducted at Source (TDS)** on interest income if it exceeds ₹40,000 per year
(₹50,000 for senior citizens).

This deduction must happen at the **end of each quarter** (March 31, June 30, September 30,
December 31), and for every deduction:
- A ledger entry must be created (DR/CR)
- A TDS certificate record (Form 16A data) must be generated
- The tax amount must be reported to the government portal
- The customer's account must be updated

Volumes at scale:
- 2–5 million active FD/RD accounts
- Multiple accounts per customer (customer may have 3 FDs across branches)
- TDS applies only when annual interest crosses the threshold — requires aggregation first
- Certificate generation is I/O heavy (PDF creation or database record insert per account)

---

## 2. Problem Statement

On the **last day of each quarter (March 31, June 30, Sept 30, Dec 31)**, the system must:

1. Aggregate total interest earned per customer across all their accounts in the current financial year
2. Determine if their total interest **crosses the TDS threshold** (₹40,000 / ₹50,000)
3. For customers above the threshold, calculate **10% TDS** on the amount above the threshold (or on full interest if no PAN provided — then 20%)
4. Create a **ledger entry** (DR/CR) for each TDS deduction
5. Generate a **Form 16A record** (TDS certificate data) per customer
6. Update the customer's account balance (net of TDS)
7. Track every customer: processed/skipped/failed and why

### Outcome Categories

| Code | Meaning |
|------|---------|
| `BELOW_THRESHOLD` | Annual interest < ₹40,000 — no TDS applicable, skip |
| `NO_PAN` | Customer has no PAN on file — TDS at 20% instead of 10% |
| `FORM_15G_SUBMITTED` | Customer submitted Form 15G/15H (self-declaration) — TDS exempt |
| `ALREADY_DEDUCTED` | TDS already deducted this quarter (idempotency guard) |
| `DR_CR_MISMATCH` | Ledger entry does not balance |
| `CERTIFICATE_FAILED` | Form 16A record creation failed |
| `DB_WRITE_ERROR` | Account update or ledger insert failed |

---

## 3. Core Challenges

### Challenge 1 — Aggregation Across Multiple Accounts (One Customer, Many FDs)

A customer may have:
- FD #1: ₹15,000 interest this year
- FD #2: ₹18,000 interest this year
- FD #3: ₹12,000 interest this year
- Total: ₹45,000 → TDS applies

You cannot process each FD independently. You must first **group by customer PAN/ID** and sum interest, then decide if TDS applies.

**Solution:** Two-phase processing.
- Phase 1 (dispatch worker): MongoDB aggregation to compute per-customer annual interest. Creates one BullMQ job per customer (not per FD).
- Phase 2 (process worker): Receives the customer + their total interest → applies TDS logic across all their accounts.

### Challenge 2 — Financial Year Boundary

India's financial year runs April 1 → March 31. The quarter-end dates are:
- Q1: June 30
- Q2: September 30
- Q3: December 31
- Q4: March 31

The system must know the **current financial year** to correctly aggregate interest. A customer opening an FD on March 30 and earning ₹500 interest belongs to that financial year, not the next.

**Solution:** Derive `fyStart` and `fyEnd` dynamically:
```js
function getFinancialYear(date) {
  const year = date.getFullYear();
  const month = date.getMonth(); // 0-indexed
  const fyYear = month >= 3 ? year : year - 1; // April = month 3
  return {
    fyStart: new Date(`${fyYear}-04-01T00:00:00.000Z`),
    fyEnd: new Date(`${fyYear + 1}-03-31T23:59:59.999Z`),
    fyLabel: `${fyYear}-${fyYear + 1}`, // "2025-2026"
  };
}
```

### Challenge 3 — Form 16A Certificate Generation is I/O Heavy

Each customer needs a Form 16A record with:
- Customer PAN, name, address
- Deductor (bank) details
- Quarter-wise interest and TDS breakdown
- Total TDS deposited to government

Generating these records (even as DB inserts, not PDFs) is slow. For 500,000 customers, sequential generation = hours.

**Solution:** Separate `tds-certificate` queue. After TDS is deducted and the ledger entry is created, the process worker adds a job to `tds-certificate` queue. Certificate generation runs in parallel (concurrency: 100) without blocking the main TDS deduction flow. If certificate generation fails, TDS deduction is not rolled back — it is tracked separately.

### Challenge 4 — Government Portal Reporting Batch

The government (TRACES portal) requires a single `.txt` file (Form 26Q) with all TDS deductions for the quarter, submitted by the 31st of the month after quarter-end. This is a post-processing step.

**Solution:** After all certificates are generated, a `tds-report-export` job creates the Form 26Q file by reading from the `tds_deduction_records` collection and writing to a file or S3.

---

## 4. Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│  CRON: 0 23 28-31 3,6,9,12 *  (11pm on last days of quarter months)   │
│  Filters to only run on the actual last day (checked in worker)        │
│  Adds one job to: tds-dispatch queue                                   │
└──────────────────────────┬──────────────────────────────────────────────┘
                           │  1 job
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  tds-dispatch WORKER (concurrency: 1)                                  │
│                                                                        │
│  1. Verify today is the actual last day of the quarter                 │
│  2. Create TdsRunLog → get runId (e.g. "2025-2026-Q1")                │
│  3. MongoDB aggregation: group FD/RD interest by customerId           │
│     for current financial year                                         │
│  4. For each customer result → add 1 job to tds-process queue         │
│  5. Update TdsRunLog.totalDispatched                                   │
└──────────────────────────┬──────────────────────────────────────────────┘
                           │  N jobs (one per customer)
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  tds-process WORKER (concurrency: 50)                                  │
│                                                                        │
│  Step 1:  Idempotency check (skip if already processed this quarter)  │
│  Step 2:  Fetch customer details + PAN status + Form 15G flag         │
│  Step 3:  Check Form 15G/15H → FORM_15G_SUBMITTED (skip TDS)          │
│  Step 4:  Compare total interest to threshold → BELOW_THRESHOLD       │
│  Step 5:  Determine TDS rate: 10% (with PAN) or 20% (without PAN)    │
│  Step 6:  Calculate TDS amount                                         │
│  Step 7:  Build DR/CR ledger lines                                     │
│  Step 8:  Validate DR = CR → DR_CR_MISMATCH                           │
│  Step 9:  Insert TdsDeductionRecord + LedgerVoucher in DB transaction │
│  Step 10: Debit customer's FD interest account by TDS amount          │
│  Step 11: Add job to tds-certificate queue                             │
│  Step 12: Update CustomerTdsLog as success                             │
└──────────────────────────┬──────────────────────────────────────────────┘
                           │  M jobs (one per customer where TDS applied)
                           ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  tds-certificate WORKER (concurrency: 100)                             │
│                                                                        │
│  Generates Form 16A record in tds_certificates collection             │
│  Failure here does NOT undo TDS — tracked separately in log           │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 5. MongoDB Schema Design

### `tds_run_logs` — one document per quarterly run

```js
{
  _id: ObjectId,
  runId: "2025-2026-Q1",              // FY + quarter, unique
  quarter: "Q1",                       // Q1 | Q2 | Q3 | Q4
  quarterEndDate: ISODate,             // 2026-06-30
  financialYear: "2025-2026",
  status: "running" | "completed" | "failed",
  totalCustomersDispatched: Number,
  totalTdsApplied: Number,             // customers where TDS was deducted
  totalSkippedBelowThreshold: Number,
  totalSkippedForm15G: Number,
  totalFailed: Number,
  totalTdsAmountDeducted: Number,      // sum of all TDS in paise
  completedAt: ISODate,
}
```

### `customer_tds_logs` — one document per customer per run

```js
{
  _id: ObjectId,
  runId: "2025-2026-Q1",
  customerId: ObjectId,
  pan: String | null,
  totalAnnualInterest: Number,         // in paise
  tdsRate: 0.10 | 0.20 | 0,
  tdsAmount: Number,                   // in paise
  status: "pending" | "tds-applied" | "skipped" | "failed",
  skipReason: null | "BELOW_THRESHOLD" | "FORM_15G_SUBMITTED",
  failureCategory: null | "DR_CR_MISMATCH" | "DB_WRITE_ERROR" | ...,
  failureReason: null | String,
  voucherId: ObjectId | null,
  certificateId: ObjectId | null,
  processedAt: ISODate | null,
  createdAt: ISODate,
}
// Indexes:
// { runId: 1, customerId: 1 }  unique
// { runId: 1, status: 1 }
// { customerId: 1, runId: 1 }  ← for customer's TDS history
```

### `tds_deduction_records` — the actual TDS record per customer per quarter

```js
{
  _id: ObjectId,
  customerId: ObjectId,
  pan: String,
  runId: "2025-2026-Q1",
  financialYear: "2025-2026",
  quarter: "Q1",
  totalInterest: Number,               // in paise
  taxableInterest: Number,             // interest above threshold
  tdsRate: Number,
  tdsAmount: Number,                   // in paise
  accounts: [
    { accountId: ObjectId, accountType: "FD", interest: Number }
  ],
  form16AGenerated: Boolean,
  createdAt: ISODate,
}
```

### `ledger_vouchers` — accounting entry for each TDS deduction

```js
{
  _id: ObjectId,
  refType: "TDS",
  refId: ObjectId,                     // tds_deduction_record _id
  voucherDate: ISODate,
  lines: [
    { account: "Customer FD Interest Payable", type: "DR", amount: 45000 },
    { account: "TDS Payable - Govt",           type: "CR", amount: 4500  },
    { account: "Net Interest Payable",         type: "CR", amount: 40500 },
  ],
  totalDR: 45000,
  totalCR: 45000,
  createdAt: ISODate,
}
```

### `tds_certificates` — Form 16A data

```js
{
  _id: ObjectId,
  customerId: ObjectId,
  pan: String,
  runId: "2025-2026-Q1",
  deductorTAN: "BLRA12345G",           // bank's TAN number
  deductorName: "ABC Bank Ltd",
  quarter: "Q1",
  financialYear: "2025-2026",
  totalInterestPaid: Number,
  totalTdsDeducted: Number,
  tdsDepositedToGovt: Boolean,
  certificateNumber: String,           // auto-generated
  issuedAt: ISODate | null,
  createdAt: ISODate,
}
```

---

## 6. The Dispatch Aggregation Query

This is the most important query — it runs once per quarter and fans out per customer:

```js
const { fyStart, fyEnd } = getFinancialYear(new Date());

const cursor = FdAccount.aggregate([
  {
    $match: {
      status: 'active',
      maturityDate: { $gte: fyStart }   // accounts active in this FY
    }
  },
  {
    $group: {
      _id: '$customerId',
      totalInterest: { $sum: '$accruedInterestPaise' },
      accountIds: { $push: '$_id' },
      accountTypes: { $push: '$type' },
    }
  },
  {
    $project: {
      customerId: '$_id',
      totalInterest: 1,
      accountIds: 1,
    }
  }
]).cursor({ batchSize: 500 });

// Stream results — never loads all customers into memory
for await (const customerSummary of cursor) {
  await tdsProcessQueue.add('process-tds', {
    runId,
    customerId: customerSummary.customerId,
    totalInterest: customerSummary.totalInterest,
    accountIds: customerSummary.accountIds,
    fyStart,
    fyEnd,
  });
}
```

---

## 7. TDS Calculation Logic

```
Senior citizen FD holder:
  Annual interest earned:    ₹65,000  (6500000 paise)
  TDS threshold (senior):    ₹50,000  (5000000 paise)
  Taxable interest:          ₹15,000  (above threshold)

  PAN provided?              YES → TDS rate: 10%
  TDS amount:                ₹15,000 × 10% = ₹1,500

  Net interest paid:         ₹65,000 - ₹1,500 = ₹63,500

Ledger Voucher:
  DR  FD Interest Payable          ₹65,000   ← what bank owes customer
  CR  TDS Payable to Govt          ₹1,500    ← bank holds this for govt
  CR  Net Interest Payable         ₹63,500   ← customer gets this
  ─────────────────────────────────────────
  DR Total = CR Total = ₹65,000   ✓ balanced

Without PAN:
  TDS rate: 20% on full interest (not just above threshold)
  TDS = ₹65,000 × 20% = ₹13,000
```

---

## 8. Redis Usage in This System

### 8a — Threshold Status Cache (Avoid Repeated Aggregation)

```
Key:   tds:customer:{customerId}:fy:2025-2026:interest
Value: total interest in paise (Number)
TTL:   until end of financial year (set TTL = seconds until March 31)

Populated: during the dispatch aggregation phase
Read:      by process worker as a fast-path check
```

### 8b — Duplicate Run Guard

```
Key:   tds:run:lock:{quarter}:{fy}
Value: runId
TTL:   48 hours

SET NX before creating TdsRunLog.
If key already exists → another run is in progress or completed.
Prevents accidental double-run.
```

### 8c — Certificate Progress Counter

```
Key:   tds:run:{runId}:cert-progress
Value: counter (Number)
TTL:   7 days

INCR after each certificate is generated.
Dashboard polls this key to show real-time certificate generation progress.
```

---

## 9. Handling the "Last Day of Quarter" Check

BullMQ's cron pattern `0 23 28-31 3,6,9,12 *` fires on days 28–31 of quarter-end months. But not all months have 31 days, and you only want the last day.

**Check inside the dispatch worker, not in the cron pattern:**

```js
function isLastDayOfQuarter(date) {
  const lastDayOfMonth = new Date(date.getFullYear(), date.getMonth() + 1, 0).getDate();
  const isQuarterEndMonth = [2, 5, 8, 11].includes(date.getMonth()); // Mar, Jun, Sep, Dec
  return isQuarterEndMonth && date.getDate() === lastDayOfMonth;
}

// In dispatch worker:
if (!isLastDayOfQuarter(new Date())) {
  console.log('[tds-dispatch] Not the last day of quarter, skipping.');
  return;
}
```

---

## 10. Observability Queries

```js
// Quarter summary
TdsRunLog.findOne({ runId: '2025-2026-Q1' });
// → totalTdsApplied: 145000, totalSkippedBelowThreshold: 850000,
//   totalTdsAmountDeducted: 287500000 (paise = ₹28,75,000)

// Failure breakdown
CustomerTdsLog.aggregate([
  { $match: { runId: '2025-2026-Q1', status: 'failed' } },
  { $group: { _id: '$failureCategory', count: { $sum: 1 } } }
]);

// All customers deducted at 20% (no PAN — follow up required)
CustomerTdsLog.find({ runId: '2025-2026-Q1', tdsRate: 0.20 })
  .populate('customerId', 'name email phone');

// Certificates pending generation
CustomerTdsLog.countDocuments({
  runId: '2025-2026-Q1',
  status: 'tds-applied',
  certificateId: null
});

// A customer's full TDS history across all years
CustomerTdsLog.find({ customerId: ObjectId('...') })
  .sort({ createdAt: -1 });
```

---

## 11. Three-Queue Architecture

```
tds-dispatch    → 1 job/quarter  → fans out customers
tds-process     → 1 job/customer → deducts TDS, creates ledger
tds-certificate → 1 job/customer → generates Form 16A record
```

Why split process and certificate into separate queues?
- If certificate generation is slow (PDF rendering, external API), it must not block TDS deduction
- TDS deduction is the critical financial operation — it must complete fast
- Certificate failures are recoverable without rolling back the deduction
- You can scale certificate workers independently (concurrency: 100) without affecting the deduction workers

---

## 12. Implementation Order

1. Mongoose models: `TdsRunLog`, `CustomerTdsLog`, `TdsDeductionRecord`, `LedgerVoucher`, `TdsCertificate`
2. `tds-dispatch.queue.js` — queue + cron at `0 23 28-31 3,6,9,12 *`
3. `tds-process.queue.js`
4. `tds-certificate.queue.js`
5. `tds-dispatch.worker.js` — `isLastDayOfQuarter` check + aggregation cursor + fan-out
6. `tds-process.worker.js` — all 12 steps, structured failure logging
7. `tds-certificate.worker.js` — Form 16A record creation
8. Register all three workers in `workers.js`
9. Add `/tds-run/status/:runId` and `/tds-run/customer/:customerId` routes
10. Add all three queues to Bull Board dashboard

---

## 13. Key Lessons From This Use Case

| Concept | Where It Appears |
|---------|-----------------|
| Two-phase aggregation | Group by customer first, then process per customer |
| Three-queue pipeline | dispatch → deduct → certificate (each independently scalable) |
| Financial year boundary | `getFinancialYear()` derived from run date, not hardcoded |
| Last-day-of-quarter guard | Inside the worker, not in the cron pattern |
| Separate failure tracking | Deduction failure vs certificate failure are tracked independently |
| Integer arithmetic | All amounts in paise — never floats for money |
| Redis duplicate-run guard | `SET NX` prevents accidental double-run per quarter |
| Idempotency | Check `ALREADY_DEDUCTED` before every deduction |

---

## 14. Side-by-Side Comparison: EMI vs Claims vs TDS

| Dimension | EMI (monthly) | Claims (daily) | TDS (quarterly) |
|-----------|--------------|----------------|-----------------|
| Trigger | 5th of month | Midnight daily | Last day of quarter |
| Unit of work | 1 project | 1 claim | 1 customer |
| Fan-out source | Cursor on projects | Cursor on claims | Aggregation on accounts |
| Queues needed | 2 | 2 | 3 |
| Redis role | None | Lock + cache | Duplicate guard + cache |
| DR/CR validation | Yes | Yes | Yes |
| Failure categories | 4 | 7 | 7 |
| Critical guard | DR=CR | Sum insured lock | Last-day check |
| Post-processing | None | Manual review queue | Govt reporting file |
