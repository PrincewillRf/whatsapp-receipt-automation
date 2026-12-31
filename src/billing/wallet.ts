/**
 * Dual Billing & Credit Wallet Engine (`src/billing/wallet.ts`)
 * -------------------------------------------------------------
 * Single source of truth for SlipBot's monetization & quota rules:
 *
 * 1. **Free tier (`plan = 'free'`):**
 *    - 15 watermarked receipts per calendar month (`config.freeMonthlyLimit`,
 *      unless overridden by `business.customMonthlyLimit`).
 *    - Beyond 15/month:
 *      - If `receiptCreditsBalance > 0`, deducts 1 credit and issues a
 *        **watermark-free** receipt.
 *      - Otherwise blocks generation and prompts `UPGRADE` or `BUY CREDITS`.
 *
 * 2. **Pro / Enterprise tier (`plan = 'pro' | 'enterprise'`):**
 *    - Unlimited watermark-free Mode A receipts.
 *    - Included monthly Mode B direct-to-customer sends (`pro_mode_b_monthly_cap`,
 *      default `50/month` from `app_settings`).
 *
 * 3. **Mode B Direct-Send Consumption Order:**
 *    - When a business has `modeBEnabled = true` AND the sale includes a customer phone:
 *      a) First consume Pro's monthly Mode B cap (`modeBUsedThisMonth < proModeBMonthlyCap`).
 *      b) Once Pro cap is reached (or on Free plan), deduct 1 from `modeBCreditsBalance`.
 *      c) Once both reach `0`, automatically fall back to **Mode A** (send PNG to
 *         vendor only) with a short notice to run `BUY MODEB`.
 *
 * 4. **Admin Watermark Override:**
 *    - If `business.showWatermarkOverride !== null`, that explicit override wins.
 *
 * 5. **Dynamic Pricing:**
 *    - All prices and credit allowances are loaded from `app_settings` via
 *      `getPricingConfig(db)` so admins can adjust pricing live without redeploying.
 */

import { config } from '../config.js';
import { getPricingConfig } from '../config/settings.js';
import type { DatabaseRepository } from '../db/repository.js';
import type {
  BillingCatalogItem,
  Business,
  BusinessQuota,
  PricingConfig,
  PurchaseType,
} from '../types.js';

import { currentLagosMonthKey, startOfMonthLagosIso } from '../utils/time.js';

/** Returns the UTC ISO timestamp for the start of the current Africa/Lagos (UTC+1) month. */
export function startOfCurrentMonthIso(): string {
  return startOfMonthLagosIso();
}

/**
 * Returns true if a business currently holds an active paid subscription
 * (`pro` or `enterprise`). Legacy rows with no `proExpiresAt` are treated as
 * lifetime/grandfathered; rows with a past expiry fall back to free.
 */
export function isPaidPlan(business: Business): boolean {
  if (business.plan !== 'pro' && business.plan !== 'enterprise') return false;
  if (business.proExpiresAt) {
    const expiryMs = Date.parse(business.proExpiresAt);
    if (Number.isFinite(expiryMs) && expiryMs < Date.now()) return false;
  }
  return true;
}

/**
 * Lazily resets the Mode B monthly counter when the WAT calendar month rolls
 * over. The month marker is persisted so the reset happens at most once.
 */
export async function ensureMonthlyCounters(
  db: DatabaseRepository,
  business: Business
): Promise<Business> {
  const monthKey = currentLagosMonthKey();
  if (business.modeBPeriod === monthKey) return business;
  return db.updateBusiness(business.id, {
    modeBUsedThisMonth: 0,
    modeBPeriod: monthKey,
  });
}

/**
 * Builds the live billing catalog from dynamic `app_settings` pricing.
 *
 * @param pricing - Validated `PricingConfig` from `getPricingConfig(db)`.
 * @returns Catalog entries keyed by `PurchaseType`.
 */
export function buildBillingCatalog(pricing: PricingConfig): Record<PurchaseType, BillingCatalogItem> {
  return {
    pro_subscription: {
      purchaseType: 'pro_subscription',
      command: 'UPGRADE',
      label: `${config.proPlanLabel} (Unlimited Mode A + ${pricing.proModeBMonthlyCap} Mode B/mo)`,
      amountNgn: pricing.proMonthlyPriceNgn,
      credits: 0,
      modeBCredits: 0,
      planTarget: 'pro',
    },
    payg_starter: {
      purchaseType: 'payg_starter',
      command: 'BUY STARTER',
      label: `Starter Credit Pack (${pricing.paygStarterCredits} receipts${pricing.paygStarterModeB > 0 ? ` + ${pricing.paygStarterModeB} Mode B` : ''})`,
      amountNgn: pricing.paygStarterPriceNgn,
      credits: pricing.paygStarterCredits,
      modeBCredits: pricing.paygStarterModeB,
      planTarget: null,
    },
    payg_growth: {
      purchaseType: 'payg_growth',
      command: 'BUY GROWTH',
      label: `Growth Credit Pack (${pricing.paygGrowthCredits} receipts${pricing.paygGrowthModeB > 0 ? ` + ${pricing.paygGrowthModeB} Mode B` : ''})`,
      amountNgn: pricing.paygGrowthPriceNgn,
      credits: pricing.paygGrowthCredits,
      modeBCredits: pricing.paygGrowthModeB,
      planTarget: null,
    },
    payg_mode_b_addon: {
      purchaseType: 'payg_mode_b_addon',
      command: 'BUY MODEB',
      label: `Mode B Direct-Send Add-on (${pricing.paygModeBAddonCredits} direct sends)`,
      amountNgn: pricing.paygModeBAddonPriceNgn,
      credits: 0,
      modeBCredits: pricing.paygModeBAddonCredits,
      planTarget: null,
    },
  };
}

/**
 * Computes the complete quota & wallet snapshot for a business.
 *
 * Inputs:
 * - `db`: Active database repository.
 * - `business`: Target business row.
 *
 * Output:
 * - `BusinessQuota` including monthly free/Pro usage, credit balances,
 *   remaining Mode B Pro cap, whether generation is allowed, and whether
 *   the *next* receipt will spend a PAYG receipt credit (and be watermark-free).
 */
export async function getBusinessQuotaSnapshot(
  db: DatabaseRepository,
  businessInput: Business
): Promise<BusinessQuota> {
  // Roll the Mode B monthly counter over if WAT month changed.
  const business = await ensureMonthlyCounters(db, businessInput);
  const [monthlyUsed, pricing] = await Promise.all([
    db.countReceiptsSince(business.id, startOfCurrentMonthIso()),
    getPricingConfig(db),
  ]);

  const paid = isPaidPlan(business);
  const monthlyLimit =
    business.customMonthlyLimit !== null
      ? business.customMonthlyLimit
      : paid
      ? null
      : config.freeMonthlyLimit;

  const remaining = monthlyLimit === null ? null : Math.max(0, monthlyLimit - monthlyUsed);
  const withinIncludedLimit = monthlyLimit === null || monthlyUsed < monthlyLimit;
  const nextReceiptUsesCredit = !paid && !withinIncludedLimit && business.receiptCreditsBalance > 0;
  const canGenerate = withinIncludedLimit || business.receiptCreditsBalance > 0;

  // Watermark rule:
  // - Admin override wins if set.
  // - Pro/Enterprise is always watermark-free.
  // - Free tier using a PAYG credit beyond monthly limit is watermark-free.
  // - Free tier within included 15/mo quota shows the watermark.
  const showWatermark =
    business.showWatermarkOverride !== null
      ? business.showWatermarkOverride
      : paid || nextReceiptUsesCredit
      ? false
      : true;

  const modeBMonthlyCap = paid ? pricing.proModeBMonthlyCap : 0;
  const modeBMonthlyRemaining = Math.max(0, modeBMonthlyCap - business.modeBUsedThisMonth);

  return {
    plan: business.plan,
    monthlyUsed,
    monthlyLimit,
    remaining,
    showWatermark,
    canGenerate,
    receiptCreditsBalance: business.receiptCreditsBalance,
    modeBCreditsBalance: business.modeBCreditsBalance,
    modeBUsedThisMonth: business.modeBUsedThisMonth,
    modeBMonthlyCap,
    modeBMonthlyRemaining,
    nextReceiptUsesCredit,
  };
}

/** Result of evaluating whether a receipt can be issued and how it is billed. */
export interface ReceiptBillingDecision {
  allowed: boolean;
  /** True when 1 credit was deducted from `receipt_credits_balance` for this receipt. */
  usedReceiptCredit: boolean;
  /** Whether the rendered PNG receipt should display the SlipBot watermark. */
  showWatermark: boolean;
  /** Resolved delivery mode after applying Mode B cap / credit / fallback rules. */
  deliveryMode: 'mode_a' | 'mode_b';
  /** Describes which Mode B bucket was consumed (or if it fell back to Mode A). */
  modeBSource: 'none' | 'pro_cap' | 'credit_balance' | 'fallback_mode_a';
  /** Short vendor-facing notice (e.g. when falling back from Mode B to Mode A). */
  notice?: string;
  /** Updated business record after any atomic counter/credit deductions. */
  business: Business;
  /** Snapshot used for billing decision. */
  quota: BusinessQuota;
}

/**
 * Evaluates receipt eligibility and (when `allowed` is true) atomically applies
 * credit deductions / Mode B cap consumption rules for a single sale.
 *
 * Business Rules Enforced:
 * 1. Free tier within 15/mo -> watermarked, 0 credits deducted.
 * 2. Free tier beyond 15/mo with `receiptCreditsBalance > 0` -> deduct 1 credit, watermark-free.
 * 3. Free tier beyond 15/mo with `receiptCreditsBalance === 0` -> blocked (`allowed: false`).
 * 4. Pro tier -> unlimited Mode A, watermark-free.
 * 5. Mode B requested (`business.modeBEnabled && hasCustomerPhone`):
 *    - Pro cap remaining (`modeBUsedThisMonth < proModeBMonthlyCap`) -> increment `modeBUsedThisMonth`.
 *    - Else `modeBCreditsBalance > 0` -> decrement `modeBCreditsBalance`.
 *    - Else -> fall back to `mode_a` with notice prompting `BUY MODEB`.
 *
 * @param db - Active database repository.
 * @param business - Owning business record.
 * @param hasCustomerPhone - True when the parsed sale contains a customer WhatsApp number.
 */
export async function authorizeAndConsumeReceiptBilling(
  db: DatabaseRepository,
  business: Business,
  hasCustomerPhone: boolean
): Promise<ReceiptBillingDecision> {
  // Ensure monthly counters are current before reading balances for deduction math.
  business = await ensureMonthlyCounters(db, business);
  const quota = await getBusinessQuotaSnapshot(db, business);

  if (!quota.canGenerate) {
    return {
      allowed: false,
      usedReceiptCredit: false,
      showWatermark: quota.showWatermark,
      deliveryMode: 'mode_a',
      modeBSource: 'none',
      business,
      quota,
    };
  }

  let nextReceiptCredits = business.receiptCreditsBalance;
  let nextModeBCredits = business.modeBCreditsBalance;
  let nextModeBUsed = business.modeBUsedThisMonth;
  let usedReceiptCredit = false;
  let deliveryMode: 'mode_a' | 'mode_b' = 'mode_a';
  let modeBSource: ReceiptBillingDecision['modeBSource'] = 'none';
  let notice: string | undefined;

  // Step 1: Deduct PAYG receipt credit if Free tier has exceeded included monthly receipts
  if (quota.nextReceiptUsesCredit) {
    nextReceiptCredits = Math.max(0, nextReceiptCredits - 1);
    usedReceiptCredit = true;
  }

  // Step 2: Resolve Mode B direct-send consumption order (Pro cap -> PAYG Mode B credits -> Mode A fallback)
  if (business.modeBEnabled && hasCustomerPhone) {
    if (isPaidPlan(business) && quota.modeBMonthlyRemaining > 0) {
      nextModeBUsed += 1;
      deliveryMode = 'mode_b';
      modeBSource = 'pro_cap';
    } else if (nextModeBCredits > 0) {
      nextModeBCredits -= 1;
      deliveryMode = 'mode_b';
      modeBSource = 'credit_balance';
    } else {
      deliveryMode = 'mode_a';
      modeBSource = 'fallback_mode_a';
      notice =
        'Mode B direct-send limit reached — sent PNG to you here (Mode A). Text *BUY MODEB* to top up direct customer sends.';
    }
  }

  // Persist deductions/increments only when a balance actually changed
  let updatedBusiness = business;
  if (
    nextReceiptCredits !== business.receiptCreditsBalance ||
    nextModeBCredits !== business.modeBCreditsBalance ||
    nextModeBUsed !== business.modeBUsedThisMonth
  ) {
    updatedBusiness = await db.updateBusiness(business.id, {
      receiptCreditsBalance: nextReceiptCredits,
      modeBCreditsBalance: nextModeBCredits,
      modeBUsedThisMonth: nextModeBUsed,
    });
  }

  return {
    allowed: true,
    usedReceiptCredit,
    showWatermark: quota.showWatermark,
    deliveryMode,
    modeBSource,
    notice,
    business: updatedBusiness,
    quota,
  };
}
