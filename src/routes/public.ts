import { buildBillingCatalog } from '../billing/wallet.js';
import { hasLiveWhatsAppChannel, resolveWhatsAppChannel } from '../channels/whatsappChannels.js';
import { renderNotFoundHtml, renderVerificationHtml } from '../commerce/index.js';
import { config } from '../config.js';
import { getPricingConfig } from '../config/settings.js';
import { getDb, getDbMode } from '../db/index.js';
import {
  formatPaymentSuccessMessage,
  isPaystackConfigured,
  paystackChargeMatches,
  verifyPaystackTransaction,
} from '../services/billing.js';
import { getReceiptPngOrRegenerate } from '../services/botEngine.js';
import { sendWhatsAppText } from '../services/whatsapp.js';
import { createAsyncRouter } from '../utils/asyncRouter.js';
import { formatMoney } from '../utils/currency.js';

export const publicRouter = createAsyncRouter();

function escapeHtml(input: string): string {
  return input
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

publicRouter.get('/health', async (_req, res) => {
  const db = await getDb();
  const [waLive, channels] = await Promise.all([
    hasLiveWhatsAppChannel(db),
    db.listWhatsAppChannels(),
  ]);
  // Operational status only — platform revenue/customer stats live behind /api/admin.
  res.json({
    ok: true,
    platform: config.platformName,
    dbMode: getDbMode(),
    whatsappMode: waLive ? 'live' : 'simulator',
    activeWhatsAppChannels: channels.filter((c) => c.isActive).length,
    billingMode: isPaystackConfigured() ? 'paystack-live' : 'sandbox',
    aiParserEnabled: Boolean(config.openai.apiKey),
    simulatorEnabled: config.simulatorEnabled,
    defaultCurrency: `${config.defaultCurrencyCode} (${config.defaultCurrencySymbol})`,
  });
});

publicRouter.get('/api/receipts/:id/image.png', async (req, res) => {
  const db = await getDb();
  const hydrated = await getReceiptPngOrRegenerate(db, req.params.id);
  if (!hydrated) {
    res.status(404).send('Receipt not found');
    return;
  }
  res.setHeader('Content-Type', 'image/png');
  // The same URL is overwritten when an invoice is later marked PAID, so always
  // revalidate (ETag/304 still saves bytes when unchanged).
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${hydrated.receipt.receiptNumber}.png"`
  );
  res.send(hydrated.buffer);
});

// Legacy code-based verification route. Receipt codes are only unique per
// business (every merchant can have RCP-0001); kept alive for already-printed
// QR codes. New QR codes/links use the unique /verify/:token route below.
publicRouter.get('/v/:receiptCode', async (req, res) => {
  const db = await getDb();
  const code = req.params.receiptCode.trim();
  const found = await db.findReceiptByCode(code);
  if (!found) {
    res.status(404).type('html').send(renderNotFoundHtml(code));
    return;
  }
  res.type('html').send(renderVerificationHtml(found.receipt, found.business));
});

// Canonical, globally-unique verification route backed by a random token.
publicRouter.get('/verify/:token', async (req, res) => {
  const db = await getDb();
  const token = req.params.token.trim();
  const found = await db.getReceiptByVerifyToken(token);
  if (!found) {
    res.status(404).type('html').send(renderNotFoundHtml());
    return;
  }
  // Single maintained renderer: correct PAID/PART_PAID/UNPAID status, balances,
  // masked customer name, and bank details — no duplicated/stale HTML.
  res.type('html').send(renderVerificationHtml(found.receipt, found.business));
});

publicRouter.get('/checkout/:reference', async (req, res) => {
  const db = await getDb();
  const payment = await db.getPaymentByReference(req.params.reference);
  if (!payment) {
    res.status(404).send('Checkout session not found.');
    return;
  }
  const [business, pricing] = await Promise.all([
    db.getBusinessById(payment.businessId),
    getPricingConfig(db),
  ]);
  const item = buildBillingCatalog(pricing)[payment.purchaseType];
  const priceStr = formatMoney(payment.amountNgn, '₦', 'NGN');
  const isPro = payment.purchaseType === 'pro_subscription';

  const features: string[] = isPro
    ? [
        'Unlimited watermark-free Mode A PNG receipts',
        `${pricing.proModeBMonthlyCap} Mode B direct-to-customer sends per month`,
        'Add staff WhatsApp numbers',
        'Weekly & monthly sales summaries',
      ]
    : [
        payment.credits > 0 ? `${payment.credits} watermark-free receipt credits (never expire)` : '',
        payment.modeBCredits > 0 ? `${payment.modeBCredits} Mode B direct-to-customer sends` : '',
        'No monthly commitment — top up anytime',
      ].filter(Boolean);

  const pendingActions =
    payment.provider === 'sandbox'
      ? `<form method="POST" action="/checkout/${escapeHtml(payment.reference)}/complete">
             <button type="submit">Simulate Instant Paystack Payment (${escapeHtml(priceStr)})</button>
           </form>`
      : `<a class="btn primary" href="${escapeHtml(payment.checkoutUrl)}" rel="noopener">Pay securely on Paystack (${escapeHtml(priceStr)})</a>
         <form method="POST" action="/checkout/${escapeHtml(payment.reference)}/complete" style="margin-top:10px">
           <button type="submit" style="background:#0f766e">I have completed payment — verify</button>
         </form>`;

  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Checkout ${escapeHtml(payment.reference)} — ${escapeHtml(config.platformName)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0f172a; color: #f8fafc; min-height: 100vh; display: grid; place-items: center; padding: 24px; }
    .card { width: 100%; max-width: 440px; background: #ffffff; color: #0f172a; border-radius: 20px; padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.35); }
    .tag { display: inline-block; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; padding: 4px 10px; border-radius: 999px; background: #e6f7f5; color: #0f766e; margin-bottom: 12px; }
    h1 { margin: 0 0 6px; font-size: 20px; }
    p { margin: 0 0 18px; color: #475569; font-size: 14px; line-height: 1.5; }
    .price { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; margin-bottom: 18px; display: flex; justify-content: space-between; align-items: baseline; }
    .price .amt { font-size: 28px; font-weight: 800; color: #0f766e; }
    ul { padding-left: 18px; margin: 0 0 22px; color: #334155; font-size: 14px; line-height: 1.8; }
    button { width: 100%; border: 0; border-radius: 12px; padding: 14px; font-size: 15px; font-weight: 700; background: #0f766e; color: #fff; cursor: pointer; }
    button:hover { background: #0d625c; }
    .btn { display: inline-flex; width: 100%; justify-content: center; align-items: center; padding: 14px; border-radius: 12px; text-decoration: none; font-weight: 700; font-size: 15px; border: 1px solid #cbd5e1; color: #0f172a; background: #fff; }
    .btn.primary { background: #0f766e; color: #fff; border-color: transparent; }
    .done { background: #ecfdf5; border: 1px solid #a7f3d0; color: #065f46; padding: 16px; border-radius: 12px; font-size: 14px; line-height: 1.5; }
    .back { display: inline-block; margin-top: 14px; color: #0f766e; font-size: 13px; font-weight: 600; text-decoration: none; }
    .ref { margin-top: 12px; font-size: 11px; color: #94a3b8; text-align: center; }
  </style>
</head>
<body>
  <div class="card">
    <div class="tag">${payment.provider === 'sandbox' ? 'Sandbox Checkout' : 'Paystack Billing'}</div>
    <h1>${escapeHtml(item.label)}</h1>
    <p>For <strong>${escapeHtml(business?.name || 'Business')}</strong> (${escapeHtml(business?.ownerPhone || '')})</p>
    <div class="price"><span>${isPro ? 'Monthly Total' : 'One-Time Pack'}</span><span class="amt">${escapeHtml(priceStr)}</span></div>
    <ul>${features.map((f) => `<li>${escapeHtml(f)}</li>`).join('')}</ul>
    ${
      payment.status === 'success'
        ? `<div class="done"><strong>✅ Payment confirmed!</strong><br/>${
            isPro
              ? 'Your account is now on <strong>PRO</strong>.'
              : `Added <strong>${payment.credits} receipt</strong> &amp; <strong>${payment.modeBCredits} Mode B</strong> credits to your wallet.`
          } Go back to WhatsApp to continue.</div>
           <a class="back" href="/">← Return to WhatsApp Simulator</a>`
        : pendingActions
    }
    <div class="ref">Ref: ${escapeHtml(payment.reference)}</div>
  </div>
</body>
</html>`);
});

publicRouter.post('/checkout/:reference/complete', async (req, res) => {
  const db = await getDb();
  const reference = req.params.reference;
  const payment = await db.getPaymentByReference(reference);
  if (!payment) {
    res.status(404).send('Payment not found');
    return;
  }

  // Sandbox payments are auto-fulfilled for local/testing. Real Paystack orders
  // must be verified server-to-server (the signed Paystack webhook is the other
  // fulfillment path) — a browser form POST alone can never grant value.
  if (payment.provider === 'paystack') {
    const verification = await verifyPaystackTransaction(reference);
    if (!paystackChargeMatches(payment, verification)) {
      res.status(402).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Payment not verified</title>
<style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
.card{background:#fff;border-radius:16px;padding:32px;max-width:420px;text-align:center}
a{display:inline-block;margin-top:16px;color:#0f766e;font-weight:700}</style></head>
<body><div class="card"><h1>Payment not verified</h1>
<p>We could not confirm this Paystack payment yet. If you were charged, confirmation arrives automatically via webhook — please wait a moment and refresh, or contact support with reference <strong>${escapeHtml(reference)}</strong>.</p>
<a href="/checkout/${encodeURIComponent(reference)}">← Back to checkout</a></div></body></html>`);
      return;
    }
  }

  const result = await db.markPaymentSuccess(reference);
  if (!result) {
    res.status(404).send('Payment not found');
    return;
  }

  if (result.applied) {
    const channelCreds = await resolveWhatsAppChannel(db);
    const msg = formatPaymentSuccessMessage(result.payment, result.business);
    await db.logChatMessage({
      businessId: result.business.id,
      senderPhone: result.business.ownerPhone,
      direction: 'out',
      messageType: 'text',
      body: msg,
      mediaUrl: null,
      receiptNumber: null,
    });
    await sendWhatsAppText(result.business.ownerPhone, msg, channelCreds);
  }

  res.redirect(`/checkout/${encodeURIComponent(reference)}`);
});
