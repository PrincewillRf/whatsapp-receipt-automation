# SlipBot Production Deployment + WhatsApp Setup

This is the fastest safe route from the current code to a public test link that friends can use on WhatsApp.

**Current verified state (2027-01-01):**

- Neon PostgreSQL is reachable and has been migrated additively to the current schema (including `template_field_map`, invoice numbering, `logo_data`, `pro_expires_at`, and `mode_b_period`). No tables were dropped.
- No WhatsApp channel/token was found in Neon or in the local `.env` at the time of checking.
- The local Gemini key works with `gemini-3.5-flash-lite`; the same key must also be added to the production host.
- The app refuses to boot in production if `DATABASE_URL`, `ADMIN_API_KEY`, `WHATSAPP_APP_SECRET`, a strong `WHATSAPP_VERIFY_TOKEN`, or a public base URL is missing. This is intentional: it prevents accidental data loss, forged webhooks, and receipt QR links pointing to `localhost`.

> **Security rule:** Never paste API keys, tokens, app secrets, database URLs, or admin keys into chat, GitHub, screenshots, or commits. Enter them only in the host's Environment Variables screen and, for local development, the git-ignored `.env` file.

---

## 1. Hosting decision: use Render Free for the stable feedback link

You may already have a Back4App account/app, but for this SlipBot test there is an important difference:

| Host | Public URL behaviour | Recommendation |
| --- | --- | --- |
| **Render Free + Neon** | Permanent `*.onrender.com` URL. Service sleeps after about 15 idle minutes and wakes on the next request (roughly one minute). | **Best free option for sending to friends and collecting feedback over days.** Use Neon for data; do not use Render Postgres. |
| **Back4App Containers Free** | Temporary URL/container lives for about **60 minutes from deploy start**, then expires unless upgraded. | Useful only for an immediate supervised demo. Not suitable for “send it now, reply tomorrow.” |
| **Back4App Containers Shared ($5/mo)** | Permanent URL. | Fine if you already use/pay for Back4App. |

If an existing Back4App **Containers** app is already paid, deploy there using the Back4App steps in §4. If not, use Render Free now; you can move later because all durable data is in Neon.

---

## 2. Create the Meta WhatsApp credentials first

You do **not** need the server URL yet for this part. Collect the values, then deploy the server, then return to Meta to subscribe the webhook.

### 2.1 Create/open the Meta app

1. Go to <https://developers.facebook.com/apps/create/> and log in with Facebook/Meta.
2. Click **Create app**.
3. Name it `SlipBot` and enter your email.
4. Choose the use case **Connect with customers through WhatsApp** (wording may be “Messaging/WhatsApp”).
5. Select your existing business portfolio, or create a new one named e.g. `SlipBot`.
6. Complete the publishing-requirements prompts that appear and click **Create app**.

### 2.2 Connect a WhatsApp Business account and phone number

1. In the app, open **WhatsApp → API Setup** (or **Use cases → Customize → Connect on WhatsApp → Quickstart → Start using the API**).
2. Connect an existing **WhatsApp Business account / Messaging account**, or click **Create a WhatsApp Business account** and follow the prompts.
3. In the **From** phone-number dropdown, either:
   - use the provided **test number** for the first feedback round (fastest), or
   - add/verify your real business number.
4. Record these three different values — do not mix them up:
   - **Phone number ID** → server env `WHATSAPP_PHONE_NUMBER_ID`
   - **Displayed From number** (e.g. `+1 555…` test number or your business number) → this is the number friends will message.
   - **WhatsApp Business account ID / Messaging account ID** → not used directly by SlipBot env, but keep it in your notes.
5. If using a test number, add each tester/friend as an allowed recipient in the API Setup panel (“Add phone numbers” / recipients area) and complete any code sent to that WhatsApp number. Friends who are not added may not be able to message the test number successfully.

### 2.3 Generate a durable access token (recommended)

The quickstart **temporary** token expires quickly. For feedback over more than a day, create a system-user token:

1. Open **Business Settings → System users** for the same business portfolio.
2. Click **Add**, name it e.g. `SlipBot Server`, and create it.
3. Select the new system user → **Assign assets**.
4. Assign:
   - your **SlipBot app** — **Manage app / Full control**;
   - your **WhatsApp Business account** — **Manage WhatsApp Business accounts / Full control**;
   - if Meta asks for the Messaging account asset too, assign it as well.
5. Click **Generate token**.
6. Choose the longest expiry offered in the current UI (Meta's current guide uses **60 days**).
7. Add permissions:
   - `business_management`
   - `whatsapp_business_messaging`
   - `whatsapp_business_management`
8. Generate and store the token securely → server env `WHATSAPP_ACCESS_TOKEN`.

Calendar a reminder before expiry. When it expires, generate a new system-user token and update only `WHATSAPP_ACCESS_TOKEN` on the host, then redeploy/restart.

### 2.4 Get the App Secret

1. In the Meta app, open **Settings → Basic**.
2. Click **Show** beside **App Secret** and copy it → server env `WHATSAPP_APP_SECRET`.

> The App Secret is used by SlipBot to verify that webhook POSTs really came from Meta (`X-Hub-Signature-256`). If it is wrong, Meta verification can succeed but incoming messages will be rejected.

### 2.5 Prepare the two random secrets you invent

Create and save these yourself (password manager or a private local note — not chat/GitHub):

- `WHATSAPP_VERIFY_TOKEN` — at least 16 random characters. You will enter the **exact same value** in both the host env and Meta's webhook dialog.
- `ADMIN_API_KEY` — at least 24, preferably 32+, random characters. Used only by you at `/admin-console`.

Render's blueprint can auto-generate both for a **new** service. On Back4App/manual Render, generate them in your password manager.

---

## 3. Deploy on Render Free (recommended stable link)

### 3.1 Create the service

1. Go to <https://dashboard.render.com>.
2. Click **New + → Blueprint** (or **New + → Web Service**) and connect:
   - Repository: `PrincewillRf/whatsapp-receipt-automation`
   - Branch: `main`
   - Runtime/environment: **Docker** (the repo includes `Dockerfile` and `render.yaml`)
   - Plan: **Free**
3. If a service with the same name already exists, open it and set the env vars manually instead of creating a duplicate.

### 3.2 Set environment variables

| Variable | Value |
| --- | --- |
| `DATABASE_URL` | Your Neon PostgreSQL connection string from the local secret note. |
| `ADMIN_API_KEY` | Your random admin secret (≥24 chars). Render blueprint may auto-generate it. |
| `WHATSAPP_VERIFY_TOKEN` | Your random verify token (≥16 chars). Save the exact value for Meta. |
| `WHATSAPP_APP_SECRET` | Meta App Secret from §2.4. |
| `WHATSAPP_ACCESS_TOKEN` | System-user token from §2.3. |
| `WHATSAPP_PHONE_NUMBER_ID` | Phone Number ID from §2.2 (not the display number). |
| `WHATSAPP_API_VERSION` | `v23.0` |
| `GEMINI_API_KEY` | Same Gemini key currently in your local `.env`. |
| `GEMINI_VISION_MODEL` | `gemini-3.5-flash-lite` |
| `SIMULATOR_ENABLED` | `false` (already in `render.yaml`). |
| `OPENAI_API_KEY` | Leave blank unless you also want the optional OpenAI parser/vision fallback. |
| `PAYSTACK_SECRET_KEY` | Leave blank for the first feedback round (billing stays in sandbox mode). |

Notes:

- Do **not** set `PUBLIC_BASE_URL` on Render unless you attach a custom domain. SlipBot automatically uses Render's `RENDER_EXTERNAL_URL` for QR/checkout links.
- If you later attach a custom domain, set `APP_BASE_URL=https://your-domain` (no trailing slash) and redeploy.
- Click **Deploy web service** / apply the blueprint. The first request after idle can take about a minute while the free service wakes.

### 3.3 Confirm it is live

Open:

```text
https://YOUR-SERVICE.onrender.com/health
```

Expected JSON includes:

```json
{
  "ok": true,
  "dbMode": "postgres",
  "whatsappMode": "live",
  "simulatorEnabled": false
}
```

If `whatsappMode` is `simulator`, the WhatsApp token/phone ID are missing or the stored channel is inactive. Fix the host env values and redeploy.

---

## 4. Deploy on Back4App Containers (only if this is your existing/paid app)

1. Log in to Back4App and open **Containers** (not the Parse Backend section).
2. Open your existing SlipBot container app, or create one:
   - **New App → Deploy from GitHub / Import GitHub Repo**;
   - select `PrincewillRf/whatsapp-receipt-automation`;
   - branch `main`, root directory repo root, build method **Dockerfile**.
3. In **Settings → Environment Variables**, add every variable from the table in §3.2.
4. Additionally set:
   - `APP_BASE_URL=https://YOUR-APP.b4a.run` (the exact public URL shown by Back4App; no trailing slash);
   - `NODE_ENV=production` if the dashboard offers it (the Docker image already sets it).
5. Set the health check path to `/health` if the UI exposes it. The app listens on the Dockerfile port `3000`; Back4App may auto-detect it.
6. Click **Deploy**.
7. Open `https://YOUR-APP.b4a.run/health` and confirm the same JSON as §3.3.

> **Free-plan warning:** on Back4App Free the URL above is temporary and expires about 60 minutes after deployment starts. Redeploying restarts the hour, but friends who reply later will find a dead link. Upgrade the container plan or use Render Free for the feedback round.

---

## 5. Subscribe the live Meta webhook

Only do this after `/health` is green.

1. In the Meta app, open **WhatsApp → Configuration**.  
   If your app was created with the use-case wizard, it may be under **Use cases → Customize → Configuration**.
2. In the webhook section, click **Edit/Manage** and enter:
   - **Callback URL:** `https://YOUR-DOMAIN/webhooks/whatsapp`
   - **Verify token:** the exact `WHATSAPP_VERIFY_TOKEN` value set on the host.
3. Click **Verify and save**. Meta sends a GET challenge; SlipBot answers only when the token matches exactly.
4. When the field list appears, **Subscribe** to **`messages`**.
5. Keep the app's WhatsApp webhook pointing only to this URL unless you intentionally run multiple servers.

Troubleshooting for this screen:

- **403 / verification failed:** callback URL path is wrong, `/webhooks/whatsapp` is not reachable, or the verify token differs by a space/character. The callback path must be exactly `/webhooks/whatsapp`.
- **Verified, but no replies:** check `/health` (`whatsappMode: live`), then host logs. Common causes are a wrong `WHATSAPP_APP_SECRET` (signature rejected), expired/under-permissioned access token, wrong `WHATSAPP_PHONE_NUMBER_ID`, or a tester who was not added as a test recipient.
- **First message works, later none:** the temporary Meta token may have expired. Generate a new system-user token (§2.3), update `WHATSAPP_ACCESS_TOKEN`, and redeploy.

---

## 6. Smoke-test as a friend would

Use **dummy sales only** — no real customer details or real payments during feedback.

1. From your own WhatsApp (added as a test recipient if you use a test number), message the SlipBot **From number** shown in Meta API Setup.
2. Send:

```text
START
```

Expect the onboarding questions. Complete business name/phone/address steps.

3. Send this proven sale message:

```text
Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed.
```

Expect a PNG receipt totalling **₦53,000**.

4. Scan the QR on the PNG. It should open your production `/verify/...` page (not `localhost`).
5. Send `HELP` to see the available commands, then try `TODAY` and `PLAN`.
6. Optional template test (owner number): follow the bot's `UPLOAD TEMPLATE` prompt and send a blank receipt-form image; the saved map should make later receipts fill that form.

If step 2 never replies, do not debug the parser first — check §5 and the host logs for signature/token/phone-ID errors.

---

## 7. Copy-paste message to send friends

Replace the bracketed parts.

```text
Hello! Please help me test SlipBot, my WhatsApp receipt bot for small businesses.

1. Message this WhatsApp number: +[SLIPBOT_NUMBER]
2. Send: START
3. Finish the short business setup.
4. Send this dummy sale:
Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed.

Please tell me:
- Did START reply?
- Did the receipt image arrive, and is the total ₦53,000?
- Does the QR code open a verification page?
- What was confusing or broken? Please send a screenshot if possible.

Please use dummy sales only — no real customer/payment details.
Thank you!
```

---

## 8. After the first feedback round

1. **Permanent/broader WhatsApp number:** move from the Meta test number to your verified business number/WhatsApp Business account when you are ready for unrestricted testers. Update only `WHATSAPP_PHONE_NUMBER_ID` and `WHATSAPP_ACCESS_TOKEN` (and the webhook subscription if the WABA/app changes), then redeploy.
2. **Mode B direct-to-customer receipts:** requires an approved Meta Utility template (`WHATSAPP_RECEIPT_TEMPLATE_NAME`) and a customer-service-window/compliant sending setup. Mode A replies inside the 24-hour window work without it.
3. **Real payments:** set `PAYSTACK_SECRET_KEY` on the host and point the Paystack webhook to `https://YOUR-DOMAIN/webhooks/paystack`. Until then checkout remains sandbox; friends should not try to pay real money.
4. **Token rotation:** rotate `ADMIN_API_KEY`, `WHATSAPP_VERIFY_TOKEN`, Meta tokens/secrets, Gemini, Paystack, or `DATABASE_URL` immediately if any value is pasted into chat, a screenshot, or a public repo. Update the host env and redeploy after rotation.
5. **Custom domain (optional):** attach it on the host, set `APP_BASE_URL=https://your-domain`, update Meta's callback URL to the new domain, and re-verify the webhook.

---

## 9. One-page env checklist

```text
NODE_ENV=production                  (Docker image sets this)
DATABASE_URL=postgresql://...        (Neon)
ADMIN_API_KEY=<32+ random chars>
WHATSAPP_VERIFY_TOKEN=<16+ random chars>
WHATSAPP_APP_SECRET=<Meta App Secret>
WHATSAPP_ACCESS_TOKEN=<Meta system-user token>
WHATSAPP_PHONE_NUMBER_ID=<Meta Phone Number ID>
WHATSAPP_API_VERSION=v23.0
GEMINI_API_KEY=<your existing Gemini key>
GEMINI_VISION_MODEL=gemini-3.5-flash-lite
SIMULATOR_ENABLED=false
APP_BASE_URL=https://...             (required on Back4App/custom domain; optional on Render)
PUBLIC_BASE_URL=                     (leave blank on Render unless overriding)
OPENAI_API_KEY=                      (optional, blank for now)
PAYSTACK_SECRET_KEY=                 (optional for feedback round, blank = sandbox billing)
```
