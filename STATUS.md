# SlipBot — Current Status

> **Single source of truth for what is built, what is fixed, what is missing, and what to do before deploy.**
>
> - **Last updated:** 2027-01-01
> - **Repository:** [PrincewillRf/whatsapp-receipt-automation](https://github.com/PrincewillRf/whatsapp-receipt-automation)
> - **Current pushed HEAD:** `edb989b` on `main`
> - **Product:** SlipBot — multi-tenant, WhatsApp-first branded PNG receipt / invoice bot (Node 22 + TypeScript + Express + Satori/Resvg + Postgres/SQLite)

---

## 1. TL;DR

| Area | Status | Notes |
| --- | --- | --- |
| Core v1 product (receipts, templates, parser, billing, admin) | ✅ Built | ~13k LOC, 5 receipt layouts plus auto-filled client forms, dual DB adapters, admin SPA |
| TypeScript build (`npm run build`) | ✅ Passing | Strict `tsc`, 0 errors at `0e499fc` |
| Verification suite (`npm test`) | ✅ Passing | Full `verify-mvp.ts` suite green, incl. new security/billing tests |
| Dependency audit (`npm audit`) | ✅ 0 vulnerabilities | zod 4.6.7, satori 0.67.2, express 4.21 |
| Phase-1 security / billing / trust lockdown | ✅ Code complete & pushed | Commits `89a588c`, `d84ecf3`, `9a5471c` |
| Production deployment (Render + Neon) | ⚠️ **Not verified by the build** | Code is pushed; required env vars must be set **before** the next deploy or the app now refuses to boot |
| SlipBot **v2** credit/debt/reminders spec | 🟡 **~40% already exists** | Partial payments, invoices, bank details, status badges, balances already shipped; **OWING / partial SETTLE / due dates / reminder worker still missing** (see §6) |
| Client designed-form auto-fill ("cashier mode") | ✅ **Shipped & pushed** (`edb989b`) | Known classic form auto-recognized (dHash); **arbitrary new forms auto-mapped by vision AI** when `GEMINI_API_KEY`/`OPENAI_API_KEY` is set, else safe letterhead fallback. Filled in cashier handwriting with a verify QR; persists until template change/clear |
| Parser accuracy + INV numbering | ✅ **Shipped & pushed** (`ee5afc5`) | Comma-less multi-item orders, trailing channel words, inline/trailing customer names fixed; invoices now use a separate `INV-####` sequence |
| CI workflow | ✅ **Live & passing** | `.github/workflows/ci.yml` on every push/PR; first `main` run **succeeded** (build + full suite, ~41s) |

---

## 🆕 Latest changes (2027-01-01, commits `ee5afc5` → `edb989b`)

- **Cashier-fill templates (`mapped_form`):** new `src/services/mappedTemplateRenderer.ts` composites live values onto an uploaded blank form at normalized field coordinates (header/customer fields, 7-row item grid, totals, notes). The classic Receipt sheet ships as a built-in profile (`assets/templates/classic-receipt-form.jpg` + field map). Uploads are fingerprinted with a 64-bit dHash (`imageDHash`/`hexHashDistance` in `templateImage.ts`); a match auto-activates the mode and stores `template_profile` (new additive DB column). Otherwise uploads use the clean letterhead layout. Mode persists until `UPDATE TEMPLATE` / `CLEAR TEMPLATE`. Verified end-to-end with a real order (RCP-0010) and a regression test.
- **Parser fixes:** split comma-less merged items on embedded quantity markers; strip leftover payment-channel filler (`…78k Transfer` after OPay extraction); recognize `name -Emeka` and trailing `,Emeka`; a follow-up `Customer:/Name:/Phone:` message now amends the pending confirmation draft.
- **Invoice numbering:** separate per-business `INV-####` sequence (`invoice_prefix`, `last_invoice_seq`) vs `RCP-####`; both Postgres and SQLite migrated additively; `PAID`/`WAYBILL` accept `INV-` codes.
- **Custom-template noise fix:** uploaded artwork now renders as a contained header band with live data on a clean white sheet (no more full-bleed + translucent double overlay).
- **Observability:** HTTP access/audit log middleware (4xx warn / 5xx error); CI workflow live and green.
- **Form calibration (`08f4327`):** field coordinates re-measured from the form's actual pixel rule lines (Name/Phone/Notes/table baselines and right-aligned totals); fill typeface switched from DejaVu to **Liberation Sans** (Arial-metric, matching the form's bold labels) with DejaVu retained only for the ₦ glyph.
- **Cashier handwriting + QR (`0e499fc`):** filled values now use the bundled OFL **Patrick Hand** handwriting font for a human-cashier look; a scannable verification QR (short `/v/<code>` URL, generated with the existing `qrcode` dependency) plus a **SCAN** label is composited into the empty gap between the Notes box and totals.
- **Overflow safety (`87652ff`):** the classic form has a fixed 7-row grid; orders with more items automatically fall back to the flowing standard layout so no line is silently dropped.
- **Handwriting + QR (`0e499fc`):** filled values use the bundled OFL **Patrick Hand** font; a scannable verification QR + SCAN label is composited into the form's center gap.
- **🤖 Automatic mapping for arbitrary forms (`edb989b`):** new `src/services/templateMapper.ts` sends an unrecognized uploaded form once to a multimodal model (**Gemini** via `GEMINI_API_KEY`/`GOOGLE_API_KEY`, or **OpenAI vision** via the existing `OPENAI_API_KEY` + `gpt-4o-mini`) and normalizes the returned field/table boxes into the renderer's map. The map is persisted in the new additive `template_field_map` column and every later receipt renders without another AI call. Missing key / API failure / low-confidence or incomplete mapping safely falls back to the clean letterhead layout. Built-in dHash profile matching stays instant/free for known forms.

**Bottom line:** the v1 product and the P0/P1 lockdown are finished, tested, and on `main`. The next engineering phase is the v2 informal-credit loop (debtor ledger + partial settlement + automated reminders).

---

## 2. What the program does today (shipped v1 surface)

- WhatsApp-style natural-language sale parser tuned for Nigerian MSMEs: `2x Sneakers at 25k each`, `1.2m`, commas, ₦/N symbols, OPay/PalmPay/Moniepoint/Kuda/USDT/POS/Cash channels, logistics auto-items (delivery/waybill/rider/park), deposits/part-payments/balances, multi-line pasted orders with `Name:` / `Phone:` labels.
- **PNG receipts rendered server-side** (no Chromium): 1080px output via Satori + `@resvg/resvg-js`, five layouts — Modern, Banner, Booklet, Thermal POS, and an **Auto-Filled Client Form** (`mapped_form`, cashier-style coordinate fill with handwriting font + verify QR) — plus custom uploaded letterhead, logo, and photo/typed signatures with white-background removal.
- **Invoices & credit states:** `INVOICE <sale>` creates an `UNPAID` document with bank details; `PAID <CODE> [channel]` settles it and re-renders; `PART_PAID` is supported at creation time from deposit/balance text.
- **Commerce helpers:** `WAYBILL <CODE>` dispatch-rider summary, `SET BANK Bank | 0123456789 | Name`, QR verification pages.
- **Multi-tenant:** phone-number identity (owner + staff), per-business prefix/currency/branding/plan/credits, owner-number migration, multiple Meta WhatsApp channels with per-number tokens.
- **Billing:** Free 15 watermarked receipts/month, Pro (₦3,500 default) with 50 Mode-B sends/month + staff + monthly reports, PAYG receipt packs (₦1,000/50, ₦2,000/120+20 Mode-B), Mode-B add-on (₦1,500/100), Paystack checkout + signed webhook, sandbox mode with zero keys.
- **Operator console:** vanilla JS SPA at `/admin-console` (businesses, pricing/credits, WhatsApp numbers, receipts, owner migration) and a WhatsApp Simulator for testing.
- **Storage:** PostgreSQL in production (`pg`), zero-config `node:sqlite` locally; repositories implemented in **both** `src/db/postgres.ts` and `src/db/sqlite.ts`.

---

## 3. Phase-1 lockdown — what was fixed

All items below are committed and pushed. Evidence: `npm run build` ✅, `npm test` ✅, `npm audit` = 0, plus live boot/probe checks.

### 🔴 Critical
1. **Simulator takeover closed** — `/api/sim/*` is disabled (404) when `SIMULATOR_ENABLED` is off (default in production); if explicitly enabled in prod it requires the admin key. The Simulator tab auto-hides from `/health`. Production `/` is now a lightweight public lookup page (`public/landing.html` + `landing.js`); the full SPA lives at **`/admin-console`**.
2. **Payment bypass closed** — the browser checkout callback no longer trusts the form. New tested `completeCheckoutPayment()` fulfills **sandbox only** instantly; `paystack` orders require server-to-server `transaction/verify` with exact status, kobo amount, reference, and business metadata. The "Simulate payment" button renders for `sandbox` only. Reference entropy raised to 8 random bytes.
3. **QR verification collision fixed for new receipts** — QR codes and all WhatsApp captions now use the globally-unique `/verify/<verifyToken>` (new `getPublicVerifyTokenUrl()`). The legacy `/v/<receiptCode>` route stays live for already-printed QR codes. `/verify/:token` now uses the single shared `renderVerificationHtml`, fixing the hardcoded **PAID** badge for `UNPAID` / `PART_PAID` invoices.
4. **Admin API fail-open fixed** — shared constant-time `adminKeyAuth`; production with no `ADMIN_API_KEY` returns 503 (and startup now fails fatally if it is missing or < 24 chars).
5. **Forged webhooks blocked** — production requires `WHATSAPP_APP_SECRET` and enforces `X-Hub-Signature-256`.
6. **Ephemeral-SQLite data-loss trap closed** — production refuses to start without a `postgres(s)://` `DATABASE_URL`.

### 🟠 Hardening & reliability
- Fatal `getProductionConfigErrors()` startup validation (admin key length, WhatsApp secret, Postgres URL format).
- `helmet` CSP/security headers, `compression`, and `express-rate-limit` (global, admin, simulator, webhook, verification, and a stricter `/checkout` limiter); `trust proxy` set.
- `createAsyncRouter()` wrapper so rejected async handlers reach the error middleware; `unhandledRejection` / `uncaughtException` handlers; graceful SIGTERM/SIGINT shutdown with DB close.
- Billing integrity: consumed credits/Mode-B counters are **refunded** if receipt insert/render fails.
- Mode-B monthly counter now resets lazily via persisted WAT month marker (`mode_b_period`).
- Pro purchases set `pro_expires_at` (+30 days, extending active subscriptions); legacy Pro rows with NULL expiry remain grandfathered.
- Logos persist in new additive `businesses.logo_data` (compressed data URI); renderer reads `logoData` then falls back to disk.
- Receipt images send `Cache-Control: no-cache` so PAID re-renders replace stale UNPAID images.
- Postgres TLS verification defaults **on** for managed providers.
- Google Fonts removed; Inter self-hosted from `@fontsource/inter` via `/fonts/inter` + `public/fonts.css`.
- Dockerfile rewritten (deps → builder → prod-deps → runtime), devDependencies pruned, runs as non-root `node`; `.dockerignore` added.
- Dependencies: zod **4.6.7**, satori **0.67.2** (audit advisories resolved), `@types/express` aligned to v4, unused `@fontsource/noto-sans` removed.
- Tests added: Paystack charge matcher, sandbox-vs-Paystack checkout completion + idempotency, token tenant isolation, `PAID/PART_PAID/UNPAID` verification HTML amounts, monthly-period pinning.

---

## 4. Current data model (as shipped)

**`businesses`** includes: identity/contact, `logo_path` + **`logo_data`**, currency, `receipt_prefix`/sequence counters, branding (`accent_color`, `template_key`, `custom_template_bg`, `signature_image/text`), bank (`bank_name`, `account_number`, `account_name`), plan/quotas (`plan`, `custom_monthly_limit`, `show_watermark_override`, `mode_b_enabled`, `receipt_credits_balance`, `mode_b_credits_balance`, `mode_b_used_this_month`, **`mode_b_period`**, **`pro_expires_at`**), onboarding state, `pending_action_json`.

**`receipts`** includes: per-business sequential `receipt_number`, globally-unique `verify_token`, customer name/phone, `items_json`, money columns (`subtotal`, `discount`, `delivery_fee`, `total`, **`amount_paid`**, **`balance_due`**), **`payment_status`** (`PAID` | `PART_PAID` | `UNPAID`), `payment_method`, currency, raw message, delivery mode, watermark flag, image path, timestamps.

Other tables: `staff_members`, `payments`, `chat_logs`, `whatsapp_channels`, `app_settings`, `processed_webhooks`.

> Schema changes are additive only (`ADD COLUMN IF NOT EXISTS` in `db/schema.postgres.sql`; `ensureColumn` PRAGMA pattern in `sqlite.ts`). Postgres schema auto-applies on boot.

---

## 5. How to run, test, and deploy

### Local (zero keys required)
```bash
npm ci            # if PowerShell blocks npm.ps1, use: npm.cmd ci
npm run dev       # tsx watch src/server.ts  (SQLite + Simulator + sandbox Paystack)
npm run build     # tsc type-check/emit
npm test          # tsx src/scripts/verify-mvp.ts  (rendered PNGs land in data/verify/)
npm run seed      # optional sample businesses
```
Open `http://localhost:3000` (dev root = Simulator + Admin SPA). In production the operator console is `/admin-console`.

### Required environment variables (production)
The app now **fails fast at boot** if the first three are missing/invalid:

| Variable | Required in prod | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | ✅ must start `postgres://` / `postgresql://` | Neon/Supabase connection string |
| `ADMIN_API_KEY` | ✅ ≥ 24 chars | Unlocks `/api/admin/*` and the console |
| `WHATSAPP_APP_SECRET` | ✅ non-empty | Verifies Meta webhook signatures |
| `WHATSAPP_VERIFY_TOKEN` | ⚠️ must match Meta dashboard | Webhook GET challenge; change the built-in default |
| `WHATSAPP_ACCESS_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` | Optional if channels are managed in Admin UI | Env-seeds the first channel |
| `PAYSTACK_SECRET_KEY` | Optional | Blank = sandbox checkout; set `sk_…` for live payments |
| `SIMULATOR_ENABLED` | Defaults to `false` in prod | Set `true` only for a key-protected demo |
| `PUBLIC_BASE_URL` / `APP_BASE_URL` | Recommended | Used in QR + verification links (must be your real https domain) |
| `FREE_MONTHLY_LIMIT`, `PRO_MONTHLY_PRICE_NGN` | Optional fallbacks | **Runtime prices live in `app_settings` / Admin UI** (default ₦3,500) |
| `OPENAI_API_KEY` | Optional | Messy-message fallback; deterministic parser runs first at $0 |

### Deploy (Render + Neon)
1. Set the env vars above in Render **before** the new release rolls out (otherwise the new fatal validation crash-loops the service). `render.yaml` already sets `SIMULATOR_ENABLED=false` and auto-generates `ADMIN_API_KEY` / `WHATSAPP_VERIFY_TOKEN` for **new** blueprints — set secrets manually for pre-existing services.
2. Push to `main` → Render builds the Docker image and boots; the Postgres schema migrates additively on start.
3. Point the Meta webhook to `https://<your-domain>/webhooks/whatsapp` with the same verify token; subscribe to messages.
4. After deploy: open `/admin-console`, enter the admin key, confirm the WhatsApp channel is active, and send a test sale.
5. Re-upload any older merchant **logos once** if they only existed on the previous ephemeral container disk (new uploads persist in the DB).

---

## 6. SlipBot v2 spec progress matrix

Compared against [`SLIPBOT_V2_SPEC.md`](./SLIPBOT_V2_SPEC.md). Note the codebase already shipped part of the vision under slightly different names (`PART_PAID` vs the spec's `PARTIAL`; `SET BANK` vs `UPDATE BANK`).

### 6.1 Database schema
| Spec item | State | Actual implementation |
| --- | --- | --- |
| `receipts.doc_type` (`RECEIPT`/`CREDIT_NOTE`) | ⬜ Missing | No `doc_type` column; invoices are currently inferred from `payment_status='UNPAID'` |
| `receipts.payment_status` | ✅ Exists | Values are **`PAID` / `PART_PAID` / `UNPAID`** (spec wrote `PARTIAL`) |
| `receipts.amount_paid` | ✅ Exists | `NUMERIC(14,2)` / SQLite REAL |
| `receipts.balance_due` | ✅ Exists | Same |
| `receipts.due_date` | ⬜ Missing | No due-date column or parser |
| `businesses.bank_details` (single text) | 🟡 Equivalent exists | Structured `bank_name` + `account_number` + `account_name` (stronger validation); no single free-text column |

### 6.2 Text parser (`src/parser/`)
| Spec item | State | Notes |
| --- | --- | --- |
| `on credit` | ✅ | `unpaidRegex` in `extractors.ts` |
| `balance` / `bal` | ✅ | `extractPaymentBreakdown` |
| `deposit` / `part payment` | ✅ | Deposit + part-payment regexes |
| `owing` | ✅ | Included in balance regex |
| `to pay` phrase | ⬜ | Not matched as a distinct credit phrase |
| Split-payment math (`balanceDue`, status) | ✅ | `computePaymentBreakdown` (paid / partial / unpaid / overpay) |
| Relative due dates (`Friday`, `in 7 days`, `next week`, `on the 30th`) | ⬜ | No date extraction; `utils/time.ts` only computes WAT period boundaries |

### 6.3 WhatsApp commands (`src/services/botEngine.ts`)
| Spec command | State | Notes |
| --- | --- | --- |
| `OWING` ledger | ⬜ Missing | No aggregate debtor command/customer ledger table |
| `SETTLE <CODE>` / `PAID <CODE> <AMOUNT>` | 🟡 Partial | `PAID <CODE> [channel]` settles the **full** balance and re-renders; no `<AMOUNT>` partial argument and no `SETTLE` alias. DB layer `updateReceiptPayment()` already accepts arbitrary amounts |
| `UPDATE BANK <details>` | ⬜ Name differs | **`SET BANK <Bank> \| <10-digit acct> \| <Name>`** exists with validation and is owner-only |

### 6.4 Renderer & verification
| Spec item | State | Notes |
| --- | --- | --- |
| Status labels on 1080px PNG | ✅ | Badges: `PAID`, `PART PAYMENT`, `UNPAID INVOICE`; totals labels `TOTAL PAID` / `ORDER TOTAL` / `TOTAL DUE`. The literal "PAID IN FULL" appears in the waybill text, not the PNG badge |
| Footer: Amount Paid / Balance Due | ✅ | `buildTotalsBox` for partial/unpaid |
| Footer: Due Date | ⬜ | Block exists but no due date data |
| Footer: Merchant bank details | ✅ | `buildBankDetailsBlock` (partial/unpaid only) |
| Verification page status + balance | ✅ | Shared `renderVerificationHtml` shows status pill, paid/balance rows; both `/v/:code` and `/verify/:token` use it; legacy URLs preserved |

### 6.5 Automated debt reminders (`src/jobs/creditReminders.ts`)
| Spec item | State |
| --- | --- |
| Daily due-balance scan | ⬜ No `src/jobs/` directory, no scheduler/cron route |
| Mode-B Utility template reminder with balance + link + bank | ⬜ Not built (Mode-B send + wallet metering already exist and are reusable) |
| Wallet deduction order (Pro cap → PAYG Mode B → skip) | ✅ The ordering engine exists in `billing/wallet.ts` and can be reused for reminders |

### 6.6 Verification suite (`src/scripts/verify-mvp.ts`)
| Spec item | State |
| --- | --- |
| Partial-payment parsing | ✅ Covered (deposit/balance/part-payment cases) |
| `PAID` settlement balance update | ✅ Covered (full settlement + re-render) |
| `OWING` summary | ⬜ |
| `SETTLE` partial balance updates | ⬜ (command-level; DB method is tested indirectly) |
| Reminder worker triggers | ⬜ |

**v2 completion estimate:** the money/ledger foundation is ~60% present. Net-new work is mainly: `due_date` + `doc_type` columns, due-date parser, `customers`/debtor aggregation, `OWING` + partial `SETTLE` commands, due-date footer, and the reminder worker + cron trigger + tests.

---

## 7. Known issues & residual technical debt

**Security / trust**
- Legacy `/v/:receiptCode` remains globally resolvable by sequential code (e.g. `RCP-0001`) for old QR images; it is rate-limited and masks customer names, but codes are enumerable. New receipts use unguessable tokens. Future: issue globally-unique public codes or scope `/v` by merchant.
- Admin auth is a single shared key (no per-operator accounts, no audit log of admin mutations).
- Rate-limit counters are in-memory (correct for one Render instance; revisit with Redis if scaled horizontally).

**Architecture / scale**
- No background queue: WhatsApp processing runs inline after the webhook's 200 ack; Meta retries are de-duplicated via `processed_webhooks`, but long render bursts rely on the in-process render queue (cap 2).
- Receipt PNGs are cached on local disk and regenerated on miss; logos now live in Postgres, but PNGs/templates can grow DB size — move blobs to Cloudflare R2/S3 at scale.
- No HTTP-level/Supertest tests and no browser E2E; the suite tests services, parsers, DB adapters, and renderers directly.
- SQLite and Postgres adapters are maintained by hand (some drift risk); CI currently runs the SQLite-backed suite only (no Postgres service container yet).
- CI runs on GitHub-hosted runners; branch protection / required checks are not configured yet.

**Product gaps**
- No inventory/stock deduction, no customer ledger/statements, no CSV/accounting export, no proactive daily sales digest, no `wa.me` deep links on verification pages.
- Pro subscription is a 30-day entitlement granted by one-time Paystack charge — **recurring Paystack Subscriptions are not wired** (renewal is manual today).
- **Mapped client forms:** one hand-calibrated profile ships built-in (the classic 489×693, 7-row Receipt sheet). Other form geometries are auto-mapped by the vision provider **only when an API key is configured** (`GEMINI_API_KEY` free tier recommended, or `OPENAI_API_KEY`); without a key, unknown designs use the clean letterhead layout until a profile is added. Vision coordinates are approximate on unusual layouts — the safe fallback prevents broken output, and a future drag-and-drop Admin mapper remains the manual refinement path. Orders with **>7 item rows** automatically fall back to the flowing standard layout. The classic form has no native Paid/Balance/Bank/QR slots, so payment status/balance/verify-code are written into **Notes** and the verify QR is composited into the empty center gap.

---

## 8. Recommended next steps (priority order)

1. **Deploy readiness (ops):** set the five env vars in Render, deploy `main`, run one real WhatsApp sale + one Paystack sandbox/live check, confirm the Neon columns migrated.
2. ~~**Push CI:** refresh `gh` scope and push `.github/workflows/ci.yml` (§9).~~ ✅ **Done** — workflow pushed (`f51a4d7`), `workflow` scope granted, first runs green.
3. **v2 debt loop (revenue feature):**
   - Add `due_date` (+ optional `doc_type`) via additive migration in both adapters.
   - Add due-date parser phrases to `src/parser/`.
   - Add `customers` aggregation (or group receipts by `customer_phone`) and the `OWING` command.
   - Extend `PAID <CODE> [AMOUNT]` / add `SETTLE <CODE> <AMOUNT>` using the existing `updateReceiptPayment()` math.
   - Render due date in the PNG footer + verification page.
   - Add `src/jobs/creditReminders.ts` + a protected `POST /api/cron/reminders` triggered by GitHub Actions schedule (no paid Render cron), reusing `sendModeBTemplateReceipt`-style delivery and `billing/wallet.ts` metering.
   - Add the missing `verify-mvp.ts` cases.
4. **Retention/monetization:** automated 8 PM WAT sales digest, CSV export for micro-loan readiness, then inventory deduction.
5. **Scale hardening:** R2 object storage, Redis-backed rate limit/queue, Paystack recurring subscriptions, HTTP route tests.

---

## 9. Repository / git state

Pushed commits on `main` (newest first):

| Commit | Description |
| --- | --- |
| `edb989b` | Vision-AI auto-mapping for arbitrary uploaded forms (`templateMapper` + `template_field_map`) |
| `0e499fc` | Cashier handwriting font (Patrick Hand) + verification QR on mapped forms |
| `08f4327` | Pixel-calibrated form coordinates; Liberation Sans fill typeface |
| `87652ff` | Mapped forms with >7 items fall back to flowing layout |
| `8a547d6` | **Cashier-fill `mapped_form` renderer** + dHash auto-recognition + `template_profile` |
| `81787d2` | STATUS.md refresh for the template/parser/INV releases |
| `9a2152c` | HTTP access/audit log middleware |
| `ee5afc5` | Parser accuracy fixes + separate `INV-####` invoice sequence + custom-template noise fix |
| `f51a4d7` | Add GitHub Actions CI workflow (build + `verify-mvp` suite) — first run **passed** |
| `056dcad` | Add `STATUS.md` + README/spec links |
| `9a5471c` | Production landing/lookup, fatal config guards, `completeCheckoutPayment`, self-hosted Inter, new tests |
| `d84ecf3` | Hardened multi-stage Dockerfile, `.dockerignore`, Render config |
| `89a588c` | Phase-1 security/billing/verification/reliability/dependency overhaul |
| `498c5ae` | Ignore `Neon Conn String.txt` |
| `5ea2029` | Add `SLIPBOT_V2_SPEC.md` |

**CI/CD:** `.github/workflows/ci.yml` is pushed and runs `npm ci` → `npm run build` → `npm test` on every push/PR to `main` (public repo = free Actions minutes). The `workflow` OAuth scope was granted via `gh auth refresh` on 2027-01-01.

**Secret hygiene:** `Neon Conn String.txt` has never been committed (verified via full-history `git log --all`); it is now git-ignored. If the Desktop is synced by OneDrive or the string was ever shared, rotate the Neon password as a precaution.
