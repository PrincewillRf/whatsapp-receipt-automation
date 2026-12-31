import crypto from 'node:crypto';
import { buildBillingCatalog } from '../billing/wallet.js';
import { config } from '../config.js';
import { getPricingConfig } from '../config/settings.js';
import type { DatabaseRepository } from '../db/repository.js';
import type {
  Business,
  PaymentMetadata,
  PaymentRecord,
  PlanTier,
  PurchaseType,
} from '../types.js';

export function isPaystackConfigured(): boolean {
  return Boolean(config.paystack.secretKey && config.paystack.secretKey.startsWith('sk_'));
}

/**
 * Creates a Paystack (or local sandbox) checkout session for either a Pro
 * subscription or a PAYG credit pack using live pricing from `app_settings`.
 *
 * Metadata attached to Paystack and stored locally:
 * `{ businessId, purchaseType, credits, modeBCredits }`.
 */
export async function createBillingCheckout(
  db: DatabaseRepository,
  business: Business,
  purchaseType: PurchaseType = 'pro_subscription'
): Promise<PaymentRecord> {
  const pricing = await getPricingConfig(db);
  const catalog = buildBillingCatalog(pricing);
  const item = catalog[purchaseType];
  // 8 random bytes (16 hex chars) of entropy on top of the timestamp.
  const reference = `SLIP-${Date.now()}-${crypto.randomBytes(8).toString('hex').toUpperCase()}`;
  const planTarget: PlanTier = item.planTarget ?? business.plan;

  const metadata: PaymentMetadata = {
    businessId: business.id,
    ownerPhone: business.ownerPhone,
    purchaseType: item.purchaseType,
    credits: item.credits,
    modeBCredits: item.modeBCredits,
    planTarget,
  };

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
          amount: Math.round(item.amountNgn * 100), // Paystack expects kobo
          reference,
          currency: 'NGN',
          callback_url: `${config.publicBaseUrl}/checkout/${reference}?callback=1`,
          metadata: {
            businessId: metadata.businessId,
            purchaseType: metadata.purchaseType,
            credits: metadata.credits,
            modeBCredits: metadata.modeBCredits,
            ownerPhone: business.ownerPhone,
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
          amountNgn: item.amountNgn,
          status: 'pending',
          checkoutUrl: payload.data.authorization_url,
          planTarget,
          purchaseType: item.purchaseType,
          credits: item.credits,
          modeBCredits: item.modeBCredits,
          metadata,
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
    amountNgn: item.amountNgn,
    status: 'pending',
    checkoutUrl,
    planTarget,
    purchaseType: item.purchaseType,
    credits: item.credits,
    modeBCredits: item.modeBCredits,
    metadata,
  });
}

/** Backwards-compatible wrapper for creating a Pro monthly subscription checkout. */
export async function createUpgradeCheckout(
  db: DatabaseRepository,
  business: Business,
  _planTarget: PlanTier = 'pro'
): Promise<PaymentRecord> {
  return createBillingCheckout(db, business, 'pro_subscription');
}

export function formatPaymentSuccessMessage(payment: PaymentRecord, business: Business): string {
  if (payment.purchaseType === 'pro_subscription') {
    return [
      `🎉 Payment confirmed (${payment.reference})! *${business.name}* is now on *${config.proPlanLabel}*.`,
      ``,
      `• Unlimited watermark-free Mode A receipts`,
      `• Monthly Mode B direct sends included`,
      `• Staff accounts enabled (\`ADD STAFF 0803...\`)`,
    ].join('\n');
  }

  const parts: string[] = [];
  if (payment.credits > 0) parts.push(`+${payment.credits} receipt credit${payment.credits === 1 ? '' : 's'}`);
  if (payment.modeBCredits > 0) {
    parts.push(`+${payment.modeBCredits} Mode B credit${payment.modeBCredits === 1 ? '' : 's'}`);
  }
  const summary = parts.length > 0 ? parts.join(' & ') : 'credits added';

  return [
    `🎉 Payment confirmed (${payment.reference}) for *${business.name}*!`,
    `Top-up applied: *${summary}*`,
    `• Receipt Credits Balance: *${business.receiptCreditsBalance}*`,
    `• Mode B Credits Balance: *${business.modeBCreditsBalance}*`,
  ].join('\n');
}

export interface PaystackVerification {
  ok: boolean;
  status?: string;
  amountKobo?: number;
  reference?: string;
  metadata?: Record<string, unknown> | null;
  message?: string;
}

/**
 * Server-to-server transaction verification using the Paystack secret key.
 * The browser-facing `/checkout/:ref/complete` route MUST call this (or rely on
 * the signed webhook) before fulfilling an order — never trust the form post.
 */
export async function verifyPaystackTransaction(
  reference: string
): Promise<PaystackVerification> {
  if (!config.paystack.secretKey) {
    return { ok: false, message: 'Paystack secret key is not configured' };
  }
  try {
    const resp = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.paystack.secretKey}` },
      }
    );
    const payload = (await resp.json().catch(() => null)) as {
      status?: boolean;
      message?: string;
      data?: {
        status?: string;
        amount?: number;
        reference?: string;
        metadata?: Record<string, unknown> | null;
      };
    } | null;

    if (!resp.ok || !payload?.status || !payload.data) {
      return { ok: false, message: payload?.message || `Paystack verification failed (${resp.status})` };
    }
    const data = payload.data;
    return {
      ok: data.status === 'success',
      status: data.status,
      amountKobo: typeof data.amount === 'number' ? data.amount : undefined,
      reference: data.reference,
      metadata: data.metadata ?? null,
      message: payload.message,
    };
  } catch (err) {
    return { ok: false, message: (err as Error).message };
  }
}

/**
 * Ensures a verified Paystack charge matches the local payment record
 * (reference, expected kobo amount, and business metadata).
 */
export function paystackChargeMatches(
  payment: PaymentRecord,
  verification: PaystackVerification
): boolean {
  if (!verification.ok || verification.status !== 'success') return false;
  if (verification.reference && verification.reference !== payment.reference) return false;
  const expectedKobo = Math.round(payment.amountNgn * 100);
  if (
    typeof verification.amountKobo === 'number' &&
    verification.amountKobo !== expectedKobo
  ) {
    return false;
  }
  const metadataBusinessId = verification.metadata?.businessId;
  if (
    typeof metadataBusinessId === 'string' &&
    metadataBusinessId !== payment.businessId
  ) {
    return false;
  }
  return true;
}

export function verifyPaystackSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string = config.paystack.secretKey
): boolean {
  if (!secret) return true; // skip only when Paystack secret is not configured
  if (!signatureHeader) return false;
  const computed = crypto
    .createHmac('sha512', secret)
    .update(rawBody)
    .digest('hex');
  const expectedBuf = Buffer.from(computed, 'utf8');
  const actualBuf = Buffer.from(signatureHeader.trim().toLowerCase(), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

export type CheckoutCompletionResult =
  | { kind: 'not_found' }
  | { kind: 'verification_failed'; reason: string }
  | {
      kind: 'completed';
      result: { payment: PaymentRecord; business: Business; applied: boolean };
    };

/**
 * Single safe entry point for browser checkout completion.
 *
 * - `sandbox` payments (local/test only) fulfill immediately.
 * - `paystack` payments require a successful server-to-server verification
 *   whose amount/reference/business match the local order.
 *
 * The signed Paystack webhook remains the primary async fulfillment path; this
 * exists so the browser callback can confirm a just-completed payment without
 * trusting the form POST.
 */
export async function completeCheckoutPayment(
  db: DatabaseRepository,
  reference: string
): Promise<CheckoutCompletionResult> {
  const payment = await db.getPaymentByReference(reference);
  if (!payment) return { kind: 'not_found' };

  if (payment.provider === 'paystack') {
    const verification = await verifyPaystackTransaction(reference);
    if (!paystackChargeMatches(payment, verification)) {
      return {
        kind: 'verification_failed',
        reason: verification.message || 'Paystack verification did not match this order.',
      };
    }
  }

  const result = await db.markPaymentSuccess(reference);
  if (!result) return { kind: 'not_found' };
  return { kind: 'completed', result };
}
