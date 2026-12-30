# SlipBot — Multi-Tenant WhatsApp PNG Receipt Bot

A single centralized backend that lets **WhatsApp-first businesses** generate crisp, branded **PNG receipts** simply by texting a sale — zero websites, zero apps, zero dashboards for your customers.

## Why This Stack? (Free Tier → Easy Scale)

| Layer | Choice | Why |
| --- | --- | --- |
| **Runtime & API** | **Node.js 22 + TypeScript + Express** | Huge ecosystem for WhatsApp/Paystack webhooks, fast startup, tiny memory footprint |
| **PNG Rendering** | **Satori + `@resvg/resvg-js` + `qrcode`** | **Zero browser / Chromium!** Renders 1080px PNG receipts (~105 KB) in ~50ms on **512MB free tiers** (Render / Railway / Fly.io) instead of crashing Puppeteer |
| **Fonts** | **Inter + bundled Liberation Sans / DejaVu Sans** | Native crisp rendering for **`₦` (Naira)**, **`GH₵`**, **`£`**, **`$`**, **`€`** everywhere |
| **Database** | **SQLite (`node:sqlite`) locally → PostgreSQL (`pg`) via `DATABASE_URL`** | Runs instantly with zero setup; switch to **Supabase / Neon free-tier Postgres** by setting 1 env var |
| **Parser** | **Deterministic NL Parser + optional OpenAI fallback** | Parses *"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."* at **\$0 cost**; optional `OPENAI_API_KEY` handles ultra-messy messages |
| **Delivery** | **Mode A default (Mode B ready)** | Replies inside Meta's free 24-hr reply window; Mode B direct-to-customer Utility template toggleable per Pro business |
| **Monetization** | **Free (15/mo + watermark) → Pro (unlimited, clean, staff, Paystack)** | Includes `"Powered by SlipBot"` footer on Free receipts and auto-upgrades via Paystack webhook |

## Quick Start (Zero API Keys Needed)

```bash
npm install
npm run build
node dist/scripts/seed.js   # seeds 3 sample businesses (Free ₦, Pro ₦, Custom £)
npm start
```

Open `http://localhost:3000`:
- **WhatsApp Simulator tab:** Test onboarding (`START`), logo upload, natural-language receipts, `TODAY`, `WEEK`, `FIND AKL-0001`, `ADD STAFF`, `UPDATE CURRENCY`, and `UPGRADE` (via sandbox Paystack checkout!).
- **Owner Admin tab:** View revenue/usage stats and customize **any customer's currency** (`₦ NGN` default, or `$ USD`, `£ GBP`, `€ EUR`, `GH₵ GHS`, `KSh KES`, or any custom ISO/symbol), **plan tier**, **monthly limit**, **watermark override**, **receipt prefix**, **brand color**, and **Mode B direct sending**.

## Run Automated Verification Suite

```bash
npm test
```

## Scaling to Live Production (Free Tier)

1. **Database:** Create a free project on **Supabase** or **Neon**, set `DATABASE_URL=postgresql://...` (schema in `db/schema.postgres.sql` auto-applies on startup).
2. **Hosting:** Deploy this repo to **Render** (`render.yaml` included), **Railway**, or **Fly.io** (uses `Dockerfile`, runs comfortably on 512MB RAM).
3. **WhatsApp Cloud API:** Point Meta webhook to `https://your-domain/webhooks/whatsapp`, set `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, and `WHATSAPP_APP_SECRET`.
4. **Paystack Billing:** Set `PAYSTACK_SECRET_KEY` and point Paystack webhook to `https://your-domain/webhooks/paystack`.
5. **Protect Admin API:** Set `ADMIN_API_KEY` in production.

## Supported WhatsApp Commands

- `START` — 1-minute onboarding (business name, phone/address, logo photo, currency, optional footer)
- Natural text sale — e.g. *"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."*
- `TODAY` / `SUMMARY` — Today's receipt count, total, payment breakdown & top items
- `WEEK` / `MONTH` — Period summaries (`MONTH` unlocked on Pro)
- `FIND RCP-0001` — Re-sends any past receipt PNG
- `ADD STAFF 0803...` / `STAFF` / `REMOVE STAFF 0803...` — Shop assistants (Pro)
- `UPDATE LOGO` / `UPDATE NAME` / `UPDATE ADDRESS` / `UPDATE CURRENCY` / `UPDATE FOOTER` / `UPDATE COLOR`
- `PLAN` — Shows monthly usage, currency, watermark & Mode B status
- `UPGRADE` — Generates Paystack checkout link (or local sandbox link)
