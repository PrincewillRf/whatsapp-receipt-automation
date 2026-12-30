import crypto from 'node:crypto';
import { config } from '../config.js';
import type { DatabaseRepository } from '../db/repository.js';
import type { Business, PaymentRecord, PlanTier } from '../types.js';

export function isPaystackConfigured(): boolean {
  return Boolean(config.paystack.secretKey && config.paystack.secretKey.startsWith('sk_'));
}

export async function createUpgradeCheckout(
  db: DatabaseRepository,
  business: Business,
  planTarget: PlanTier = 'pro'
): Promise<PaymentRecord> {
  const reference = `SLIP-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
  const amountNgn = config.proMonthlyPriceNgn;

  if (isPaystackConfigured()) {
    try {
      const resp = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.paystack.secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          email: `${business.ownerPhone}@${config.platformName.toLowerCase().replace(/\s+/g, '')}.app`,
          amount: Math.round(amountNgn * 100), // Paystack expects kobo
          reference,
          currency: 'NGN',
          callback_url: `${config.publicBaseUrl}/checkout/${reference}?callback=1`,
          metadata: {
            businessId: business.id,
            ownerPhone: business.ownerPhone,
            planTarget,
          },
        }),
      });

      const payload = (await resp.json()) as {
        status?: boolean;
        data?: { authorization_url?: string };
      };

      if (resp.ok && payload.status && payload.data?.authorization_url) {
        return db.createPayment({
          businessId: business.id,
          reference,
          provider: 'paystack',
          amountNgn,
          status: 'pending',
          checkoutUrl: payload.data.authorization_url,
          planTarget,
        });
      }
    } catch (err) {
      console.error('Paystack initialize failed, falling back to local sandbox:', err);
    }
  }

  // Zero-config local sandbox checkout (works immediately with no API keys!)
  const checkoutUrl = `${config.publicBaseUrl}/checkout/${reference}`;
  return db.createPayment({
    businessId: business.id,
    reference,
    provider: 'sandbox',
    amountNgn,
    status: 'pending',
    checkoutUrl,
    planTarget,
  });
}

export function verifyPaystackSignature(rawBody: Buffer, signatureHeader: string | undefined): boolean {
  if (!isPaystackConfigured() || !signatureHeader) return false;
  const computed = crypto
    .createHmac('sha512', config.paystack.secretKey)
    .update(rawBody)
    .digest('hex');
  try {
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(signatureHeader));
  } catch {
    return false;
  }
}
