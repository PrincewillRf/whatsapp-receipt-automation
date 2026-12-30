import { config } from '../config.js';
import type { DatabaseRepository } from '../db/repository.js';
import type {
  Business,
  BusinessQuota,
  IncomingBotMessage,
  OutgoingBotReply,
  ParsedSale,
  Receipt,
} from '../types.js';
import { formatMoney, resolveCurrencyInput } from '../utils/currency.js';
import { formatDisplayPhone, normalizePhone } from '../utils/phone.js';
import { createUpgradeCheckout } from './billing.js';
import { looksLikeSaleMessage, parseSaleMessage } from './parser.js';
import { renderReceiptPng } from './receiptRenderer.js';
import { storage } from './storage.js';
import { sendModeBTemplateReceipt } from './whatsapp.js';

function startOfTodayIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

function startOfWeekIso(): string {
  const now = new Date();
  const day = now.getUTCDay();
  const diff = now.getUTCDate() - day + (day === 0 ? -6 : 1);
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), diff)).toISOString();
}

function startOfMonthIso(): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

export async function getBusinessQuota(
  db: DatabaseRepository,
  business: Business
): Promise<BusinessQuota> {
  const isPaid = business.plan === 'pro' || business.plan === 'enterprise';
  const monthlyUsed = await db.countReceiptsSince(business.id, startOfMonthIso());
  const monthlyLimit =
    business.customMonthlyLimit !== null
      ? business.customMonthlyLimit
      : isPaid
      ? null
      : config.freeMonthlyLimit;
  const remaining = monthlyLimit === null ? null : Math.max(0, monthlyLimit - monthlyUsed);
  const showWatermark =
    business.showWatermarkOverride !== null ? business.showWatermarkOverride : !isPaid;
  const canGenerate = monthlyLimit === null ? true : monthlyUsed < monthlyLimit;

  return {
    plan: business.plan,
    monthlyUsed,
    monthlyLimit,
    remaining,
    showWatermark,
    canGenerate,
  };
}

function textReply(to: string, text: string): OutgoingBotReply {
  return { to, type: 'text', text };
}

function formatHelpMessage(business: Business, quota: BusinessQuota, isOwner: boolean): string {
  const limitLine =
    quota.monthlyLimit === null
      ? `Unlimited receipts (${quota.monthlyUsed} used this month)`
      : `${quota.monthlyUsed}/${quota.monthlyLimit} receipts used this month`;

  const lines = [
    `*${business.name || config.platformName} — Commands*`,
    `Plan: *${business.plan.toUpperCase()}* · ${limitLine}`,
    `Currency: *${business.currencyCode} (${business.currencySymbol.trim()})*`,
    ``,
    `🧾 *Generate a receipt:* just text the sale naturally!`,
    `Example: _"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."_`,
    ``,
    `📌 *Quick commands:*`,
    `• *TODAY* / *SUMMARY* — Today's sales total`,
    `• *WEEK* / *MONTH* — Period sales summary`,
    `• *FIND ${business.receiptPrefix}-0001* — Re-send any past receipt`,
    `• *PLAN* — View quota & watermark status`,
  ];

  if (isOwner) {
    lines.push(
      `• *UPDATE LOGO* — Change your receipt logo`,
      `• *UPDATE NAME New Name* — Rename business`,
      `• *UPDATE ADDRESS ...* — Update address / phone`,
      `• *UPDATE CURRENCY $* — Set currency (₦, $, £, €, GH₵, etc.)`,
      `• *UPDATE FOOTER ...* — Set receipt footer note`,
      `• *UPDATE COLOR #0F766E* — Brand accent color`,
      `• *ADD STAFF 0803...* — Let a shop assistant issue receipts`,
      `• *STAFF* / *REMOVE STAFF 0803...*`,
      `• *UPGRADE* — Unlock unlimited receipts & remove watermark`
    );
  }

  return lines.join('\n');
}

function buildReceiptCaption(
  business: Business,
  receipt: Receipt,
  quota: BusinessQuota,
  customerDeliveryDetail?: string
): string {
  const totalStr = formatMoney(receipt.total, receipt.currencySymbol, receipt.currencyCode);
  const verifyUrl = `${config.publicBaseUrl}/verify/${receipt.verifyToken}`;
  const lines = [
    `✅ *${receipt.receiptNumber}* issued for *${receipt.customerName}* — *${totalStr}* (${receipt.paymentMethod})`,
    `Verify: ${verifyUrl}`,
  ];

  if (customerDeliveryDetail) {
    lines.push(`📨 ${customerDeliveryDetail}`);
  } else {
    lines.push(`↪️ Forward this PNG receipt straight to your customer.`);
  }

  if (quota.monthlyLimit !== null) {
    lines.push(
      `_${quota.remaining} free receipt${quota.remaining === 1 ? '' : 's'} left this month. Text *UPGRADE* to remove watermark & go unlimited._`
    );
  }
  return lines.join('\n');
}

async function generateAndDeliverReceipt(
  db: DatabaseRepository,
  senderPhone: string,
  business: Business,
  sale: ParsedSale,
  rawMessage: string
): Promise<OutgoingBotReply[]> {
  const quota = await getBusinessQuota(db, business);

  if (!quota.canGenerate) {
    const payment = await createUpgradeCheckout(db, business, 'pro');
    const priceStr = formatMoney(config.proMonthlyPriceNgn, '₦', 'NGN');
    return [
      textReply(
        senderPhone,
        [
          `🚫 You've reached your *${quota.monthlyLimit} receipts/month* Free plan limit (${quota.monthlyUsed}/${quota.monthlyLimit} used).`,
          ``,
          `Upgrade to *${config.proPlanLabel}* (${priceStr}/month) for:`,
          `• Unlimited branded PNG receipts`,
          `• *No* "Powered by ${config.platformName}" watermark`,
          `• Staff WhatsApp accounts`,
          `• Weekly & monthly sales summaries`,
          ``,
          `👉 Upgrade instantly here:\n${payment.checkoutUrl}`,
        ].join('\n')
      ),
    ];
  }

  const subtotal =
    Math.round(sale.items.reduce((sum, item) => sum + item.lineTotal, 0) * 100) / 100;
  const discount = Math.max(0, sale.discount || 0);
  const deliveryFee = Math.max(0, sale.deliveryFee || 0);
  const total = Math.max(0, Math.round((subtotal - discount + deliveryFee) * 100) / 100);

  const shouldTryModeB = Boolean(business.modeBEnabled && sale.customerPhone);
  const deliveryMode: 'mode_a' | 'mode_b' = shouldTryModeB ? 'mode_b' : 'mode_a';

  const receipt = await db.createReceipt({
    businessId: business.id,
    createdByPhone: senderPhone,
    customerName: sale.customerName || 'Walk-in Customer',
    customerPhone: sale.customerPhone,
    items: sale.items,
    subtotal,
    discount,
    deliveryFee,
    total,
    paymentMethod: sale.paymentMethod || 'Transfer',
    currencyCode: business.currencyCode,
    currencySymbol: business.currencySymbol,
    rawMessage,
    deliveryMode,
    showWatermark: quota.showWatermark,
  });

  const pngBuffer = await renderReceiptPng(receipt, business);
  const imagePath = storage.saveReceiptPng(receipt.id, pngBuffer);
  await db.updateReceiptImagePath(receipt.id, imagePath);

  let customerDelivery: OutgoingBotReply['customerDelivery'];
  if (shouldTryModeB && sale.customerPhone) {
    const modeBRes = await sendModeBTemplateReceipt(
      sale.customerPhone,
      business,
      receipt,
      pngBuffer
    );
    customerDelivery = { to: sale.customerPhone, ...modeBRes };
  }

  const updatedQuota = await getBusinessQuota(db, business);
  const verifyUrl = `${config.publicBaseUrl}/verify/${receipt.verifyToken}`;
  const imageUrl = `${config.publicBaseUrl}/api/receipts/${receipt.id}/image.png`;
  const caption = buildReceiptCaption(
    business,
    receipt,
    updatedQuota,
    customerDelivery?.status !== 'skipped' ? customerDelivery?.detail : undefined
  );

  return [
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
        currencySymbol: receipt.currencySymbol,
        currencyCode: receipt.currencyCode,
        showWatermark: receipt.showWatermark,
        deliveryMode: receipt.deliveryMode,
      },
      customerDelivery,
    },
  ];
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
      let logoPath = business.logoPath;
      if (msg.imageBuffer && msg.imageBuffer.length > 0) {
        logoPath = storage.saveLogo(business.id, msg.imageBuffer, msg.imageMimeType);
      } else if (upper !== 'SKIP') {
        return [
          textReply(
            sender,
            `Please send a *logo photo* (PNG/JPG) or reply *SKIP* to continue with a monogram badge.`
          ),
        ];
      }

      await db.updateBusiness(business.id, { logoPath, onboardingStep: 'currency' });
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
      const updated = await db.updateBusiness(business.id, {
        footerNote,
        onboardingStep: 'completed',
        pendingAction: { type: 'none' },
      });

      return [
        textReply(
          sender,
          [
            `🎉 *${updated.name} is ready!*`,
            ``,
            `Currency: *${updated.currencyCode} (${updated.currencySymbol.trim()})*`,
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

    return [
      textReply(
        sender,
        `👋 Welcome to *${config.platformName}*!\nSend *START* to create your free business receipt account in 1 minute (${config.freeMonthlyLimit} free PNG receipts/month, default *₦ NGN*).`
      ),
    ];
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
      const logoPath = storage.saveLogo(business.id, msg.imageBuffer, msg.imageMimeType);
      await db.updateBusiness(business.id, { logoPath, pendingAction: { type: 'none' } });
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

  if (business.pendingAction.type === 'confirm_sale') {
    const draft = business.pendingAction.draft;
    if (upper === 'YES' || upper === 'CONFIRM' || upper === 'OK' || upper === 'Y') {
      await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
      const replies = await generateAndDeliverReceipt(db, sender, business, draft, 'Confirmed draft sale');
      return finalize(replies);
    }
    if (upper === 'NO' || upper === 'CANCEL' || upper === 'N') {
      await db.updateBusiness(business.id, { pendingAction: { type: 'none' } });
      return finalize([textReply(sender, 'Draft discarded. Send the corrected sale whenever ready.')]);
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
    return finalize([
      textReply(
        sender,
        [
          `*${business.name}* — Account Status`,
          `Plan: *${quota.plan.toUpperCase()}*`,
          `Receipts this month: *${quota.monthlyUsed}${quota.monthlyLimit !== null ? ` / ${quota.monthlyLimit}` : ' (Unlimited)'}*`,
          `Currency: *${business.currencyCode} (${business.currencySymbol.trim()})*`,
          `Watermark: *${quota.showWatermark ? `ON ("Powered by ${config.platformName}")` : 'OFF (Clean Branded)'}*`,
          `Direct-to-Customer (Mode B): *${business.modeBEnabled ? 'ENABLED' : 'OFF (Mode A — forward manually)'}*`,
          `Staff numbers: *${staff.length}*`,
          quota.plan === 'free' ? `\nText *UPGRADE* to go unlimited & remove watermark.` : '',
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
    const verifyUrl = `${config.publicBaseUrl}/verify/${found.verifyToken}`;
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
          currencySymbol: found.currencySymbol,
          currencyCode: found.currencyCode,
          showWatermark: found.showWatermark,
          deliveryMode: found.deliveryMode,
        },
      },
    ]);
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

  // UPDATE commands
  if (upper === 'UPDATE LOGO') {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can update the logo.')]);
    if (msg.imageBuffer) {
      const logoPath = storage.saveLogo(business.id, msg.imageBuffer, msg.imageMimeType);
      await db.updateBusiness(business.id, { logoPath });
      return finalize([textReply(sender, `✅ Logo updated for *${business.name}*!`)]);
    }
    await db.updateBusiness(business.id, { pendingAction: { type: 'update_logo' } });
    return finalize([
      textReply(sender, `Send your new logo photo now, or reply *REMOVE* to clear it (*CANCEL* to abort).`),
    ]);
  }

  if (msg.imageBuffer && !text) {
    if (!isOwner) return finalize([textReply(sender, 'Only the business owner can update the logo.')]);
    const logoPath = storage.saveLogo(business.id, msg.imageBuffer, msg.imageMimeType);
    await db.updateBusiness(business.id, { logoPath });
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

  // UPGRADE command (Paystack or Sandbox checkout link)
  if (upper === 'UPGRADE' || upper === 'PRO' || upper === 'BILLING') {
    const quota = await getBusinessQuota(db, business);
    if (quota.plan === 'pro' || quota.plan === 'enterprise') {
      return finalize([
        textReply(
          sender,
          `✨ *${business.name}* is already on the *${quota.plan.toUpperCase()}* plan — unlimited receipts with no watermark!`
        ),
      ]);
    }

    const payment = await createUpgradeCheckout(db, business, 'pro');
    const priceStr = formatMoney(config.proMonthlyPriceNgn, '₦', 'NGN');
    const modeNote =
      payment.provider === 'sandbox'
        ? `\n_(Sandbox test checkout — click to simulate instant Paystack upgrade!)_`
        : '';

    return finalize([
      textReply(
        sender,
        [
          `🚀 *Upgrade ${business.name} to ${config.proPlanLabel}*`,
          `Price: *${priceStr}/month*`,
          ``,
          `What unlocks immediately:`,
          `• Unlimited branded PNG receipts`,
          `• Remove *"Powered by ${config.platformName}"* watermark`,
          `• Staff WhatsApp accounts (\`ADD STAFF\`)`,
          `• Weekly & monthly sales summaries`,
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
      return finalize([
        textReply(
          sender,
          [
            `Almost got that! I couldn't find clear *item prices* in your message.`,
            ``,
            `Try writing it like:`,
            `_"Paid! Ada Obi bought 2x Sneakers at 25,000 each and 1x Socks at 3,000. Transfer confirmed."_`,
            ``,
            `Or short format:`,
            `_"Ada - 2 sneakers @ 25k, 1 socks 3k, delivery 2000, cash"_`,
          ].join('\n')
        ),
      ]);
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
    const money = (n: number) => formatMoney(n, business.currencySymbol, business.currencyCode);
    return finalize([
      textReply(
        sender,
        [
          `👀 Quick check before I stamp *PAID*:`,
          `Customer: *${parsed.customerName}*`,
          ...parsed.items.map((i) => `• ${i.quantity}× ${i.name} — ${money(i.lineTotal)}`),
          parsed.deliveryFee > 0 ? `• Delivery: ${money(parsed.deliveryFee)}` : '',
          parsed.discount > 0 ? `• Discount: -${money(parsed.discount)}` : '',
          `Total: *${money(total)}* (${parsed.paymentMethod})`,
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
  const replies = await generateAndDeliverReceipt(db, sender, business, parsed, text);
  return finalize(replies);
}
