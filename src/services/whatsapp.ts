import crypto from 'node:crypto';
import { config } from '../config.js';
import type { Business, Receipt } from '../types.js';
import { formatMoney } from '../utils/currency.js';

export function isWhatsAppConfigured(): boolean {
  return Boolean(config.whatsapp.accessToken && config.whatsapp.phoneNumberId);
}

export function verifyWhatsAppSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!config.whatsapp.appSecret) return true; // skip only when app secret not configured
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return false;

  const expected = `sha256=${crypto
    .createHmac('sha256', config.whatsapp.appSecret)
    .update(rawBody)
    .digest('hex')}`;

  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}

function graphBaseUrl(): string {
  return `https://graph.facebook.com/${config.whatsapp.apiVersion}/${config.whatsapp.phoneNumberId}`;
}

export async function sendWhatsAppText(to: string, body: string): Promise<boolean> {
  if (!isWhatsAppConfigured()) {
    console.log(`[WhatsApp dry-run text -> ${to}] ${body.slice(0, 120)}...`);
    return false;
  }

  const resp = await fetch(`${graphBaseUrl()}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body },
    }),
  });

  if (!resp.ok) {
    console.error('WhatsApp sendText error:', resp.status, await resp.text());
    return false;
  }
  return true;
}

export async function uploadWhatsAppMedia(
  buffer: Buffer,
  mimeType = 'image/png',
  filename = 'receipt.png'
): Promise<string | null> {
  if (!isWhatsAppConfigured()) return null;

  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), filename);

  const resp = await fetch(`${graphBaseUrl()}/media`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
    },
    body: form,
  });

  if (!resp.ok) {
    console.error('WhatsApp uploadMedia error:', resp.status, await resp.text());
    return null;
  }

  const data = (await resp.json()) as { id?: string };
  return data.id ?? null;
}

export async function sendWhatsAppImage(
  to: string,
  buffer: Buffer,
  caption: string,
  filename = 'receipt.png'
): Promise<boolean> {
  if (!isWhatsAppConfigured()) {
    console.log(`[WhatsApp dry-run image -> ${to}] (${buffer.length} bytes) ${caption}`);
    return false;
  }

  const mediaId = await uploadWhatsAppMedia(buffer, 'image/png', filename);
  if (!mediaId) return false;

  const resp = await fetch(`${graphBaseUrl()}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to,
      type: 'image',
      image: {
        id: mediaId,
        caption,
      },
    }),
  });

  if (!resp.ok) {
    console.error('WhatsApp sendImage error:', resp.status, await resp.text());
    return false;
  }
  return true;
}

/**
 * Mode B (optional Pro add-on): Send receipt directly to the customer's WhatsApp
 * using an approved Meta Utility template so the platform complies with Meta's 24-hr rule.
 */
export async function sendModeBTemplateReceipt(
  toCustomerPhone: string,
  business: Business,
  receipt: Receipt,
  pngBuffer: Buffer
): Promise<{ status: 'sent' | 'queued_no_meta_creds' | 'skipped'; detail: string }> {
  if (!business.modeBEnabled) {
    return { status: 'skipped', detail: 'Mode B not enabled for this business.' };
  }
  if (!isWhatsAppConfigured() || !config.whatsapp.receiptTemplateName) {
    return {
      status: 'queued_no_meta_creds',
      detail: `Mode B ready: would send Utility template to +${toCustomerPhone} once WHATSAPP_RECEIPT_TEMPLATE_NAME is configured.`,
    };
  }

  const mediaId = await uploadWhatsAppMedia(
    pngBuffer,
    'image/png',
    `${receipt.receiptNumber}.png`
  );
  if (!mediaId) {
    return { status: 'skipped', detail: 'Failed to upload receipt image to Meta media API.' };
  }

  const totalFormatted = formatMoney(receipt.total, receipt.currencySymbol, receipt.currencyCode);
  const resp = await fetch(`${graphBaseUrl()}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.whatsapp.accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: toCustomerPhone,
      type: 'template',
      template: {
        name: config.whatsapp.receiptTemplateName,
        language: { code: 'en' },
        components: [
          {
            type: 'header',
            parameters: [{ type: 'image', image: { id: mediaId } }],
          },
          {
            type: 'body',
            parameters: [
              { type: 'text', text: receipt.customerName },
              { type: 'text', text: business.name },
              { type: 'text', text: receipt.receiptNumber },
              { type: 'text', text: totalFormatted },
            ],
          },
        ],
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    console.error('WhatsApp Mode B template error:', resp.status, errText);
    return { status: 'skipped', detail: `Meta template rejected: ${resp.status}` };
  }

  return { status: 'sent', detail: `Sent directly to customer +${toCustomerPhone} via Utility template.` };
}

export async function downloadWhatsAppMedia(mediaId: string): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!isWhatsAppConfigured()) return null;

  const metaResp = await fetch(
    `https://graph.facebook.com/${config.whatsapp.apiVersion}/${mediaId}`,
    {
      headers: { Authorization: `Bearer ${config.whatsapp.accessToken}` },
    }
  );
  if (!metaResp.ok) return null;
  const meta = (await metaResp.json()) as { url?: string; mime_type?: string };
  if (!meta.url) return null;

  const fileResp = await fetch(meta.url, {
    headers: { Authorization: `Bearer ${config.whatsapp.accessToken}` },
  });
  if (!fileResp.ok) return null;

  const arrayBuffer = await fileResp.arrayBuffer();
  return {
    buffer: Buffer.from(arrayBuffer),
    mimeType: meta.mime_type || 'image/png',
  };
}
