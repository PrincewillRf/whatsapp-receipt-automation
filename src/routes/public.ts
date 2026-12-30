import { Router } from 'express';
import { buildBillingCatalog } from '../billing/wallet.js';
import { hasLiveWhatsAppChannel, resolveWhatsAppChannel } from '../channels/whatsappChannels.js';
import { renderNotFoundHtml, renderVerificationHtml } from '../commerce/index.js';
import { config } from '../config.js';
import { getPricingConfig } from '../config/settings.js';
import { getDb, getDbMode } from '../db/index.js';
import { formatPaymentSuccessMessage, isPaystackConfigured } from '../services/billing.js';
import { getReceiptPngOrRegenerate } from '../services/botEngine.js';
import { sendWhatsAppText } from '../services/whatsapp.js';
import { formatMoney } from '../utils/currency.js';

export const publicRouter = Router();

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
  const [stats, waLive, channels] = await Promise.all([
    db.getPlatformStats(),
    hasLiveWhatsAppChannel(db),
    db.listWhatsAppChannels(),
  ]);
  res.json({
    ok: true,
    platform: config.platformName,
    dbMode: getDbMode(),
    whatsappMode: waLive ? 'live' : 'simulator',
    activeWhatsAppChannels: channels.filter((c) => c.isActive).length,
    billingMode: isPaystackConfigured() ? 'paystack-live' : 'sandbox',
    aiParserEnabled: Boolean(config.openai.apiKey),
    defaultCurrency: `${config.defaultCurrencyCode} (${config.defaultCurrencySymbol})`,
    stats,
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
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${hydrated.receipt.receiptNumber}.png"`
  );
  res.send(hydrated.buffer);
});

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

publicRouter.get('/verify/:token', async (req, res) => {
  const db = await getDb();
  const found = await db.getReceiptByVerifyToken(req.params.token);
  if (!found) {
    res.status(404).type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Receipt Not Found — ${escapeHtml(config.platformName)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f1f5f9;color:#0f172a;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;max-width:420px;text-align:center}
h1{font-size:20px;margin:0 0 8px}p{color:#64748b;margin:0;font-size:14px}</style></head>
<body><div class="card"><h1>Receipt Not Found</h1><p>This verification link is invalid or the receipt does not exist.</p></div></body></html>`);
    return;
  }

  const { receipt, business } = found;
  const money = (n: number) => formatMoney(n, receipt.currencySymbol, receipt.currencyCode);
  const dateStr = new Date(receipt.createdAt).toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Africa/Lagos',
  });

  const rowsHtml = receipt.items
    .map(
      (i) => `<tr>
        <td><div class="item-name">${escapeHtml(i.name)}</div><div class="item-meta">${i.quantity} × ${escapeHtml(money(i.unitPrice))}</div></td>
        <td class="amt">${escapeHtml(money(i.lineTotal))}</td>
      </tr>`
    )
    .join('');

  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Verified Receipt ${escapeHtml(receipt.receiptNumber)} — ${escapeHtml(business.name)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #eef2f6; color: #0f172a; padding: 24px 16px; }
    .wrap { max-width: 480px; margin: 0 auto; }
    .badge { display: inline-flex; align-items: center; gap: 8px; background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; padding: 8px 14px; border-radius: 999px; font-weight: 700; font-size: 13px; margin-bottom: 16px; }
    .card { background: #fff; border-radius: 20px; border: 1px solid #dce3ec; overflow: hidden; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06); }
    .accent { height: 6px; background: ${escapeHtml(business.accentColor)}; }
    .body { padding: 24px; }
    .head { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 21px; letter-spacing: -0.02em; }
    .sub { color: #64748b; font-size: 13px; margin-top: 4px; line-height: 1.4; }
    .paid { border: 2px solid #059669; color: #059669; font-weight: 800; font-size: 12px; letter-spacing: .1em; padding: 5px 10px; border-radius: 8px; background: #ecfdf5; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; font-size: 13px; margin-bottom: 18px; }
    .meta .lbl { font-size: 11px; color: #64748b; font-weight: 600; text-transform: uppercase; letter-spacing: .05em; }
    .meta .val { font-weight: 600; margin-top: 3px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    td { padding: 10px 0; border-bottom: 1px dashed #e2e8f0; vertical-align: top; }
    .item-name { font-weight: 600; font-size: 14px; }
    .item-meta { color: #64748b; font-size: 12px; margin-top: 2px; }
    .amt { text-align: right; font-weight: 700; font-size: 14px; white-space: nowrap; }
    .line { display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin: 6px 0; }
    .total { display: flex; justify-content: space-between; align-items: center; margin-top: 12px; padding: 14px 16px; border-radius: 12px; background: #f8fafc; border: 1px solid #e2e8f0; }
    .total .lbl { font-size: 12px; font-weight: 700; color: #334155; text-transform: uppercase; letter-spacing: .06em; }
    .total .val { font-size: 22px; font-weight: 800; color: #0f172a; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    .btn { flex: 1; display: inline-flex; justify-content: center; align-items: center; padding: 11px 14px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 13px; border: 1px solid #cbd5e1; color: #0f172a; background: #fff; }
    .btn.primary { background: ${escapeHtml(business.accentColor)}; color: #fff; border-color: transparent; }
    .foot { margin-top: 16px; text-align: center; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="badge">✓ Authentic Digital Receipt</div>
    <div class="card">
      <div class="accent"></div>
      <div class="body">
        <div class="head">
          <div>
            <h1>${escapeHtml(business.name)}</h1>
            <div class="sub">${escapeHtml([business.displayPhone, business.address].filter(Boolean).join(' • '))}</div>
          </div>
          <div class="paid">PAID</div>
        </div>
        <div class="meta">
          <div><div class="lbl">Receipt No.</div><div class="val">${escapeHtml(receipt.receiptNumber)}</div></div>
          <div><div class="lbl">Customer</div><div class="val">${escapeHtml(receipt.customerName)}</div></div>
          <div><div class="lbl">Payment Method</div><div class="val">${escapeHtml(receipt.paymentMethod)}</div></div>
          <div><div class="lbl">Date & Time</div><div class="val">${escapeHtml(dateStr)}</div></div>
        </div>
        <table>${rowsHtml}</table>
        <div class="line"><span>Subtotal</span><span>${escapeHtml(money(receipt.subtotal))}</span></div>
        ${receipt.deliveryFee > 0 ? `<div class="line"><span>Delivery / Shipping</span><span>${escapeHtml(money(receipt.deliveryFee))}</span></div>` : ''}
        ${receipt.discount > 0 ? `<div class="line" style="color:#059669"><span>Discount</span><span>-${escapeHtml(money(receipt.discount))}</span></div>` : ''}
        <div class="total">
          <div class="lbl">Total Paid</div>
          <div class="val">${escapeHtml(money(receipt.total))}</div>
        </div>
        <div class="actions">
          <a class="btn primary" href="/api/receipts/${escapeHtml(receipt.id)}/image.png" download="${escapeHtml(receipt.receiptNumber)}.png">Download PNG</a>
          <a class="btn" href="/api/receipts/${escapeHtml(receipt.id)}/image.png" target="_blank">Open Image</a>
        </div>
      </div>
    </div>
    ${receipt.showWatermark ? `<div class="foot">Powered by ${escapeHtml(config.platformName)} • ${escapeHtml(config.platformTagline)}</div>` : ''}
  </div>
</body>
</html>`);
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

  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Checkout ${escapeHtml(business?.name || '')} — ${escapeHtml(config.platformName)}</title>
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
        : `<form method="POST" action="/checkout/${escapeHtml(payment.reference)}/complete">
             <button type="submit">Simulate Instant Paystack Payment (${escapeHtml(priceStr)})</button>
           </form>
           <a class="back" href="/">← Cancel and return to simulator</a>`
    }
    <div class="ref">Ref: ${escapeHtml(payment.reference)}</div>
  </div>
</body>
</html>`);
});

publicRouter.post('/checkout/:reference/complete', async (req, res) => {
  const db = await getDb();
  const result = await db.markPaymentSuccess(req.params.reference);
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

  res.redirect(`/checkout/${encodeURIComponent(req.params.reference)}`);
});
