import { config } from '../config.js';
import type { Business, Receipt } from '../types.js';
import { formatMoney } from '../utils/currency.js';

function escapeHtml(input: string): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Returns the canonical public base URL (`APP_BASE_URL` or `PUBLIC_BASE_URL`) without trailing slash.
 */
export function getAppBaseUrl(): string {
  return (config.publicBaseUrl || 'http://localhost:3000').replace(/\/+$/, '');
}

/**
 * Builds the legacy public verification URL (`${APP_BASE_URL}/v/${receiptCode}`).
 * Receipt codes are only unique per business (every merchant can have RCP-0001),
 * so this route is kept for already-printed QR codes but is NOT used for new
 * QR codes or links — use {@link getPublicVerifyTokenUrl} instead.
 */
export function getPublicVerifyUrl(receiptCode: string): string {
  return `${getAppBaseUrl()}/v/${encodeURIComponent(receiptCode)}`;
}

/**
 * Builds the canonical, globally-unique verification URL
 * (`${APP_BASE_URL}/verify/${verifyToken}`) backed by a 12-byte random token.
 */
export function getPublicVerifyTokenUrl(verifyToken: string): string {
  return `${getAppBaseUrl()}/verify/${encodeURIComponent(verifyToken)}`;
}

/**
 * Masks a customer name for public verification pages to protect privacy while
 * preserving recognizability (e.g., `"Ada Obi"` -> `"Ada O***"`, `"Tunde"` -> `"T***"`).
 */
export function maskCustomerName(name: string): string {
  const cleaned = (name || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return 'Customer';
  if (/^walk-?in(?:\s+customer)?$/i.test(cleaned)) return 'Walk-in Customer';

  const parts = cleaned.split(' ');
  if (parts.length === 1) {
    return `${parts[0].charAt(0)}***`;
  }
  const first = parts[0];
  const last = parts[parts.length - 1];
  return `${first} ${last.charAt(0)}***`;
}

/**
 * Formats an ISO timestamp in Africa/Lagos timezone for verification pages.
 */
export function formatLagosTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Africa/Lagos',
  });
}

/**
 * Renders the mobile-first HTML "Receipt Not Found" page for invalid verification codes.
 */
export function renderNotFoundHtml(code?: string): string {
  const label = code ? `Code <code>${escapeHtml(code)}</code>` : 'This verification link';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Receipt Not Found — ${escapeHtml(config.platformName)}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #eef2f6; color: #0f172a; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { background: #fff; border: 1px solid #dce3ec; border-radius: 20px; padding: 32px 24px; max-width: 400px; width: 100%; text-align: center; box-shadow: 0 12px 30px rgba(15, 23, 42, 0.06); }
    .icon { width: 48px; height: 48px; margin: 0 auto 14px; border-radius: 999px; background: #fef2f2; color: #dc2626; display: grid; place-items: center; font-size: 22px; font-weight: 800; }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { color: #64748b; margin: 0; font-size: 14px; line-height: 1.5; }
    code { background: #f1f5f9; padding: 2px 6px; border-radius: 6px; color: #0f172a; font-size: 13px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">!</div>
    <h1>Receipt Not Found</h1>
    <p>${label} could not be matched to any authentic receipt on ${escapeHtml(config.platformName)}.</p>
  </div>
</body>
</html>`;
}

/**
 * Renders the mobile-first public QR verification HTML page for `GET /v/:receiptCode`.
 */
export function renderVerificationHtml(receipt: Receipt, business: Business): string {
  const money = (n: number) => formatMoney(n, receipt.currencySymbol, receipt.currencyCode);
  const status = receipt.paymentStatus || 'PAID';
  const isPartPaid = status === 'PART_PAID';
  const isUnpaid = status === 'UNPAID';

  const statusColor = isPartPaid ? '#b45309' : isUnpaid ? '#b91c1c' : '#047857';
  const statusBorder = isPartPaid ? '#d97706' : isUnpaid ? '#dc2626' : '#059669';
  const statusBg = isPartPaid ? '#fffbeb' : isUnpaid ? '#fef2f2' : '#ecfdf5';
  const statusText = isPartPaid ? 'PART_PAID' : isUnpaid ? 'UNPAID' : 'PAID';
  const badgeText = isUnpaid ? '✓ Verified Unpaid Invoice' : '✓ Verified Authentic Receipt';
  const maskedCustomer = maskCustomerName(receipt.customerName);
  const timestamp = formatLagosTimestamp(receipt.createdAt);

  const rowsHtml = receipt.items
    .map(
      (i) => `<tr>
        <td>
          <div class="item-name">${escapeHtml(i.name)}</div>
          <div class="item-meta">${i.quantity} × ${escapeHtml(money(i.unitPrice))}</div>
        </td>
        <td class="amt">${escapeHtml(money(i.lineTotal))}</td>
      </tr>`
    )
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Verify ${escapeHtml(receipt.receiptNumber)} — ${escapeHtml(business.name || config.platformName)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #eef2f6; color: #0f172a; padding: 20px 14px 36px; }
    .wrap { max-width: 480px; margin: 0 auto; }
    .verified-badge { display: inline-flex; align-items: center; gap: 6px; background: #ecfdf5; color: #047857; border: 1px solid #a7f3d0; padding: 7px 14px; border-radius: 999px; font-weight: 700; font-size: 13px; margin-bottom: 14px; }
    .card { background: #fff; border-radius: 20px; border: 1px solid #dce3ec; overflow: hidden; box-shadow: 0 10px 30px rgba(15, 23, 42, 0.06); }
    .accent { height: 6px; background: ${escapeHtml(business.accentColor || '#0F766E')}; }
    .body { padding: 22px; }
    .head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
    .sub { color: #64748b; font-size: 12.5px; margin-top: 4px; line-height: 1.4; }
    .status-pill { border: 2px solid ${statusBorder}; color: ${statusColor}; background: ${statusBg}; font-weight: 800; font-size: 11px; letter-spacing: 0.08em; padding: 5px 10px; border-radius: 8px; white-space: nowrap; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px; font-size: 13px; margin-bottom: 18px; }
    .meta .lbl { font-size: 10.5px; color: #64748b; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; }
    .meta .val { font-weight: 600; margin-top: 3px; word-break: break-word; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 14px; }
    td { padding: 10px 0; border-bottom: 1px dashed #e2e8f0; vertical-align: top; }
    tr:last-child td { border-bottom: none; }
    .item-name { font-weight: 600; font-size: 14px; }
    .item-meta { color: #64748b; font-size: 12px; margin-top: 2px; }
    .amt { text-align: right; font-weight: 700; font-size: 14px; white-space: nowrap; }
    .line { display: flex; justify-content: space-between; font-size: 13px; color: #475569; margin: 6px 0; }
    .total { margin-top: 12px; padding: 14px 16px; border-radius: 12px; background: ${statusBg}; border: 1px solid ${statusBorder}33; }
    .total-row { display: flex; justify-content: space-between; align-items: center; }
    .total .lbl { font-size: 11.5px; font-weight: 700; color: ${statusColor}; text-transform: uppercase; letter-spacing: 0.06em; }
    .total .val { font-size: 22px; font-weight: 800; color: #0f172a; }
    .balance-line { display: flex; justify-content: space-between; font-size: 13px; margin-top: 8px; padding-top: 8px; border-top: 1px solid ${statusBorder}29; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    .btn { flex: 1; display: inline-flex; justify-content: center; align-items: center; padding: 11px 14px; border-radius: 10px; text-decoration: none; font-weight: 600; font-size: 13px; border: 1px solid #cbd5e1; color: #0f172a; background: #fff; }
    .btn.primary { background: ${escapeHtml(business.accentColor || '#0F766E')}; color: #fff; border-color: transparent; }
    .foot { margin-top: 16px; text-align: center; font-size: 12px; color: #64748b; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="verified-badge">${badgeText}</div>
    <div class="card">
      <div class="accent"></div>
      <div class="body">
        <div class="head">
          <div>
            <h1>${escapeHtml(business.name || config.platformName)}</h1>
            <div class="sub">${escapeHtml([business.displayPhone, business.address].filter(Boolean).join(' • '))}</div>
          </div>
          <div class="status-pill">${escapeHtml(statusText)}</div>
        </div>
        <div class="meta">
          <div><div class="lbl">Receipt Code</div><div class="val">${escapeHtml(receipt.receiptNumber)}</div></div>
          <div><div class="lbl">Customer</div><div class="val">${escapeHtml(maskedCustomer)}</div></div>
          <div><div class="lbl">Payment Method</div><div class="val">${escapeHtml(receipt.paymentMethod)}</div></div>
          <div><div class="lbl">Issued (WAT)</div><div class="val">${escapeHtml(timestamp)}</div></div>
        </div>
        <table>${rowsHtml}</table>
        <div class="line"><span>Subtotal</span><span>${escapeHtml(money(receipt.subtotal))}</span></div>
        ${receipt.deliveryFee > 0 ? `<div class="line"><span>Delivery / Shipping</span><span>${escapeHtml(money(receipt.deliveryFee))}</span></div>` : ''}
        ${receipt.discount > 0 ? `<div class="line" style="color:#059669"><span>Discount</span><span>-${escapeHtml(money(receipt.discount))}</span></div>` : ''}
        <div class="total">
          <div class="total-row">
            <div class="lbl">${isUnpaid ? 'Amount Due' : isPartPaid ? 'Order Total' : 'Total Paid'}</div>
            <div class="val">${escapeHtml(money(receipt.total))}</div>
          </div>
          ${
            isPartPaid || isUnpaid
              ? `<div class="balance-line"><span>Amount Paid</span><strong style="color:#047857">${escapeHtml(money(receipt.amountPaid))}</strong></div>
                 <div class="balance-line"><span>Balance Due</span><strong style="color:${statusColor}">${escapeHtml(money(receipt.balanceDue))}</strong></div>`
              : ''
          }
        </div>
        <div class="actions">
          <a class="btn primary" href="/api/receipts/${escapeHtml(receipt.id)}/image.png" download="${escapeHtml(receipt.receiptNumber)}.png">Download PNG</a>
          <a class="btn" href="/api/receipts/${escapeHtml(receipt.id)}/image.png" target="_blank" rel="noopener">Open Image</a>
        </div>
      </div>
    </div>
    ${receipt.showWatermark ? `<div class="foot">Powered by ${escapeHtml(config.platformName)} • ${escapeHtml(config.platformTagline)}</div>` : ''}
  </div>
</body>
</html>`;
}
