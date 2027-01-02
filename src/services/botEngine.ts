import {
  authorizeAndConsumeReceiptBilling,
  buildBillingCatalog,
  getBusinessQuotaSnapshot,
  isPaidPlan,
} from '../billing/wallet.js';
import { resolveWhatsAppChannel } from '../channels/whatsappChannels.js';
import {
  formatBankDetails,
  formatWaybillSummary,
  getPublicVerifyTokenUrl,
  hasBankAccount,
  hasLogisticsLineItem,
  parseBankDetailsInput,
} from '../commerce/index.js';
import { config } from '../config.js';
import { getPricingConfig } from '../config/settings.js';
import type { DatabaseRepository, UpdateBusinessInput } from '../db/repository.js';
import { detectPaymentMethod, preprocessMultilineOrder } from '../parser/extractors.js';
import {
  computePaymentBreakdown,
  looksLikeSaleMessage,
  parseSaleMessage,
  UNPARSEABLE_SALE_HINT,
} from '../parser/index.js';
import type {
  Business,
  BusinessQuota,
  IncomingBotMessage,
  OutgoingBotReply,
  ParsedSale,
  Receipt,
  TemplateKey,
} from '../types.js';
import { formatMoney, resolveCurrencyInput } from '../utils/currency.js';
import { formatDisplayPhone, normalizePhone } from '../utils/phone.js';
import {
  startOfMonthLagosIso,
  startOfTodayLagosIso,
  startOfWeekLagosIso,
} from '../utils/time.js';
import { createBillingCheckout } from './billing.js';
import { matchTemplateProfile } from './mappedTemplateRenderer.js';
import { renderReceiptPng } from './receiptRenderer.js';
import { storage } from './storage.js';
import { generateFieldMap } from './templateMapper.js';
import { compressTemplateBackground, processSignatureImage } from './templateImage.js';
import { sendModeBTemplateReceipt } from './whatsapp.js';

const startOfTodayIso = startOfTodayLagosIso;
const startOfWeekIso = startOfWeekLagosIso;
const startOfMonthIso = startOfMonthLagosIso;

export async function getBusinessQuota(
  db: DatabaseRepository,
  business: Business
): Promise<BusinessQuota> {
  return getBusinessQuotaSnapshot(db, business);
}

function textReply(to: string, text: string): OutgoingBotReply {
  return { to, type: 'text', text };
}

/**
 * Persists an uploaded logo: keeps the on-disk file (local/dev cache) AND
 * stores a compressed data URI in the database so free-tier ephemeral disks
 * do not cause logos to disappear after redeploy.
 */
async function buildLogoPatch(
  businessId: string,
  imageBuffer: Buffer,
  imageMimeType?: string
): Promise<Pick<UpdateBusinessInput, 'logoPath' | 'logoData'>> {
  const logoPath = storage.saveLogo(businessId, imageBuffer, imageMimeType);
  try {
    const compressed = compressTemplateBackground(imageBuffer, imageMimeType);
    return { logoPath, logoData: compressed.dataUri };
  } catch {
    // Unsupported/corrupt image: the raw file path still works on persistent disks.
    return { logoPath, logoData: null };
  }
}

/** Reverses the credit/counter consumption persisted before a failed render. */
async function refundBillingConsumption(
  db: DatabaseRepository,
  businessId: string,
  decision: {
    usedReceiptCredit: boolean;
    modeBSource: 'none' | 'pro_cap' | 'credit_balance' | 'fallback_mode_a';
  }
): Promise<void> {
  try {
    const fresh = await db.getBusinessById(businessId);
    if (!fresh) return;
    await db.updateBusiness(businessId, {
      receiptCreditsBalance:
        fresh.receiptCreditsBalance + (decision.usedReceiptCredit ? 1 : 0),
      modeBCreditsBalance:
        fresh.modeBCreditsBalance + (decision.modeBSource === 'credit_balance' ? 1 : 0),
      modeBUsedThisMonth: Math.max(
        0,
        fresh.modeBUsedThisMonth - (decision.modeBSource === 'pro_cap' ? 1 : 0)
      ),
    });
  } catch (refundErr) {
    console.error('[billing] compensation refund failed:', refundErr);
  }
}

const TEMPLATE_LABELS: Record<TemplateKey, string> = {
  modern: 'Modern (Clean Card)',
  banner: 'Full-Header Banner',
  booklet: 'Classic Shop Booklet',
  thermal: 'Thermal POS Slip',
  custom_bg: 'Custom Uploaded Background',
  mapped_form: 'Auto-Filled Client Form',
};

const UPLOAD_TEMPLATE_REMINDER =
  'Please send your custom receipt design image now. ⚠️ IMPORTANT: Upload a CLEAN, BLANK letterhead/template with an empty light background in the middle—do NOT send a photo of a filled-out paper receipt with handwriting on it, or text will overlap.';

function formatTemplateMenu(business: Business): string {
  const lines = [
    `🎨 *Choose Receipt Template — ${business.name}*`,
    `Current: *${TEMPLATE_LABELS[business.templateKey || 'modern']}*`,
    ``,
    `1. *Modern* — Clean white card with accent bar`,
    `2. *Full-Header Banner* — Edge-to-edge top brand banner`,
    `3. *Classic Shop Booklet* — Bordered Nigerian receipt booklet`,
    `4. *Thermal POS Slip* — 80mm monochrome POS printout`,
  ];
  if (business.customTemplateBg) {
    lines.push(`5. *Custom Uploaded Background* — Your saved letterhead`);
  }
  lines.push(``, `Reply *1*–*${business.customTemplateBg ? '5' : '4'}* (or e.g. *UPDATE TEMPLATE BANNER*).`);
  lines.push(`💡 Want your own letterhead design? Run *UPLOAD TEMPLATE*.`);
  return lines.join('\n');
}

function resolveTemplateChoice(input: string): TemplateKey | null {
  const norm = input.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
  if (norm === '1' || norm === 'modern' || norm === 'default' || norm === 'clean') return 'modern';
  if (norm === '2' || norm === 'banner' || norm === 'full header banner' || norm === 'header') return 'banner';
  if (norm === '3' || norm === 'booklet' || norm === 'classic' || norm === 'shop booklet' || norm === 'classic shop booklet') return 'booklet';
  if (norm === '4' || norm === 'thermal' || norm === 'pos' || norm === 'slip' || norm === 'thermal pos slip') return 'thermal';
  if (norm === '5' || norm === 'custom' || norm === 'custom bg' || norm === 'custom background' || norm === 'letterhead' || norm === 'custom uploaded background') return 'custom_bg';
  if (norm === 'form' || norm === 'mapped' || norm === 'mapped form' || norm === 'auto form' || norm === 'classic form' || norm === 'receipt form') return 'mapped_form';
  return null;
}

async function applyTemplateSelection(
  db: DatabaseRepository,
  business: Business,
  sender: string,
  choice: TemplateKey
): Promise<OutgoingBotReply[]> {
  if (choice === 'custom_bg' && !business.customTemplateBg) {
    await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
    return [
      textReply(
        sender,
        `You haven't uploaded a custom background yet. Run *UPLOAD TEMPLATE* to add one first.`
      ),
    ];
  }
  await db.updateBusiness(business.id, { templateKey: choice, pendingAction: { type: 'none' } });
  const extra =
    choice === 'banner'
      ? `\n💡 Tip: Upload a wide horizontal logo/banner with *UPDATE LOGO* for the best edge-to-edge look.`
      : choice === 'custom_bg'
      ? `\nReply *CLEAR TEMPLATE* anytime to revert to Modern.`
      : '';
  return [
    textReply(
      sender,
      `✅ Template switched to *${TEMPLATE_LABELS[choice]}* for *${business.name}*!${extra}\nSend a sale message to preview it.`
    ),
  ];
}

async function processCustomTemplateUpload(
  db: DatabaseRepository,
  business: Business,
  sender: string,
  imageBuffer: Buffer,
  imageMimeType?: string
): Promise<OutgoingBotReply[]> {
  const pricing = await getPricingConfig(db);
  const cost = pricing.paygCustomTemplateCreditCost;
  const isPro = isPaidPlan(business);

  if (!isPro && business.receiptCreditsBalance < cost) {
    await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
    return [
      textReply(
        sender,
        [
          `🔒 Custom template upload requires *Pro* (included free) or *${cost} receipt credits* (you have *${business.receiptCreditsBalance}*).`,
          ``,
          `• Text *UPGRADE* for Pro (${formatMoney(pricing.proMonthlyPriceNgn, '₦', 'NGN')}/mo)`,
          `• Text *BUY CREDITS* for PAYG credit packs`,
        ].join('\n')
      ),
    ];
  }

  let compressed;
  try {
    compressed = compressTemplateBackground(imageBuffer, imageMimeType);
  } catch (err) {
    return [
      textReply(
        sender,
        `⚠️ Could not process that image (${(err as Error).message}). Please send a clean PNG or JPG image, or reply *CANCEL*.`
      ),
    ];
  }

  const nextCredits = isPro ? business.receiptCreditsBalance : Math.max(0, business.receiptCreditsBalance - cost);

  // Recognize a known blank form (e.g. the classic Receipt sheet) so its fields
  // are auto-filled by the calibrated coordinate map — no manual setup.
  const matchedProfile = matchTemplateProfile(compressed.dataUri, {
    width: compressed.width,
    height: compressed.height,
  });

  // Unknown form: ask the vision mapper once to locate its blanks/grid.
  let autoTemplateKey: TemplateKey = matchedProfile ? 'mapped_form' : 'custom_bg';
  let autoProfileId: string | null = matchedProfile?.id ?? null;
  let autoFieldMap: Record<string, unknown> | null = null;
  let aiMapped = false;

  if (!matchedProfile) {
    const generated = await generateFieldMap(compressed.dataUri, {
      width: compressed.width,
      height: compressed.height,
    });
    if (generated) {
      autoTemplateKey = 'mapped_form';
      autoProfileId = `ai-${generated.provider}-${Date.now()}`;
      autoFieldMap = generated.map as unknown as Record<string, unknown>;
      aiMapped = true;
    }
  }

  await db.updateBusiness(business.id, {
    customTemplateBg: compressed.dataUri,
    templateKey: autoTemplateKey,
    templateProfile: autoProfileId,
    templateFieldMap: autoFieldMap,
    receiptCreditsBalance: nextCredits,
    pendingAction: { type: 'none' },
  });

  const kb = Math.max(1, Math.round(compressed.bytes / 1024));
  const billingLine = isPro
    ? `Billing: *Included with Pro (0 credits deducted)*`
    : `Billing: *-${cost} receipt credits* (${nextCredits} credit${nextCredits === 1 ? '' : 's'} remaining)`;

  const activationLine = matchedProfile
    ? `✅ *${matchedProfile.label}* detected and activated for *${business.name}*!`
    : aiMapped
      ? `✅ Your receipt form was read and auto-mapped for *${business.name}*!`
      : `✅ Custom receipt background saved & activated for *${business.name}*!`;
  const usageLine = matchedProfile || aiMapped
    ? `Every receipt is now auto-filled into this form like a cashier. It stays active until you *UPDATE TEMPLATE* or *CLEAR TEMPLATE*.`
    : `Send a sale message to preview your new letterhead, or reply *CLEAR TEMPLATE* to revert anytime.`;

  return [
    textReply(
      sender,
      [
        activationLine,
        `Optimized size: *${kb} KB* (${compressed.width}×${compressed.height}px)`,
        billingLine,
        ``,
        usageLine,
      ].join('\n')
    ),
  ];
}

function formatHelpMessage(business: Business, quota: BusinessQuota, isOwner: boolean): string {
  const limitLine =
    quota.monthlyLimit === null
      ? `Unlimited receipts (${quota.monthlyUsed} used this month)`
      : `${quota.monthlyUsed}/${quota.monthlyLimit} free receipts used this month`;

  const lines = [
    `*${business.name || config.platformName} — Commands*`,
    `Plan: *${business.plan.toUpperCase()}* · ${limitLine}`,
    `Credits: *${quota.receiptCreditsBalance}* receipt · *${quota.modeBCreditsBalance}* Mode B`,
    `Currency: *${business.currencyCode} (${business.currencySymbol.trim()})*`,
    ``,
    `🧾 *Generate a receipt:* just text the sale naturally!`,
    `Example: _"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."_`,
    ``,
    `📌 *Quick commands:*`,
    `• *TODAY* / *SUMMARY* — Today's sales total`,
    `• *WEEK* / *MONTH* — Period sales summary`,
    `• *INVOICE <sale>* — Create an unpaid invoice with your bank details`,
    `• *PAID ${business.receiptPrefix}-0001 [Channel]* — Mark invoice paid & re-send PNG`,
    `• *WAYBILL ${business.receiptPrefix}-0001* — Copy-paste dispatch rider summary`,
    `• *FIND ${business.receiptPrefix}-0001* — Re-send any past receipt`,
    `• *PLAN* — View quota, credits & watermark status`,
  ];

  if (isOwner) {
    lines.push(
      `• *SET BANK Bank | 0123456789 | Account Name* — Save bank details`,
      `• *UPDATE LOGO* — Change your receipt logo`,
      `• *UPDATE SIGNATURE* — Upload a photo of your signature`,
      `• *SIGN <Name>* — Generate a typed script signature`,
      `• *CLEAR SIGNATURE* — Remove your saved signature`,
      `• *UPDATE TEMPLATE* — Choose receipt style (Modern/Banner/Booklet/Thermal)`,
      `• *UPLOAD TEMPLATE* — Upload custom letterhead (Pro or PAYG credits)`,
      `• *CLEAR TEMPLATE* — Revert back to Modern template`,
      `• *UPDATE NAME New Name* — Rename business`,
      `• *UPDATE ADDRESS ...* — Update address / phone`,
      `• *UPDATE CURRENCY $* — Set currency (₦, $, £, €, GH₵, etc.)`,
      `• *UPDATE FOOTER ...* — Set receipt footer note`,
      `• *UPDATE COLOR #0F766E* — Brand accent color`,
      `• *ADD STAFF 0803...* — Let a shop assistant issue receipts`,
      `• *STAFF* / *REMOVE STAFF 0803...*`,
      `• *UPGRADE* — Unlock Pro unlimited receipts + Mode B cap`,
      `• *BUY CREDITS* / *BUY STARTER* / *BUY GROWTH* / *BUY MODEB*`
    );
  }

  return lines.join('\n');
}

function buildReceiptCaption(
  business: Business,
  receipt: Receipt,
  quota: BusinessQuota,
  options?: {
    customerDeliveryDetail?: string;
    usedReceiptCredit?: boolean;
    billingNotice?: string;
  }
): string {
  const totalStr = formatMoney(receipt.total, receipt.currencySymbol, receipt.currencyCode);
  const verifyUrl = getPublicVerifyTokenUrl(receipt.verifyToken);
  const isUnpaid = receipt.paymentStatus === 'UNPAID';
  const statusTag =
    receipt.paymentStatus === 'PART_PAID'
      ? ` · PART PAYMENT (Paid: ${formatMoney(receipt.amountPaid, receipt.currencySymbol, receipt.currencyCode)}, Bal: ${formatMoney(receipt.balanceDue, receipt.currencySymbol, receipt.currencyCode)})`
      : isUnpaid
      ? ` · UNPAID INVOICE (Due: ${formatMoney(receipt.balanceDue, receipt.currencySymbol, receipt.currencyCode)})`
      : '';
  const icon = isUnpaid ? '🧾' : '✅';
  const docLabel = isUnpaid ? 'Invoice' : 'Receipt';
  const lines = [
    `${icon} *${receipt.receiptNumber}* ${docLabel} for *${receipt.customerName}* — *${totalStr}* (${receipt.paymentMethod})${statusTag}`,
    `Verify: ${verifyUrl}`,
  ];

  if (isUnpaid) {
    lines.push(
      `👉 When payment arrives, reply *PAID ${receipt.receiptNumber}* (or *PAID ${receipt.receiptNumber} Moniepoint*) to issue the official PAID receipt.`
    );
    if (!hasBankAccount(business)) {
      lines.push(`💡 Tip: Save bank details with *SET BANK Bank | 0123456789 | Account Name*`);
    }
  } else if (options?.customerDeliveryDetail) {
    lines.push(`📨 ${options.customerDeliveryDetail}`);
  } else {
    lines.push(`↪️ Forward this PNG receipt straight to your customer.`);
  }

  if (options?.billingNotice) {
    lines.push(`ℹ️ ${options.billingNotice}`);
  }

  if (options?.usedReceiptCredit) {
    lines.push(
      `💳 _Used 1 receipt credit (watermark-free). ${quota.receiptCreditsBalance} receipt credit${quota.receiptCreditsBalance === 1 ? '' : 's'} left._`
    );
  } else if (quota.monthlyLimit !== null) {
    if (quota.remaining && quota.remaining > 0) {
      lines.push(
        `_${quota.remaining} free receipt${quota.remaining === 1 ? '' : 's'} left this month. Text *UPGRADE* or *BUY CREDITS* to remove watermark & go unlimited._`
      );
    } else if (quota.receiptCreditsBalance > 0) {
      lines.push(
        `_Free monthly quota reached. Next receipts use your ${quota.receiptCreditsBalance} PAYG credit(s) (watermark-free)._`
      );
    }
  }
  return lines.join('\n');
}

async function generateAndDeliverReceipt(
  db: DatabaseRepository,
  senderPhone: string,
  business: Business,
  sale: ParsedSale,
  rawMessage: string,
  whatsappPhoneNumberId?: string,
  options?: { forceUnpaid?: boolean }
): Promise<OutgoingBotReply[]> {
  const decision = await authorizeAndConsumeReceiptBilling(
    db,
    business,
    Boolean(sale.customerPhone)
  );

  if (!decision.allowed) {
    const pricing = await getPricingConfig(db);
    const catalog = buildBillingCatalog(pricing);
    const proPayment = await createBillingCheckout(db, business, 'pro_subscription');
    const proPrice = formatMoney(pricing.proMonthlyPriceNgn, '₦', 'NGN');
    const starterPrice = formatMoney(pricing.paygStarterPriceNgn, '₦', 'NGN');
    const growthPrice = formatMoney(pricing.paygGrowthPriceNgn, '₦', 'NGN');

    return [
      textReply(
        senderPhone,
        [
          `🚫 You've reached your *${decision.quota.monthlyLimit} receipts/month* Free plan limit (${decision.quota.monthlyUsed}/${decision.quota.monthlyLimit} used, 0 credits left).`,
          ``,
          `Choose how to keep issuing receipts:`,
          `• *UPGRADE* — *${config.proPlanLabel}* (${proPrice}/mo): unlimited Mode A + ${pricing.proModeBMonthlyCap} Mode B/mo, watermark-free`,
          `• *BUY STARTER* — ${catalog.payg_starter.credits} watermark-free credits (${starterPrice})`,
          `• *BUY GROWTH* — ${catalog.payg_growth.credits} credits + ${catalog.payg_growth.modeBCredits} Mode B (${growthPrice})`,
          `• *BUY CREDITS* — View all packs`,
          ``,
          `👉 Or upgrade to Pro right now:\n${proPayment.checkoutUrl}`,
        ].join('\n')
      ),
    ];
  }

  const activeBusiness = decision.business;
  const subtotal =
    Math.round(sale.items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100;
  const discount = Math.max(0, sale.discount || 0);
  const deliveryFee = Math.max(0, sale.deliveryFee || 0);
  const total = Math.max(0, Math.round((subtotal - discount + deliveryFee) * 100) / 100);
  const breakdown = options?.forceUnpaid
    ? { amountPaid: 0, balanceDue: total, paymentStatus: 'UNPAID' as const }
    : computePaymentBreakdown(total, sale);

  let receipt: Receipt;
  let pngBuffer: Buffer;
  try {
    receipt = await db.createReceipt({
      businessId: activeBusiness.id,
      createdByPhone: senderPhone,
      customerName: sale.customerName || 'Walk-in Customer',
      customerPhone: sale.customerPhone,
      items: sale.items,
      subtotal,
      discount,
      deliveryFee,
      total,
      amountPaid: breakdown.amountPaid,
      balanceDue: breakdown.balanceDue,
      paymentStatus: breakdown.paymentStatus,
      paymentMethod: options?.forceUnpaid ? 'Bank Transfer' : sale.paymentMethod || 'Transfer',
      currencyCode: activeBusiness.currencyCode,
      currencySymbol: activeBusiness.currencySymbol,
      rawMessage,
      deliveryMode: decision.deliveryMode,
      showWatermark: decision.showWatermark,
      // The INVOICE command issues the separate INV-#### sequence; ordinary
      // sales (including credit/part-paid sales) stay on RCP-####.
      numberSeries: options?.forceUnpaid ? 'INV' : 'RCP',
    });

    pngBuffer = await renderReceiptPng(receipt, activeBusiness);
    const imagePath = storage.saveReceiptPng(receipt.id, pngBuffer);
    await db.updateReceiptImagePath(receipt.id, imagePath);
  } catch (err) {
    // Billing counters/credits were already persisted in authorizeAndConsume...
    // Reverse exactly what this request consumed so a render/DB failure never charges.
    await refundBillingConsumption(db, activeBusiness.id, decision);
    console.error('[receipt] creation/render failed after billing; consumption refunded:', err);
    return [
      textReply(
        senderPhone,
        '⚠️ Sorry — receipt generation failed and no credit or quota was consumed. Please try again in a moment, or contact support if it persists.'
      ),
    ];
  }

  let customerDelivery: OutgoingBotReply['customerDelivery'];
  if (!options?.forceUnpaid && decision.deliveryMode === 'mode_b' && sale.customerPhone) {
    const channelCreds = await resolveWhatsAppChannel(db, whatsappPhoneNumberId);
    const modeBRes = await sendModeBTemplateReceipt(
      sale.customerPhone,
      activeBusiness,
      receipt,
      pngBuffer,
      channelCreds
    );
    customerDelivery = { to: sale.customerPhone, ...modeBRes };
  } else if (decision.modeBSource === 'fallback_mode_a' && sale.customerPhone) {
    customerDelivery = {
      to: sale.customerPhone,
      status: 'fallback_mode_a',
      detail: decision.notice ?? 'Mode B exhausted; fell back to Mode A.',
    };
  }

  const updatedQuota = await getBusinessQuota(db, activeBusiness);
  const verifyUrl = getPublicVerifyTokenUrl(receipt.verifyToken);
  const imageUrl = `${config.publicBaseUrl}/api/receipts/${receipt.id}/image.png`;
  const caption = buildReceiptCaption(activeBusiness, receipt, updatedQuota, {
    customerDeliveryDetail:
      customerDelivery &&
      customerDelivery.status !== 'skipped' &&
      customerDelivery.status !== 'fallback_mode_a'
        ? customerDelivery.detail
        : undefined,
    usedReceiptCredit: decision.usedReceiptCredit,
    billingNotice: decision.notice,
  });

  const replies: OutgoingBotReply[] = [
    {
      to: senderPhone,
      type: 'image',
      caption,
      imageBuffer: pngBuffer,
      imageMimeType: 'image/png',
      receipt: {
        id: receipt.id,
        receiptNumber: receipt.receiptNumber,
        verifyToken: receipt.verifyToken,
        verifyUrl,
        imageUrl,
        total: receipt.total,
        amountPaid: receipt.amountPaid,
        balanceDue: receipt.balanceDue,
        paymentStatus: receipt.paymentStatus,
        currencySymbol: receipt.currencySymbol,
        currencyCode: receipt.currencyCode,
        showWatermark: receipt.showWatermark,
        deliveryMode: receipt.deliveryMode,
      },
      customerDelivery,
    },
  ];

  // Auto-send copy-pasteable dispatch waybill snippet when delivery/waybill item is present
  if (hasLogisticsLineItem(receipt.items, receipt.deliveryFee)) {
    replies.push(textReply(senderPhone, formatWaybillSummary(activeBusiness, receipt)));
  }

  return replies;
}

async function handleOnboarding(
  db: DatabaseRepository,
  business: Business,
  msg: IncomingBotMessage
): Promise<OutgoingBotReply[]> {
  const sender = msg.senderPhone;
  const text = (msg.text || '').trim();
  const upper = text.toUpperCase();

  if (upper === 'START' || upper === 'RESTART') {
    await db.updateBusiness(business.id, { onboardingStep: 'name', pendingAction: { type: 'none' } });
    return [
      textReply(
        sender,
        [
          `👋 Welcome to *${config.platformName}* — instant branded PNG receipts right inside WhatsApp!`,
          ``,
          `Let's set up your business in ~60 seconds.`,
          `*Step 1 of 4:* What is your *Business Name*?`,
          `_(e.g. Ada Kicks Lagos)_`,
        ].join('\n')
      ),
    ];
  }

  switch (business.onboardingStep) {
    case 'name': {
      if (!text || text.length < 2) {
        return [textReply(sender, `Please reply with your *Business Name* (at least 2 characters).`)];
      }
      await db.updateBusiness(business.id, { name: text, onboardingStep: 'contact' });
      return [
        textReply(
          sender,
          [
            `Nice! *${text}* is locked in. ✨`,
            ``,
            `*Step 2 of 4:* Send your *phone number & address* for the receipt header (separate with a comma or pipe \`|\`).`,
            `Example: _0803 123 4567 | 12 Admiralty Way, Lekki, Lagos_`,
            `_(Or reply *SKIP* to add later)_`,
          ].join('\n')
        ),
      ];
    }

    case 'contact': {
      let displayPhone = formatDisplayPhone(business.ownerPhone);
      let address = '';
      if (upper !== 'SKIP' && text) {
        const parts = text.split(/\s*[|\n]\s*/);
        if (parts.length >= 2) {
          displayPhone = parts[0].trim();
          address = parts.slice(1).join(', ').trim();
        } else if (text.includes(',')) {
          const commaParts = text.split(',');
          if (/\d{6,}/.test(commaParts[0])) {
            displayPhone = commaParts[0].trim();
            address = commaParts.slice(1).join(',').trim();
          } else {
            address = text;
          }
        } else if (/^[\d+\s()-]{7,}$/.test(text)) {
          displayPhone = text;
        } else {
          address = text;
        }
      }

      await db.updateBusiness(business.id, {
        displayPhone,
        address,
        onboardingStep: 'logo',
      });
      return [
        textReply(
          sender,
          [
            `Got it! 👍`,
            ``,
            `*Step 3 of 4:* Send your *business logo* as a photo right here.`,
            `_(Or reply *SKIP* to use a clean monogram badge for now.)_`,
          ].join('\n')
        ),
      ];
    }

    case 'logo': {
      let logoPatch: Partial<UpdateBusinessInput> = {};
      if (msg.imageBuffer && msg.imageBuffer.length > 0) {
        logoPatch = await buildLogoPatch(business.id, msg.imageBuffer, msg.imageMimeType);
      } else if (upper !== 'SKIP') {
        return [
          textReply(
            sender,
            `Please send a *logo photo* (PNG/JPG) or reply *SKIP* to continue with a monogram badge.`
          ),
        ];
      }

      await db.updateBusiness(business.id, { ...logoPatch, onboardingStep: 'currency' });
      return [
        textReply(
          sender,
          [
            msg.imageBuffer ? `Logo saved! 🎨` : `No problem — we'll use your initials badge (you can run *UPDATE LOGO* anytime).`,
            ``,
            `*Step 4 of 4:* Confirm your receipt *currency* (default is *₦ NGN*).`,
            `Reply *OK* for Naira (\`₦\`), or send another currency like \`$\`, \`£\`, \`€\`, \`GH₵\`, \`KSh\`, or \`USD\`.`,
          ].join('\n')
        ),
      ];
    }

    case 'currency': {
      let currencyCode = config.defaultCurrencyCode;
      let currencySymbol = config.defaultCurrencySymbol;

      if (upper !== 'OK' && upper !== 'SKIP' && upper !== 'DEFAULT' && text) {
        const resolved = resolveCurrencyInput(text);
        if (!resolved) {
          return [
            textReply(
              sender,
              `I didn't recognize that currency. Reply *OK* for Naira (\`₦\`), or try \`$\`, \`£\`, \`€\`, \`GH₵\`, \`KSh\`, or \`USD\`.`
            ),
          ];
        }
        currencyCode = resolved.code;
        currencySymbol = resolved.symbol;
      }

      await db.updateBusiness(business.id, {
        currencyCode,
        currencySymbol,
        onboardingStep: 'footer',
      });
      return [
        textReply(
          sender,
          [
            `Currency set to *${currencyCode} (${currencySymbol.trim()})*.`,
            ``,
            `*Optional Footer Note:* Send a short line to print at the bottom of every receipt`,
            `_(e.g. "No refunds after 48 hrs. Thank you for shopping with us!")_`,
            `Or reply *SKIP* to finish now!`,
          ].join('\n')
        ),
      ];
    }

    case 'footer': {
      const footerNote = upper === 'SKIP' || upper === 'NONE' ? '' : text;
      await db.updateBusiness(business.id, {
        footerNote,
        onboardingStep: 'bank',
      });

      return [
        textReply(
          sender,
          [
            footerNote ? `Footer saved! ✨` : `No footer note set.`,
            ``,
            `*Optional Bank Account (for Unpaid Invoices):* Send your transfer details separated by \`|\`:`,
            `Example: _GTBank | 0123456789 | ${business.name || 'Ada Kicks Lagos'}_`,
            `_(Or reply *SKIP* to finish now — you can set it anytime with *SET BANK*)_`,
          ].join('\n')
        ),
      ];
    }

    case 'bank': {
      let bankPatch: { bankName?: string; accountNumber?: string; accountName?: string } = {};
      if (upper !== 'SKIP' && upper !== 'NONE' && text) {
        const parsedBank = parseBankDetailsInput(text);
        if (!parsedBank.ok) {
          return [
            textReply(
              sender,
              `${parsedBank.error}\n\n_(Or reply *SKIP* to continue.)_`
            ),
          ];
        }
        bankPatch = {
          bankName: parsedBank.bank.bankName,
          accountNumber: parsedBank.bank.accountNumber,
          accountName: parsedBank.bank.accountName,
        };
      }

      await db.updateBusiness(business.id, {
        ...bankPatch,
        onboardingStep: 'signature',
        pendingAction: { type: 'none' },
      });

      return [
        textReply(
          sender,
          [
            `Almost done! Add your receipt signature so every receipt looks official:`,
            `• Send a clear photo of your signature on white paper, OR`,
            `• Type your name to auto-generate a signature (e.g., Ada Obi), OR`,
            `• Reply SKIP to add it later.`,
          ].join('\n')
        ),
      ];
    }

    case 'signature': {
      let signaturePatch: { signatureImage?: string | null; signatureText?: string | null } = {};
      if (msg.imageBuffer && msg.imageBuffer.length > 0) {
        try {
          const processed = processSignatureImage(msg.imageBuffer, msg.imageMimeType);
          signaturePatch = {
            signatureImage: processed.dataUri,
            signatureText: null,
          };
        } catch (err) {
          return [
            textReply(
              sender,
              `⚠️ Could not process that signature image (${(err as Error).message}). Please send a clear PNG/JPG photo, type your name, or reply *SKIP*.`
            ),
          ];
        }
      } else if (upper !== 'SKIP' && upper !== 'NONE' && text) {
        const stripped = text.replace(/^SIGN\s+/i, '').trim().slice(0, 32);
        if (!stripped) {
          return [
            textReply(
              sender,
              `Please send a signature photo, type your name (max 32 chars), or reply *SKIP*.`
            ),
          ];
        }
        signaturePatch = {
          signatureText: stripped,
          signatureImage: null,
        };
      }

      const updated = await db.updateBusiness(business.id, {
        ...signaturePatch,
        onboardingStep: 'completed',
        pendingAction: { type: 'none' },
      });

      const sigSummary = updated.signatureImage
        ? 'Photo saved'
        : updated.signatureText
        ? `"${updated.signatureText}"`
        : 'Not set (run UPDATE SIGNATURE or SIGN <Name> anytime)';

      return [
        textReply(
          sender,
          [
            `🎉 *${updated.name} is ready!*`,
            ``,
            `Currency: *${updated.currencyCode} (${updated.currencySymbol.trim()})*`,
            `Bank: *${hasBankAccount(updated) ? `${updated.bankName} · ${updated.accountNumber}` : 'Not set (run SET BANK anytime)'}*`,
            `Signature: *${sigSummary}*`,
            `Delivery: *Mode A* (PNG sent right back here — tap Forward → Customer)`,
            `Plan: *FREE* (${config.freeMonthlyLimit} receipts/month)`,
            ``,
            `Try sending your first sale right now:`,
            `_"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."_`,
            ``,
            `Type *HELP* anytime for commands.`,
          ].join('\n')
        ),
      ];
    }

    default:
      await db.updateBusiness(business.id, { onboardingStep: 'completed' });
      return [textReply(sender, `You're all set! Send a sale message or type *HELP*.`)];
  }
}

export async function getReceiptPngOrRegenerate(
  db: DatabaseRepository,
  receiptId: string
): Promise<{ buffer: Buffer; receipt: Receipt; business: Business } | null> {
  const receipt = await db.getReceiptById(receiptId);
  if (!receipt) return null;
  const business = await db.getBusinessById(receipt.businessId);
  if (!business) return null;

  let buffer = storage.readReceiptPng(receipt.imagePath);
  if (!buffer) {
    buffer = await renderReceiptPng(receipt, business);
    const savedPath = storage.saveReceiptPng(receipt.id, buffer);
    await db.updateReceiptImagePath(receipt.id, savedPath);
  }
  return { buffer, receipt, business };
}

export async function handleIncomingBotMessage(
  db: DatabaseRepository,
  msg: IncomingBotMessage
): Promise<OutgoingBotReply[]> {
  const sender = normalizePhone(msg.senderPhone);
  const senderUserId = msg.senderUserId?.trim() || undefined;

  // BSUID-only sender (Meta username mode hid the phone number): there is no
  // phone to key a business account on yet. Log the attempt and reply via the
  // BSUID recipient path explaining the limitation — never guess a phone from
  // the alphanumeric user ID.
  if (!sender && senderUserId) {
    const inBody = (msg.text || '').trim();
    await db.logChatMessage({
      businessId: null,
      senderPhone: senderUserId,
      direction: 'in',
      messageType: msg.imageBuffer ? 'image' : 'text',
      body: inBody || '[Image]',
      mediaUrl: null,
      receiptNumber: null,
    });
    const replyText =
      `👋 Welcome to *${config.platformName}*! WhatsApp didn't share your phone number with us (username mode), and SlipBot accounts are phone-based. Please send *START* from a WhatsApp account that shares its phone number so we can create your business account.`;
    await db.logChatMessage({
      businessId: null,
      senderPhone: senderUserId,
      direction: 'out',
      messageType: 'text',
      body: replyText,
      mediaUrl: null,
      receiptNumber: null,
    });
    return [{ to: senderUserId, recipientUserId: senderUserId, type: 'text', text: replyText }];
  }

  if (!sender) {
    return [textReply(msg.senderPhone, 'Could not identify sender phone number.')];
  }

  const text = (msg.text || '').trim();
  const upper = text.toUpperCase();

  // Identify business by owner OR active staff phone
  let member = await db.findBusinessByMemberPhone(sender);

  // New user — prompt or start onboarding immediately on START
  if (!member) {
    if (upper === 'START' || upper === 'HI' || upper === 'HELLO' || upper === 'SETUP') {
      const created = await db.createBusiness({
        ownerPhone: sender,
        currencyCode: config.defaultCurrencyCode,
        currencySymbol: config.defaultCurrencySymbol,
        onboardingStep: 'name',
      });
      await db.logChatMessage({
        businessId: created.id,
        senderPhone: sender,
        direction: 'in',
        messageType: msg.imageBuffer ? 'image' : 'text',
        body: text || '[Image]',
        mediaUrl: null,
        receiptNumber: null,
      });

      const replies = [
        textReply(
          sender,
          [
            `👋 Welcome to *${config.platformName}* — instant branded PNG receipts right inside WhatsApp!`,
            ``,
            `Let's set up your business in ~60 seconds. Your WhatsApp number is your account ID.`,
            `*Step 1 of 4:* What is your *Business Name*?`,
            `_(e.g. Ada Kicks Lagos)_`,
          ].join('\n')
        ),
      ];
      for (const r of replies) {
        await db.logChatMessage({
          businessId: created.id,
          senderPhone: sender,
          direction: 'out',
          messageType: 'text',
          body: r.text || '',
          mediaUrl: null,
          receiptNumber: null,
        });
      }
      return replies;
    }

    // Unknown sender, not a greeting: still log IN/OUT (businessId null) so
    // the attempt is visible in chat history instead of silently dropped.
    const welcomeText = `👋 Welcome to *${config.platformName}*!\nSend *START* to create your free business receipt account in 1 minute (${config.freeMonthlyLimit} free PNG receipts/month, default *₦ NGN*).`;
    await db.logChatMessage({
      businessId: null,
      senderPhone: sender,
      direction: 'in',
      messageType: msg.imageBuffer ? 'image' : 'text',
      body: text || '[Image]',
      mediaUrl: null,
      receiptNumber: null,
    });
    await db.logChatMessage({
      businessId: null,
      senderPhone: sender,
      direction: 'out',
      messageType: 'text',
      body: welcomeText,
      mediaUrl: null,
      receiptNumber: null,
    });
    return [textReply(sender, welcomeText)];
  }

  const { business, role } = member;
  const isOwner = role === 'owner';

  // Log incoming message
  await db.logChatMessage({
    businessId: business.id,
    senderPhone: sender,
    direction: 'in',
    messageType: msg.imageBuffer ? 'image' : 'text',
    body: text || '[Logo Image Uploaded]',
    mediaUrl: null,
    receiptNumber: null,
  });

  const finalize = async (replies: OutgoingBotReply[]): Promise<OutgoingBotReply[]> => {
    for (const r of replies) {
      await db.logChatMessage({
        businessId: business.id,
        senderPhone: sender,
        direction: 'out',
        messageType: r.type,
        body: r.type === 'image' ? r.caption || '' : r.text || '',
        mediaUrl: r.receipt ? r.receipt.imageUrl : null,
        receiptNumber: r.receipt ? r.receipt.receiptNumber : null,
      });
    }
    return replies;
  };

  // Global cancel command
  if (upper === 'CANCEL' && business.pendingAction.type !== 'none') {
    await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
    return finalize([textReply(sender, 'Okay, cancelled.')]);
  }

  // Finish onboarding first
  if (business.onboardingStep !== 'completed') {
    const replies = await handleOnboarding(db, business, { ...msg, senderPhone: sender });
    return finalize(replies);
  }

  // Handle pending actions (e.g. UPDATE LOGO awaiting photo, or confirming a draft sale)
  if (business.pendingAction.type === 'update_logo' && isOwner) {
    if (msg.imageBuffer && msg.imageBuffer.length > 0) {
      const logoPatch = await buildLogoPatch(business.id, msg.imageBuffer, msg.imageMimeType);
      await db.updateBusiness(business.id, { ...logoPatch, pendingAction: { type: 'none' } });
      return finalize([
        textReply(
          sender,
          `✅ Logo updated for *${business.name}*! Your next receipt will use the new logo.`
        ),
      ]);
    }
    if (upper === 'REMOVE' || upper === 'CLEAR') {
      await db.updateBusiness(business.id, { logoPath: null, pendingAction: { type: 'none' } });
      return finalize([textReply(sender, `Logo cleared. Receipts will use your initials badge.`)]);
    }
    if (!text.toUpperCase().startsWith('UPDATE') && upper !== 'HELP') {
      return finalize([
        textReply(sender, `Send your new logo photo now, or reply *CANCEL* to abort.`),
      ]);
    }
  }

  if (business.pendingAction.type === 'update_name' && isOwner && text) {
    await db.updateBusiness(business.id, { name: text, pendingAction: { type: 'none' } });
    return finalize([textReply(sender, `✅ Business name updated to *${text}*.`)]);
  }

  if (business.pendingAction.type === 'update_currency' && isOwner && text) {
    const resolved = resolveCurrencyInput(text);
    if (!resolved) {
      return finalize([
        textReply(sender, `Please send a valid currency (e.g. \`₦\`, \`$\`, \`£\`, \`€\`, \`GH₵\`, \`USD\`) or *CANCEL*.`),
      ]);
    }
    await db.updateBusiness(business.id, {
      currencyCode: resolved.code,
      currencySymbol: resolved.symbol,
      pendingAction: { type: 'none' },
    });
    return finalize([
      textReply(sender, `✅ Currency updated to *${resolved.code} (${resolved.symbol.trim()})*.`),
    ]);
  }

  if (business.pendingAction.type === 'update_template' && isOwner && text) {
    const choice = resolveTemplateChoice(text);
    if (!choice) {
      return finalize([
        textReply(
          sender,
          `Please reply with *1* (Modern), *2* (Banner), *3* (Booklet), *4* (Thermal)${business.customTemplateBg ? ', or *5* (Custom)' : ''} — or reply *CANCEL*.`
        ),
      ]);
    }
    const replies = await applyTemplateSelection(db, business, sender, choice);
    return finalize(replies);
  }

  if (business.pendingAction.type === 'upload_template' && isOwner) {
    if (msg.imageBuffer && msg.imageBuffer.length > 0) {
      const replies = await processCustomTemplateUpload(
        db,
        business,
        sender,
        msg.imageBuffer,
        msg.imageMimeType
      );
      return finalize(replies);
    }
    if (!upper.startsWith('UPDATE') && !upper.startsWith('CLEAR') && !upper.startsWith('UPLOAD') && upper !== 'HELP') {
      return finalize([
        textReply(sender, `${UPLOAD_TEMPLATE_REMINDER}\n\n_(Reply *CANCEL* to abort.)_`),
      ]);
    }
  }

  if (business.pendingAction.type === 'update_signature' && isOwner) {
    if (msg.imageBuffer && msg.imageBuffer.length > 0) {
      try {
        const processed = processSignatureImage(msg.imageBuffer, msg.imageMimeType);
        await db.updateBusiness(business.id, {
          signatureImage: processed.dataUri,
          signatureText: null,
          pendingAction: { type: 'none' },
        });
        const kb = Math.max(1, Math.round(processed.bytes / 1024));
        return finalize([
          textReply(
            sender,
            `✅ Signature photo saved for *${business.name}* (${kb} KB, transparent background)! Your next receipt will display it automatically.`
          ),
        ]);
      } catch (err) {
        return finalize([
          textReply(
            sender,
            `⚠️ Could not process that signature image (${(err as Error).message}). Please send a clear PNG or JPG photo, reply *SIGN Your Name*, or *CANCEL*.`
          ),
        ]);
      }
    }
    if (upper === 'CLEAR' || upper === 'REMOVE') {
      await db.updateBusiness(business.id, {
        signatureImage: null,
        signatureText: null,
        pendingAction: { type: 'none' },
      });
      return finalize([textReply(sender, `✅ Signature cleared for *${business.name}*.`)]);
    }
    if (!upper.startsWith('SIGN ') && !upper.startsWith('UPDATE') && !upper.startsWith('CLEAR') && upper !== 'HELP') {
      return finalize([
        textReply(
          sender,
          `Please send a clear photo of your signature written with a dark pen on plain white paper (or reply *SIGN Your Name* to generate a typed signature, or *CANCEL* to abort).`
        ),
      ]);
    }
  }

  if (business.pendingAction.type === 'confirm_sale') {
    const draft = business.pendingAction.draft;
    if (upper === 'YES' || upper === 'CONFIRM' || upper === 'OK' || upper === 'Y') {
      await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
      const replies = await generateAndDeliverReceipt(
        db,
        sender,
        business,
        draft,
        'Confirmed draft sale',
        msg.whatsappPhoneNumberId
      );
      return finalize(replies);
    }
    if (upper === 'NO' || upper === 'CANCEL' || upper === 'N') {
      await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
      return finalize([textReply(sender, 'Draft discarded. Send the corrected sale whenever ready.')]);
    }

    // While a draft is pending, let the merchant amend customer name/phone
    // (e.g. a follow-up "Customer: Emeka" or "Phone: 0803...").
    const pre = preprocessMultilineOrder(text);
    const inlineNameMatch = text.match(
      /(?:customer\s*name|customer|buyer|client|name)\s*[:\-–—]\s*([A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2})/i
    );
    const amendName =
      pre.customerName ||
      (inlineNameMatch?.[1]
        ? inlineNameMatch[1]
            .trim()
            .toLowerCase()
            .replace(/\b\w/g, (c) => c.toUpperCase())
        : null);
    const amendPhone = pre.customerPhone;

    if (amendName || amendPhone) {
      const amendedDraft: ParsedSale = { ...draft };
      if (amendName) amendedDraft.customerName = amendName;
      if (amendPhone) amendedDraft.customerPhone = amendPhone;
      await db.updateBusiness(business.id, {
        pendingAction: { type: 'confirm_sale', draft: amendedDraft },
      });
      const changes = [
        amendName ? `customer *${amendName}*` : '',
        amendPhone ? `phone *${formatDisplayPhone(amendPhone)}*` : '',
      ]
        .filter(Boolean)
        .join(' and ');
      return finalize([
        textReply(
          sender,
          `✅ Updated ${changes} on the draft.\nReply *YES* to generate the receipt, or *NO* to discard.`
        ),
      ]);
    }

    // Otherwise fall through and parse as a fresh message/command
    await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
  }

  // Commands
  if (upper === 'HELP' || upper === 'MENU' || upper === 'COMMANDS') {
    const quota = await getBusinessQuota(db, business);
    return finalize([textReply(sender, formatHelpMessage(business, quota, isOwner))]);
  }

  if (upper === 'PLAN' || upper === 'STATUS' || upper === 'ACCOUNT' || upper === 'QUOTA') {
    const quota = await getBusinessQuota(db, business);
    const staff = await db.listStaff(business.id);
    const modeBLine =
      quota.plan === 'free'
        ? `Mode B direct-send credits: *${quota.modeBCreditsBalance}*`
        : `Mode B this month: *${quota.modeBUsedThisMonth} / ${quota.modeBMonthlyCap}* (+ *${quota.modeBCreditsBalance}* PAYG credits)`;
    return finalize([
      textReply(
        sender,
        [
          `*${business.name}* — Account Status`,
          `Plan: *${quota.plan.toUpperCase()}*`,
          `Receipts this month: *${quota.monthlyUsed}${quota.monthlyLimit !== null ? ` / ${quota.monthlyLimit}` : ' (Unlimited)'}*`,
          `Receipt credit balance (PAYG): *${quota.receiptCreditsBalance}*`,
          modeBLine,
          `Currency: *${business.currencyCode} (${business.currencySymbol.trim()})*`,
          `Watermark: *${quota.showWatermark ? `ON ("Powered by ${config.platformName}")` : 'OFF (Clean Branded)'}*`,
          `Direct-to-Customer (Mode B): *${business.modeBEnabled ? 'ENABLED' : 'OFF (Mode A — forward manually)'}*`,
          `Staff numbers: *${staff.length}*`,
          quota.plan === 'free'
            ? `\nText *UPGRADE* for Pro or *BUY CREDITS* for PAYG packs.`
            : `\nText *BUY MODEB* if you need extra direct-send credits.`,
        ]
          .filter(Boolean)
          .join('\n')
      ),
    ]);
  }

  if (upper === 'TODAY' || upper === 'SUMMARY') {
    const summary = await db.getSalesSummary(business.id, startOfTodayIso());
    const totalStr = formatMoney(summary.totalAmount, summary.currencySymbol, summary.currencyCode);
    const lines = [
      `📊 *Today's Summary — ${business.name}*`,
      `Receipts: *${summary.count}* · Total: *${totalStr}*`,
    ];
    if (summary.byPaymentMethod.length > 0) {
      lines.push(
        `\n*By payment method:*`,
        ...summary.byPaymentMethod.map(
          (m) => `• ${m.method}: ${m.count} (${formatMoney(m.total, summary.currencySymbol, summary.currencyCode)})`
        )
      );
    }
    if (summary.topItems.length > 0) {
      lines.push(
        `\n*Top items:*`,
        ...summary.topItems.slice(0, 3).map(
          (i) => `• ${i.name} (×${i.quantity}) — ${formatMoney(i.revenue, summary.currencySymbol, summary.currencyCode)}`
        )
      );
    }
    return finalize([textReply(sender, lines.join('\n'))]);
  }

  if (upper === 'WEEK' || upper === 'MONTH') {
    const quota = await getBusinessQuota(db, business);
    if (quota.plan === 'free' && upper === 'MONTH') {
      return finalize([
        textReply(
          sender,
          `🔒 Monthly breakdowns are a *Pro* feature. Text *TODAY* for today's summary or *UPGRADE* to unlock full analytics.`
        ),
      ]);
    }
    const since = upper === 'WEEK' ? startOfWeekIso() : startOfMonthIso();
    const label = upper === 'WEEK' ? 'This Week' : 'This Month';
    const summary = await db.getSalesSummary(business.id, since);
    const totalStr = formatMoney(summary.totalAmount, summary.currencySymbol, summary.currencyCode);
    const lines = [
      `📈 *${label} — ${business.name}*`,
      `Receipts: *${summary.count}* · Total: *${totalStr}*`,
    ];
    if (summary.topItems.length > 0) {
      lines.push(
        `\n*Top items:*`,
        ...summary.topItems.map(
          (i) => `• ${i.name} (×${i.quantity}) — ${formatMoney(i.revenue, summary.currencySymbol, summary.currencyCode)}`
        )
      );
    }
    return finalize([textReply(sender, lines.join('\n'))]);
  }

  // FIND RCP-0001
  const findMatch = text.match(/^FIND\s+(.+)$/i);
  if (findMatch) {
    const query = findMatch[1].trim();
    const found = await db.findReceiptByNumber(business.id, query);
    if (!found) {
      return finalize([
        textReply(sender, `❌ No receipt found matching *${query}* for ${business.name}.`),
      ]);
    }
    const hydrated = await getReceiptPngOrRegenerate(db, found.id);
    if (!hydrated) {
      return finalize([textReply(sender, `Could not load receipt ${found.receiptNumber}.`)]);
    }
    const verifyUrl = getPublicVerifyTokenUrl(found.verifyToken);
    const imageUrl = `${config.publicBaseUrl}/api/receipts/${found.id}/image.png`;
    return finalize([
      {
        to: sender,
        type: 'image',
        caption: `🔎 Found *${found.receiptNumber}* for *${found.customerName}* — *${formatMoney(found.total, found.currencySymbol, found.currencyCode)}*\nVerify: ${verifyUrl}`,
        imageBuffer: hydrated.buffer,
        imageMimeType: 'image/png',
        receipt: {
          id: found.id,
          receiptNumber: found.receiptNumber,
          verifyToken: found.verifyToken,
          verifyUrl,
          imageUrl,
          total: found.total,
          amountPaid: found.amountPaid,
          balanceDue: found.balanceDue,
          paymentStatus: found.paymentStatus,
          currencySymbol: found.currencySymbol,
          currencyCode: found.currencyCode,
          showWatermark: found.showWatermark,
          deliveryMode: found.deliveryMode,
        },
      },
    ]);
  }

  // SET BANK <Bank Name> | <10-digit Account Number> | <Account Name>
  if (upper === 'BANK' || upper === 'SHOW BANK') {
    return finalize([textReply(sender, `🏦 *Bank Transfer Details — ${business.name}*\n${formatBankDetails(business)}`)]);
  }

  const setBankMatch = text.match(/^SET\s+BANK(?:\s+([\s\S]+))?$/i);
  if (setBankMatch) {
    if (!isOwner) {
      return finalize([textReply(sender, `Only the business owner can update bank account details.`)]);
    }
    const rawBank = (setBankMatch[1] || '').trim();
    if (!rawBank) {
      return finalize([
        textReply(
          sender,
          `Use format: *SET BANK <Bank Name> | <10-digit Account Number> | <Account Name>*\nExample: _SET BANK GTBank | 0123456789 | ${business.name}_`
        ),
      ]);
    }
    const parsedBank = parseBankDetailsInput(rawBank);
    if (!parsedBank.ok) {
      return finalize([textReply(sender, parsedBank.error)]);
    }
    const updated = await db.updateBusiness(business.id, {
      bankName: parsedBank.bank.bankName,
      accountNumber: parsedBank.bank.accountNumber,
      accountName: parsedBank.bank.accountName,
    });
    return finalize([
      textReply(
        sender,
        [
          `✅ Bank details saved for *${updated.name}*!`,
          formatBankDetails(updated),
          ``,
          `They will appear automatically on *INVOICE* PNGs.`,
        ].join('\n')
      ),
    ]);
  }

  // WAYBILL <RECEIPT_CODE>
  const waybillMatch = text.match(/^WAYBILL\s+([A-Za-z]{2,10}-\d{1,6}|\d{1,6})$/i);
  if (waybillMatch) {
    const code = waybillMatch[1].trim();
    const found = await db.findReceiptByNumber(business.id, code);
    if (!found) {
      return finalize([
        textReply(sender, `❌ No receipt or invoice found matching *${code}* for ${business.name}.`),
      ]);
    }
    return finalize([textReply(sender, formatWaybillSummary(business, found))]);
  }

  // PAID <RECEIPT_CODE> [optional payment channel]
  const paidCodeMatch = text.match(/^PAID\s+([A-Za-z]{2,10}-\d{1,6})(?:\s+(?:via\s+)?(.+))?$/i);
  if (paidCodeMatch) {
    const code = paidCodeMatch[1].trim();
    const channelRaw = (paidCodeMatch[2] || '').trim();
    const found = await db.findReceiptByNumber(business.id, code);
    if (!found) {
      return finalize([
        textReply(sender, `❌ No invoice or receipt found matching *${code}* for ${business.name}.`),
      ]);
    }

    const paymentMethod = channelRaw
      ? detectPaymentMethod(channelRaw).method
      : found.paymentMethod || 'Transfer';

    const updated = await db.updateReceiptPayment(
      found.id,
      {
        amountPaid: found.total,
        balanceDue: 0,
        paymentStatus: 'PAID',
        paymentMethod,
      },
      business.id
    );
    if (!updated) {
      return finalize([textReply(sender, `Could not update payment status for *${found.receiptNumber}*.`)]);
    }

    const pngBuffer = await renderReceiptPng(updated, business);
    const imagePath = storage.saveReceiptPng(updated.id, pngBuffer);
    await db.updateReceiptImagePath(updated.id, imagePath);

    const quota = await getBusinessQuota(db, business);
    const verifyUrl = getPublicVerifyTokenUrl(updated.verifyToken);
    const imageUrl = `${config.publicBaseUrl}/api/receipts/${updated.id}/image.png`;
    const caption = buildReceiptCaption(business, updated, quota);

    const replies: OutgoingBotReply[] = [
      {
        to: sender,
        type: 'image',
        caption,
        imageBuffer: pngBuffer,
        imageMimeType: 'image/png',
        receipt: {
          id: updated.id,
          receiptNumber: updated.receiptNumber,
          verifyToken: updated.verifyToken,
          verifyUrl,
          imageUrl,
          total: updated.total,
          amountPaid: updated.amountPaid,
          balanceDue: updated.balanceDue,
          paymentStatus: updated.paymentStatus,
          currencySymbol: updated.currencySymbol,
          currencyCode: updated.currencyCode,
          showWatermark: updated.showWatermark,
          deliveryMode: updated.deliveryMode,
        },
      },
    ];
    if (hasLogisticsLineItem(updated.items, updated.deliveryFee)) {
      replies.push(textReply(sender, formatWaybillSummary(business, updated)));
    }
    return finalize(replies);
  }

  // INVOICE <sale details> — generates an UNPAID INVOICE with saved bank details
  const invoiceMatch = text.match(/^INVOICE\s*[:\-–—]?\s+([\s\S]+)$/i);
  if (invoiceMatch) {
    const invoiceBody = invoiceMatch[1].trim();
    const parsedInvoice = await parseSaleMessage(invoiceBody);
    if (parsedInvoice.items.length === 0) {
      return finalize([
        textReply(
          sender,
          [
            `Couldn't read that invoice — please include item names and prices.`,
            `Example: INVOICE Ada Obi 2x Sneakers 25k each, delivery 3k`,
          ].join('\n')
        ),
      ]);
    }
    const replies = await generateAndDeliverReceipt(
      db,
      sender,
      business,
      parsedInvoice,
      text,
      msg.whatsappPhoneNumberId,
      { forceUnpaid: true }
    );
    return finalize(replies);
  }

  // STAFF MANAGEMENT
  if (upper === 'STAFF' || upper === 'LIST STAFF') {
    const staff = await db.listStaff(business.id);
    if (staff.length === 0) {
      return finalize([
        textReply(
          sender,
          `No staff numbers added yet.\nAdd one with: *ADD STAFF 08031234567*`
        ),
      ]);
    }
    return finalize([
      textReply(
        sender,
        [
          `👥 *Staff Accounts — ${business.name}*`,
          ...staff.map((s) => `• ${s.label}: ${formatDisplayPhone(s.phone)}`),
          `\nRemove with: *REMOVE STAFF <phone>*`,
        ].join('\n')
      ),
    ]);
  }

  const addStaffMatch = text.match(/^ADD\s+STAFF\s+(\+?[\d\s-]+)(?:\s+(.+))?$/i);
  if (addStaffMatch) {
    if (!isOwner) {
      return finalize([textReply(sender, `Only the business owner can add staff numbers.`)]);
    }
    const quota = await getBusinessQuota(db, business);
    if (quota.plan === 'free') {
      return finalize([
        textReply(
          sender,
          `🔒 Staff WhatsApp accounts are available on the *Pro* plan.\nText *UPGRADE* to let shop assistants generate receipts under *${business.name}*.`
        ),
      ]);
    }
    const staffPhone = normalizePhone(addStaffMatch[1]);
    const label = (addStaffMatch[2] || 'Staff').trim();
    if (staffPhone.length < 10) {
      return finalize([textReply(sender, `Please enter a valid phone number, e.g. *ADD STAFF 08031234567 Tunde*`)]);
    }
    try {
      await db.addStaff(business.id, staffPhone, label);
      return finalize([
        textReply(
          sender,
          `✅ Added *${label}* (${formatDisplayPhone(staffPhone)})!\nThey can now chat with this bot to issue receipts directly under *${business.name}*.`
        ),
      ]);
    } catch (err) {
      return finalize([textReply(sender, `⚠️ ${(err as Error).message}`)]);
    }
  }

  const removeStaffMatch = text.match(/^REMOVE\s+STAFF\s+(\+?[\d\s-]+)$/i);
  if (removeStaffMatch) {
    if (!isOwner) {
      return finalize([textReply(sender, `Only the business owner can remove staff numbers.`)]);
    }
    const staffPhone = normalizePhone(removeStaffMatch[1]);
    const removed = await db.removeStaff(business.id, staffPhone);
    return finalize([
      textReply(
        sender,
        removed
          ? `✅ Removed staff number ${formatDisplayPhone(staffPhone)}.`
          : `No active staff found for ${formatDisplayPhone(staffPhone)}.`
      ),
    ]);
  }

  // TEMPLATE COMMANDS: UPDATE TEMPLATE, UPLOAD TEMPLATE, CLEAR TEMPLATE
  const updateTemplateMatch = text.match(/^UPDATE\s+TEMPLATE(?:\s+(.+))?$/i);
  if (updateTemplateMatch) {
    if (!isOwner) {
      return finalize([textReply(sender, 'Only the business owner can change the receipt template.')]);
    }
    const arg = (updateTemplateMatch[1] || '').trim();
    if (!arg) {
      await db.updateBusiness(business.id, { pendingAction: { type: 'update_template' } });
      return finalize([textReply(sender, formatTemplateMenu(business))]);
    }
    const choice = resolveTemplateChoice(arg);
    if (!choice) {
      return finalize([
        textReply(
          sender,
          `Unknown template *"${arg}"*.\n\n${formatTemplateMenu(business)}`
        ),
      ]);
    }
    const replies = await applyTemplateSelection(db, business, sender, choice);
    return finalize(replies);
  }

  if (/^UPLOAD\s+TEMPLATE$/i.test(text)) {
    if (!isOwner) {
      return finalize([textReply(sender, 'Only the business owner can upload a custom receipt template.')]);
    }
    const pricing = await getPricingConfig(db);
    const cost = pricing.paygCustomTemplateCreditCost;
    const isPro = isPaidPlan(business);

    if (!isPro && business.receiptCreditsBalance < cost) {
      return finalize([
        textReply(
          sender,
          [
            `🔒 Custom receipt template upload requires *Pro* (0 extra credits) or *${cost} receipt credits* (you currently have *${business.receiptCreditsBalance}*).`,
            ``,
            `Choose an option to unlock custom letterhead templates:`,
            `• *UPGRADE* — ${config.proPlanLabel} (${formatMoney(pricing.proMonthlyPriceNgn, '₦', 'NGN')}/mo, included free)`,
            `• *BUY CREDITS* — Top up PAYG receipt credits`,
          ].join('\n')
        ),
      ]);
    }

    if (msg.imageBuffer && msg.imageBuffer.length > 0) {
      const replies = await processCustomTemplateUpload(
        db,
        business,
        sender,
        msg.imageBuffer,
        msg.imageMimeType
      );
      return finalize(replies);
    }

    await db.updateBusiness(business.id, { pendingAction: { type: 'upload_template' } });
    const billingNote = isPro
      ? `✅ *Pro plan:* 0 extra credits will be deducted.`
      : `💳 *PAYG billing:* Uploading this image will deduct *${cost} receipt credit${cost === 1 ? '' : 's'}* once received (you have *${business.receiptCreditsBalance}*).`;
    return finalize([
      textReply(
        sender,
        `${UPLOAD_TEMPLATE_REMINDER}\n\n${billingNote}\n_(Reply *CANCEL* to abort.)_`
      ),
    ]);
  }

  const clearTemplateMatch = text.match(/^CLEAR\s+TEMPLATE(?:\s+(ALL|BG|REMOVE|DELETE))?$/i);
  if (clearTemplateMatch) {
    if (!isOwner) {
      return finalize([textReply(sender, 'Only the business owner can clear the receipt template.')]);
    }
    const removeBg = Boolean(clearTemplateMatch[1]);
    await db.updateBusiness(business.id, {
      templateKey: 'modern',
      ...(removeBg ? { customTemplateBg: null } : {}),
      pendingAction: { type: 'none' },
    });
    return finalize([
      textReply(
        sender,
        removeBg
          ? `✅ Template reset to *Modern* and saved custom background removed.`
          : `✅ Template reset to *Modern (Clean Card)*.${business.customTemplateBg ? ' Your saved background is still available under *UPDATE TEMPLATE* (reply *CLEAR TEMPLATE ALL* to delete it).' : ''}`
      ),
    ]);
  }

  // SIGNATURE commands: UPDATE SIGNATURE, SIGN <Name>, CLEAR SIGNATURE
  if (upper === 'UPDATE SIGNATURE') {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can update the signature.')]);
    if (msg.imageBuffer && msg.imageBuffer.length > 0) {
      try {
        const processed = processSignatureImage(msg.imageBuffer, msg.imageMimeType);
        await db.updateBusiness(business.id, {
          signatureImage: processed.dataUri,
          signatureText: null,
          pendingAction: { type: 'none' },
        });
        const kb = Math.max(1, Math.round(processed.bytes / 1024));
        return finalize([
          textReply(
            sender,
            `✅ Signature photo saved for *${business.name}* (${kb} KB, transparent background)!`
          ),
        ]);
      } catch (err) {
        return finalize([
          textReply(
            sender,
            `⚠️ Could not process that signature image (${(err as Error).message}). Please send a clear PNG or JPG photo.`
          ),
        ]);
      }
    }
    await db.updateBusiness(business.id, { pendingAction: { type: 'update_signature' } });
    return finalize([
      textReply(
        sender,
        `Please send a clear photo of your signature written with a dark pen on plain white paper (or reply SIGN Your Name to generate a typed signature).`
      ),
    ]);
  }

  const signMatch = text.match(/^SIGN\s+(.+)$/i);
  if (signMatch) {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can set the signature.')]);
    const rawName = signMatch[1].trim();
    const signatureText = rawName.slice(0, 32);
    if (!signatureText) {
      return finalize([textReply(sender, 'Please provide a name after *SIGN*, e.g. *SIGN Ada Obi*.')]);
    }
    await db.updateBusiness(business.id, {
      signatureText,
      signatureImage: null,
      pendingAction: { type: 'none' },
    });
    return finalize([
      textReply(
        sender,
        `✅ Typed script signature set to *"${signatureText}"* for *${business.name}*! Your next receipt will display it above Authorized Signature.`
      ),
    ]);
  }

  if (upper === 'CLEAR SIGNATURE' || upper === 'REMOVE SIGNATURE') {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can clear the signature.')]);
    await db.updateBusiness(business.id, {
      signatureImage: null,
      signatureText: null,
      pendingAction: { type: 'none' },
    });
    return finalize([textReply(sender, `✅ Signature cleared for *${business.name}*.`)]);
  }

  // UPDATE commands
  if (upper === 'UPDATE LOGO') {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can update the logo.')]);
    if (msg.imageBuffer) {
      const logoPatch = await buildLogoPatch(business.id, msg.imageBuffer, msg.imageMimeType);
      await db.updateBusiness(business.id, logoPatch);
      return finalize([textReply(sender, `✅ Logo updated for *${business.name}*!`)]);
    }
    await db.updateBusiness(business.id, { pendingAction: { type: 'update_logo' } });
    return finalize([
      textReply(sender, `Send your new logo photo now, or reply *REMOVE* to clear it (*CANCEL* to abort).`),
    ]);
  }

  if (msg.imageBuffer && !text) {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can update the logo.')]);
    const logoPatch = await buildLogoPatch(business.id, msg.imageBuffer, msg.imageMimeType);
    await db.updateBusiness(business.id, logoPatch);
    return finalize([textReply(sender, `✅ Logo updated for *${business.name}*!`)]);
  }

  const updateNameMatch = text.match(/^UPDATE\s+NAME(?:\s+(.+))?$/i);
  if (updateNameMatch && isOwner) {
    const newName = (updateNameMatch[1] || '').trim();
    if (!newName) {
      await db.updateBusiness(business.id, { pendingAction: { type: 'update_name' } });
      return finalize([textReply(sender, `Send the new business name (*CANCEL* to abort).`)]);
    }
    await db.updateBusiness(business.id, { name: newName });
    return finalize([textReply(sender, `✅ Business name updated to *${newName}*.`)]);
  }

  const updateAddressMatch = text.match(/^UPDATE\s+ADDRESS\s+(.+)$/i);
  if (updateAddressMatch && isOwner) {
    const newAddr = updateAddressMatch[1].trim();
    await db.updateBusiness(business.id, { address: newAddr });
    return finalize([textReply(sender, `✅ Address updated to *${newAddr}*.`)]);
  }

  const updateFooterMatch = text.match(/^UPDATE\s+FOOTER\s+(.+)$/i);
  if (updateFooterMatch && isOwner) {
    const val = updateFooterMatch[1].trim();
    const footerNote = val.toUpperCase() === 'CLEAR' || val.toUpperCase() === 'NONE' ? '' : val;
    await db.updateBusiness(business.id, { footerNote });
    return finalize([
      textReply(
        sender,
        footerNote ? `✅ Footer note updated to: _"${footerNote}"_` : `✅ Footer note cleared.`
      ),
    ]);
  }

  const updateCurrencyMatch = text.match(/^UPDATE\s+CURRENCY(?:\s+(.+))?$/i);
  if (updateCurrencyMatch && isOwner) {
    const input = (updateCurrencyMatch[1] || '').trim();
    if (!input) {
      await db.updateBusiness(business.id, { pendingAction: { type: 'update_currency' } });
      return finalize([
        textReply(sender, `Send your currency code or symbol (e.g. \`₦\`, \`$\`, \`£\`, \`€\`, \`GH₵\`, \`USD\`).`),
      ]);
    }
    const resolved = resolveCurrencyInput(input);
    if (!resolved) {
      return finalize([textReply(sender, `Unrecognized currency. Try \`NGN\`, \`USD\`, \`GBP\`, \`EUR\`, \`GHS\`, or a symbol like \`$\`.`)]);
    }
    await db.updateBusiness(business.id, {
      currencyCode: resolved.code,
      currencySymbol: resolved.symbol,
    });
    return finalize([
      textReply(sender, `✅ Currency updated to *${resolved.code} (${resolved.symbol.trim()})*.`),
    ]);
  }

  const updateColorMatch = text.match(/^UPDATE\s+COLOR\s+(#[0-9a-fA-F]{6})$/i);
  if (updateColorMatch && isOwner) {
    const accentColor = updateColorMatch[1].toUpperCase();
    await db.updateBusiness(business.id, { accentColor });
    return finalize([textReply(sender, `✅ Brand accent color updated to *${accentColor}*.`)]);
  }

  // UPGRADE command (Paystack or Sandbox checkout link using dynamic app_settings pricing)
  if (upper === 'UPGRADE' || upper === 'PRO' || upper === 'BILLING') {
    const [quota, pricing] = await Promise.all([
      getBusinessQuota(db, business),
      getPricingConfig(db),
    ]);
    const catalog = buildBillingCatalog(pricing);
    if (quota.plan === 'pro' || quota.plan === 'enterprise') {
      return finalize([
        textReply(
          sender,
          [
            `✨ *${business.name}* is already on the *${quota.plan.toUpperCase()}* plan — unlimited watermark-free receipts + ${pricing.proModeBMonthlyCap} Mode B sends/mo!`,
            `Mode B used this month: *${quota.modeBUsedThisMonth}/${quota.modeBMonthlyCap}* · Extra Mode B credits: *${quota.modeBCreditsBalance}*`,
            `Need more direct customer sends? Text *BUY MODEB* (${formatMoney(catalog.payg_mode_b_addon.amountNgn, '₦', 'NGN')} for ${catalog.payg_mode_b_addon.modeBCredits} sends).`,
          ].join('\n')
        ),
      ]);
    }

    const payment = await createBillingCheckout(db, business, 'pro_subscription');
    const proPrice = formatMoney(pricing.proMonthlyPriceNgn, '₦', 'NGN');
    const starterPrice = formatMoney(pricing.paygStarterPriceNgn, '₦', 'NGN');
    const growthPrice = formatMoney(pricing.paygGrowthPriceNgn, '₦', 'NGN');
    const modeNote =
      payment.provider === 'sandbox'
        ? `\n_(Sandbox test checkout — click to simulate instant Paystack payment!)_`
        : '';

    return finalize([
      textReply(
        sender,
        [
          `🚀 *Upgrade ${business.name} to ${config.proPlanLabel}*`,
          `Price: *${proPrice}/month*`,
          ``,
          `What unlocks immediately:`,
          `• Unlimited watermark-free Mode A PNG receipts`,
          `• *${pricing.proModeBMonthlyCap}* Mode B direct-to-customer sends/month`,
          `• Staff WhatsApp accounts (\`ADD STAFF\`)`,
          `• Weekly & monthly sales summaries`,
          ``,
          `Or buy Pay-As-You-Go credits (no monthly commitment):`,
          `• *BUY STARTER* — ${catalog.payg_starter.credits} receipts (${starterPrice})`,
          `• *BUY GROWTH* — ${catalog.payg_growth.credits} receipts + ${catalog.payg_growth.modeBCredits} Mode B (${growthPrice})`,
          `• *BUY MODEB* — ${catalog.payg_mode_b_addon.modeBCredits} Mode B sends (${formatMoney(catalog.payg_mode_b_addon.amountNgn, '₦', 'NGN')})`,
          ``,
          `💳 Pay securely for Pro here:\n${payment.checkoutUrl}${modeNote}`,
        ].join('\n')
      ),
    ]);
  }

  // BUY CREDITS menu
  if (upper === 'BUY CREDITS' || upper === 'CREDITS' || upper === 'TOPUP' || upper === 'BUY') {
    const pricing = await getPricingConfig(db);
    const catalog = buildBillingCatalog(pricing);
    return finalize([
      textReply(
        sender,
        [
          `💳 *Pay-As-You-Go Credit Packs — ${business.name}*`,
          `Current balance: *${business.receiptCreditsBalance}* receipt credits · *${business.modeBCreditsBalance}* Mode B credits`,
          ``,
          `• *BUY STARTER* — *${formatMoney(catalog.payg_starter.amountNgn, '₦', 'NGN')}*`,
          `  ${catalog.payg_starter.credits} watermark-free receipt credits${catalog.payg_starter.modeBCredits > 0 ? ` + ${catalog.payg_starter.modeBCredits} Mode B` : ''}`,
          `• *BUY GROWTH* — *${formatMoney(catalog.payg_growth.amountNgn, '₦', 'NGN')}*`,
          `  ${catalog.payg_growth.credits} watermark-free receipt credits + ${catalog.payg_growth.modeBCredits} Mode B sends`,
          `• *BUY MODEB* — *${formatMoney(catalog.payg_mode_b_addon.amountNgn, '₦', 'NGN')}*`,
          `  ${catalog.payg_mode_b_addon.modeBCredits} Mode B direct-to-customer sends`,
          ``,
          `Or text *UPGRADE* for *${config.proPlanLabel}* (*${formatMoney(pricing.proMonthlyPriceNgn, '₦', 'NGN')}/mo*).`,
        ].join('\n')
      ),
    ]);
  }

  // PAYG checkout commands
  if (upper === 'BUY STARTER' || upper === 'BUY GROWTH' || upper === 'BUY MODEB') {
    const purchaseType =
      upper === 'BUY STARTER'
        ? 'payg_starter'
        : upper === 'BUY GROWTH'
        ? 'payg_growth'
        : 'payg_mode_b_addon';
    const pricing = await getPricingConfig(db);
    const item = buildBillingCatalog(pricing)[purchaseType];
    const payment = await createBillingCheckout(db, business, purchaseType);
    const priceStr = formatMoney(item.amountNgn, '₦', 'NGN');
    const modeNote =
      payment.provider === 'sandbox'
        ? `\n_(Sandbox test checkout — click to simulate instant Paystack payment!)_`
        : '';

    const grants: string[] = [];
    if (item.credits > 0) grants.push(`${item.credits} watermark-free receipt credits`);
    if (item.modeBCredits > 0) grants.push(`${item.modeBCredits} Mode B direct-send credits`);

    return finalize([
      textReply(
        sender,
        [
          `🧾 *${item.label}*`,
          `Price: *${priceStr}*`,
          `Includes: *${grants.join(' + ')}*`,
          ``,
          `💳 Pay securely here:\n${payment.checkoutUrl}${modeNote}`,
        ].join('\n')
      ),
    ]);
  }

  // Natural-language sale message parsing!
  const parsed = await parseSaleMessage(text);
  if (parsed.items.length === 0) {
    if (looksLikeSaleMessage(text)) {
      return finalize([textReply(sender, UNPARSEABLE_SALE_HINT)]);
    }

    const quota = await getBusinessQuota(db, business);
    return finalize([textReply(sender, formatHelpMessage(business, quota, isOwner))]);
  }

  // If partially parsed (some segments failed), ask for quick YES confirmation
  if (parsed.confidence === 'medium') {
    await db.updateBusiness(business.id, {
      pendingAction: { type: 'confirm_sale', draft: parsed },
    });
    const subtotal = parsed.items.reduce((s, i) => s + i.lineTotal, 0);
    const total = Math.max(0, subtotal - parsed.discount + parsed.deliveryFee);
    const breakdown = computePaymentBreakdown(total, parsed);
    const money = (n: number) => formatMoney(n, business.currencySymbol, business.currencyCode);
    const stampLabel =
      breakdown.paymentStatus === 'PART_PAID'
        ? 'PART PAYMENT'
        : breakdown.paymentStatus === 'UNPAID'
        ? 'UNPAID'
        : 'PAID';
    return finalize([
      textReply(
        sender,
        [
          `👀 Quick check before I stamp *${stampLabel}*:`,
          `Customer: *${parsed.customerName}*`,
          ...parsed.items.map((i) => `• ${i.quantity}× ${i.name} — ${money(i.lineTotal)}`),
          parsed.deliveryFee > 0 ? `• Delivery: ${money(parsed.deliveryFee)}` : '',
          parsed.discount > 0 ? `• Discount: -${money(parsed.discount)}` : '',
          `Total: *${money(total)}* (${parsed.paymentMethod})`,
          breakdown.paymentStatus === 'PART_PAID'
            ? `Paid: *${money(breakdown.amountPaid)}* · Balance Due: *${money(breakdown.balanceDue)}*`
            : '',
          parsed.notes ? `_${parsed.notes}_` : '',
          ``,
          `Reply *YES* to generate receipt PNG, or *NO* to edit.`,
        ]
          .filter(Boolean)
          .join('\n')
      ),
    ]);
  }

  // High confidence — generate & return branded PNG receipt right away!
  const replies = await generateAndDeliverReceipt(
    db,
    sender,
    business,
    parsed,
    text,
    msg.whatsappPhoneNumberId
  );
  return finalize(replies);
}
