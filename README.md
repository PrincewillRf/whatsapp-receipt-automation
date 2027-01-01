# SlipBot — Multi-Tenant WhatsApp PNG Receipt Bot

A single centralized backend that lets **WhatsApp-first businesses** generate crisp, branded **PNG receipts** simply by texting a sale — zero websites, zero apps, zero dashboards for your customers.

> 📊 **[`STATUS.md`](./STATUS.md) — current build/test/deploy status, Phase-1 security fixes, and the item-by-item SlipBot v2 progress matrix.**

## ✨ What it does today (2027-01)

- **WhatsApp-first receipts & invoices** from natural Nigerian-style messages (`2x Sneakers @ 25k each`, `…78k Transfer`, deposits/part-payments, delivery fees, fintech channels).
- **Five PNG layouts** rendered server-side at 1080 px (no Chromium): Modern, Banner, Booklet, Thermal POS, plus an **Auto-Filled Client Form** (`mapped_form`) that writes live values onto a client's designed blank form at calibrated coordinates in a cashier-handwriting font, with a verification QR.
- **Automatic template recognition:** uploading the classic blank Receipt sheet is fingerprinted (dHash) and switches the business to cashier-fill mode — no manual mapping. Other uploads use a clean letterhead layout. The choice persists until the owner runs `UPDATE TEMPLATE` or `CLEAR TEMPLATE`.
- **Separate numbering:** sales/receipts use `RCP-####`; invoices use `INV-####` (independent per-business sequences). An invoice settled with `PAID <CODE>` keeps its number and re-renders as PAID.
- **Trust:** unique token verification pages (`/verify/<token>`), legacy `/v/<code>` kept working, QR codes, business branding/logo/signature, masked customer names.
- **Billing:** Free 15/mo (watermarked) + Pro (₦3,500/mo, 50 Mode-B sends, staff, reports) + PAYG receipt/Mode-B credit packs via Paystack or zero-config sandbox.
- **Multi-tenant + multi-number WhatsApp routing**, owner/staff roles, admin web console at `/admin-console` (production `/` is a lightweight receipt-lookup landing page; in local dev `/` is the Simulator + Admin SPA).

## ⚠️ Production Data Safety & Schema Migration Rules (Read Before Editing)

Future developers and AI coding assistants **MUST NOT** violate the following rules in production:

1. **Never Drop, Truncate, or Reset Production Tables:** Never use `DROP TABLE`, `TRUNCATE`, or destructive column rewrites in `db/schema.postgres.sql` or startup migrations. All schema changes must be additive and idempotent (`ADD COLUMN IF NOT EXISTS` with safe defaults) so live vendor accounts, credit balances, logos, signatures, and receipt history are never lost.
2. **Never Break Existing Receipt Verification URLs (`/v/:receiptCode`):** Never alter or remove the `GET /v/:receiptCode` route or invalidate legacy receipt code formats, as QR codes already generated and shared by vendors must remain verifiable indefinitely.
3. **Always Require `DATABASE_URL` in Production:** Never fall back to ephemeral local SQLite storage when `NODE_ENV=production`; keep `DATABASE_URL` pointed to the persistent PostgreSQL database (Supabase/Neon) so container restarts never wipe data.
4. **Preserve Webhook Idempotency & Atomic Sequences:** Never remove `processed_webhooks` deduplication or atomic `last_receipt_seq` increments, as retries from Meta or Paystack will otherwise duplicate receipts or wallet credits.

## Why This Stack? (Free Tier → Easy Scale)

| Layer | Choice | Why |
| --- | --- | --- |
| **Runtime & API** | **Node.js 22 + TypeScript + Express** | Huge ecosystem for WhatsApp/Paystack webhooks, fast startup, tiny memory footprint |
| **PNG Rendering** | **Satori + `@resvg/resvg-js` + `qrcode`** | **Zero browser / Chromium!** Renders 1080px PNG receipts (~105 KB) in ~50ms on **512MB free tiers** (Render / Railway / Fly.io) instead of crashing Puppeteer |
| **Fonts** | **Inter + bundled Liberation Sans / DejaVu Sans** | Native crisp rendering for **`₦` (Naira)**, **`GH₵`**, **`£`**, **`$`**, **`€`** everywhere |
| **Database** | **SQLite (`node:sqlite`) locally → PostgreSQL (`pg`) via `DATABASE_URL`** | Runs instantly with zero setup; switch to **Supabase / Neon free-tier Postgres** by setting 1 env var |
| **Parser** | **Deterministic NL Parser + optional OpenAI fallback** | Parses *"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."* at **\$0 cost**; optional `OPENAI_API_KEY` handles ultra-messy messages |
| **Delivery** | **Mode A default (Mode B ready)** | Replies inside Meta's free 24-hr reply window; Mode B direct-to-customer Utility template toggleable per Pro business |
| **Monetization** | **Free (15/mo + watermark) + Pro (₦3,500/mo) + PAYG Credit Packs** | Dual billing via Paystack webhook with admin-adjustable pricing in `app_settings` |

## Architecture & Developer Guide

SlipBot keeps business rules inside small, single-responsibility modules with full JSDoc comments so future developers can change pricing, routing, or receipt styling without hunting through route handlers.

### Where Each Business Rule Lives

| Responsibility | File | What to edit here |
| --- | --- | --- |
| **Dynamic pricing & caps** | `src/config/settings.ts` | Default `app_settings` values, TTL cache (30s), validation, and instant cache invalidation on admin edits |
| **Multi-number WhatsApp routing** | `src/channels/whatsappChannels.ts` | `whatsapp_channels` lookup by Meta `phone_number_id`, default outbound fallback, `.env` startup seeding, and token masking |
| **Dual billing & credit wallet** | `src/billing/wallet.ts` | Free 15/mo quota, watermark rule, PAYG credit deduction beyond 15, and Mode B consumption order (`Pro cap -> Mode B credits -> Mode A fallback`) |
| **Checkout & Paystack metadata** | `src/services/billing.ts` | Builds Paystack/sandbox checkouts for `pro_subscription`, `payg_starter`, `payg_growth`, and `payg_mode_b_addon` |
| **WhatsApp commands & onboarding** | `src/services/botEngine.ts` | Onboarding flow, command routing (`HELP`, `PLAN`, `UPGRADE`, `BUY *`, `TODAY`, `FIND`, `STAFF`, `UPDATE *`), and sale parsing |
| **Natural-language sale parser** | `src/services/parser.ts` | Deterministic Nigerian WhatsApp text parser + optional OpenAI fallback |
| **PNG receipt renderer & templates** | `src/services/receiptRenderer.ts` | Satori JSX-like layout tree converted to 1080px PNG via `@resvg/resvg-js` |
| **Cashier-fill client forms** | `src/services/mappedTemplateRenderer.ts` | Coordinate field map + dHash profile matching; composites values/QR onto uploaded blank forms (e.g. `assets/templates/classic-receipt-form.jpg`) |
| **Database repositories** | `src/db/sqlite.ts` & `src/db/postgres.ts` | Dual storage layer implementing `DatabaseRepository` (`src/db/repository.ts`) |
| **Postgres schema** | `db/schema.postgres.sql` | Canonical PostgreSQL schema with idempotent `ALTER TABLE` upgrades and seeded `app_settings` |
| **Owner Admin UI** | `public/index.html`, `public/app.js` | WhatsApp Numbers Manager, Pricing & Credit Packs editor, Business overrides, and Owner Number Migration |

### How to Add a New WhatsApp Command

1. Open `src/services/botEngine.ts` and locate the command block inside `handleIncomingBotMessage()` (after onboarding and `pendingAction` checks, before `parseSaleMessage(text)`).
2. Match the normalized uppercase text (e.g., `if (upper === 'MYCOMMAND')`).
3. If the command restricts access to business owners, check `if (!isOwner)`.
4. Return your response via `finalize([textReply(sender, '...')])` so the simulator/audit chat log records it automatically.
5. Add the command to `formatHelpMessage()` and add an assertion in `src/scripts/verify-mvp.ts`.

### How to Add or Modify a Receipt Template

1. Open `src/services/receiptRenderer.ts`.
2. Receipt layouts are pure Satori flex objects (no headless browser required — keep CSS flexbox-only).
3. To support multiple templates, add a template key (e.g. `templateKey` on `businesses`), write a builder function returning a Satori node tree using `receipt`, `business`, and `formatMoney()`, and select it inside `renderReceiptPng()`.
4. Keep embedded fonts from `assets/fonts/` so `₦`, `GH₵`, `£`, `$`, and `€` render cleanly on Linux containers.
5. Verify rendering by running `npm test` and inspecting the generated PNGs under `data/verify/`.

**Auto-filled client forms (`mapped_form`):** for a designed blank form with labeled blanks and a grid, add a normalized coordinate profile (fields as fractions of the reference image) in `src/services/mappedTemplateRenderer.ts` and a reference image under `assets/templates/`. Uploads are auto-matched by the 64-bit dHash in `src/services/templateImage.ts` (`imageDHash`/`hexHashDistance`); a match activates the profile without manual setup. The classic 7-row Receipt sheet is the built-in `classic-receipt-form-v1` profile. Orders with more than 7 item rows automatically fall back to a flowing layout so no lines are dropped. Filled values use the bundled OFL **Patrick Hand** handwriting face (with Liberation/DejaVu fallbacks for the ₦ glyph).

**Zero-setup for arbitrary client forms:** if an uploaded form does not match a built-in profile, `src/services/templateMapper.ts` asks a multimodal model once to locate its blanks/table grid, validates and clamps the returned coordinates into the same field-map schema, and persists the map on the business (`template_field_map`) — every later receipt then renders deterministically with no further AI calls. Set **`GEMINI_API_KEY`** (free key from Google AI Studio; model defaults to `gemini-3.5-flash-lite`) or reuse **`OPENAI_API_KEY`** with the vision-capable `gpt-4o-mini`. With no key, a failed call, or a low-confidence/incomplete map, the upload safely uses the clean letterhead layout — a broken receipt is never emitted.

## Quick Start (Zero API Keys Needed)

```bash
npm install
npm run build
node dist/scripts/seed.js   # seeds 3 sample businesses (Free ₦, Pro ₦, Custom £)
npm start
```

Open `http://localhost:3000`:
- **WhatsApp Simulator tab:** Test onboarding (`START`), logo upload, natural-language receipts, `TODAY`, `WEEK`, `FIND AKL-0001`, `ADD STAFF`, `UPDATE CURRENCY`, `UPGRADE`, and `BUY CREDITS` (via sandbox Paystack checkout!).
- **Owner Admin tab:** Manage **multiple WhatsApp numbers** (add, switch default, deactivate), edit **pricing & credit packs** live (`app_settings`), customize **any customer's currency/plan/credits/watermark/Mode B**, and **migrate an owner's WhatsApp number** while preserving their profile, credits, and receipt history.

## Run Automated Verification Suite

```bash
npm test
```

## Scaling to Live Production (Free Tier)

> **Follow [PRODUCTION_DEPLOYMENT.md](./PRODUCTION_DEPLOYMENT.md) end-to-end.** It covers the current Meta app/system-user token setup, the exact host env checklist, webhook subscription, smoke tests, and the friend-feedback message template.

1. **Database:** Create a free project on **Supabase** or **Neon**, set `DATABASE_URL=postgresql://...` (schema in `db/schema.postgres.sql` auto-applies on startup).
2. **Hosting:** For a stable free test link, deploy to **Render** Free (`render.yaml` included; URL is permanent but the service sleeps when idle). Back4App Containers also works from the `Dockerfile`, but its free URL expires about 60 minutes after each deploy — use it for an immediate demo or a paid container, not async friend feedback.
3. **WhatsApp Cloud API:** Point Meta webhook to `https://your-domain/webhooks/whatsapp`, subscribe to `messages`, and set `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and `WHATSAPP_APP_SECRET`. On first boot, the env number auto-seeds into `whatsapp_channels` as the default active line; add or rotate lines anytime from the Owner Admin UI.
4. **Paystack Billing:** Set `PAYSTACK_SECRET_KEY` and point Paystack webhook to `https://your-domain/webhooks/paystack`.
5. **Protect Admin API:** Set `ADMIN_API_KEY` in production. The web UI attaches all navigation/simulator handlers before fetching protected `/api/admin/*` endpoints and displays an inline **Enter Admin Key** unlock prompt on `401 Unauthorized` (sent via the `x-admin-key` header and stored only in `sessionStorage` for the current tab).

## Supported WhatsApp Commands

- `START` — 1-minute onboarding (business name, phone/address, logo photo, currency, optional footer)
- Natural text sale — e.g. *"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."*
- `TODAY` / `SUMMARY` — Today's receipt count, total, payment breakdown & top items
- `WEEK` / `MONTH` — Period summaries (`MONTH` unlocked on Pro)
- `FIND RCP-0001` — Re-sends any past receipt PNG
- `ADD STAFF 0803...` / `STAFF` / `REMOVE STAFF 0803...` — Shop assistants (Pro)
- `UPDATE LOGO` / `UPDATE NAME` / `UPDATE ADDRESS` / `UPDATE CURRENCY` / `UPDATE FOOTER` / `UPDATE COLOR`
- `PLAN` — Shows monthly usage, PAYG receipt credits, Mode B cap/credits, currency & watermark status
- `UPGRADE` — Generates Paystack checkout link for Pro Monthly (default `₦3,500/mo`)
- `BUY CREDITS` / `BUY STARTER` / `BUY GROWTH` / `BUY MODEB` — Purchase Pay-As-You-Go receipt or Mode B direct-send credits
- `INVOICE <sale>` — Create an **unpaid** invoice with bank details (`INV-####` numbering)
- `PAID <CODE> [Channel]` — Settle an invoice/receipt and re-send the PAID PNG + waybill
- `WAYBILL <CODE>` — Copy-paste dispatch-rider summary (customer, items, balance)
- `SET BANK <Bank> | <10-digit acct> | <Account Name>` — Save merchant bank details for invoices/reminders
- `UPDATE TEMPLATE <MODERN|BANNER|BOOKLET|THERMAL|FORM>` / `UPLOAD TEMPLATE` / `CLEAR TEMPLATE` — Switch layout or upload a letterhead/blank form; a recognized blank form auto-activates `FORM` (cashier-fill) mode
