# SlipBot v2 Implementation Spec: Informal Credit and Debt Reminders

This document outlines the technical tasks for expanding `whatsapp-receipt-automation` after the official v1 launch to support informal credit tracking, partial payments, and automated WhatsApp debt reminders.

> **📊 Implementation progress (what already exists in v1 code vs. what is missing) is tracked in [`STATUS.md` §6 — SlipBot v2 spec progress matrix](./STATUS.md#6-slipbot-v2-spec-progress-matrix).** Several items — partial-payment math, `amount_paid`/`balance_due` columns, bank details, status badges, and unified verification pages — are already shipped under names like `PART_PAID` and `SET BANK`.

## 1. Database Schema (`db/schema.postgres.sql` and `src/db/`)

Keep all schema changes additive (`ADD COLUMN IF NOT EXISTS`) so live production data stays intact.

- [ ] Add columns to the `receipts` table:
  - `doc_type TEXT NOT NULL DEFAULT 'RECEIPT'` (`RECEIPT` or `CREDIT_NOTE`)
  - `payment_status TEXT NOT NULL DEFAULT 'PAID'` (`PAID`, `PARTIAL`, or `UNPAID`)
  - `amount_paid NUMERIC(12,2) NOT NULL DEFAULT 0`
  - `balance_due NUMERIC(12,2) NOT NULL DEFAULT 0`
  - `due_date TIMESTAMPTZ NULL`
- [ ] Add a column to the `businesses` table:
  - `bank_details TEXT NULL` (printed on credit notes and payment reminders)

## 2. Text Message Parser (`src/services/parser.ts`)

- [ ] **Credit Detection:** Match phrases like `on credit`, `to pay`, `balance`, `deposit`, `owing`, and `part payment` using deterministic pattern rules.
- [ ] **Split Payment Math:** Compare `amountPaid` against `totalAmount` to calculate `balanceDue` and set `paymentStatus` to `PAID`, `PARTIAL`, or `UNPAID`.
- [ ] **Due Date Parsing:** Convert relative phrases (`paying Friday`, `in 7 days`, `next week`, `on the 30th`) into standard ISO timestamps.

## 3. WhatsApp Bot Commands (`src/services/botEngine.ts`)

- [ ] `OWING` lists all customers with `balance_due > 0`, showing the receipt code, amount owed, and due date.
- [ ] `SETTLE <CODE>` or `PAID <CODE> <AMOUNT>` logs a full or partial payment on an open credit note, updates `balance_due`, and sends back a fresh `PAID` or updated `PARTIAL` receipt image.
- [ ] `UPDATE BANK <DETAILS>` saves the merchant's bank name, account number, and account name for credit notes and reminders.

## 4. Image Renderer and Public Verification (`src/services/receiptRenderer.ts` and `src/routes/`)

- [ ] **Status Badges:** Print clear status labels on the 1080px PNG (`PAID IN FULL` or `BALANCE DUE: ₦XX,XXX`).
- [ ] **Credit Footer Block:** When `balance_due > 0`, show `Amount Paid`, `Balance Due`, `Due Date`, and `Merchant Bank Details` at the bottom of the receipt image.
- [ ] **Verification Page (`GET /v/:receiptCode`):** Update the public verification page to show current `payment_status` and remaining `balance_due` while keeping older v1 receipt URLs working.

## 5. Automated Debt Reminder Worker (`src/jobs/creditReminders.ts`)

- [ ] Run a daily scheduled check for `receipts` where `balance_due > 0` and `due_date <= NOW()`.
- [ ] Send a Mode B WhatsApp Utility template reminder to the buyer's phone number with the remaining balance, verification link, and merchant bank details.
- [ ] Deduct Mode B message usage through `src/billing/wallet.ts` (Pro monthly cap first, then PAYG Mode B credits, skipping if empty).

## 6. Verification Suite (`src/scripts/verify-mvp.ts`)

- [ ] Add automated tests covering partial payment parsing, `OWING` summaries, `SETTLE` balance updates, and reminder worker triggers.
