import { z } from 'zod';
import { config } from '../config.js';
import type { ParsedSale, PaymentStatus, ReceiptItem } from '../types.js';
import { normalizePhone } from '../utils/phone.js';
import {
  looksLikePriceToken,
  parseNumberToken,
  roundMoney,
  stripNumberCommas,
  titleCase,
} from './amount.js';
import { AMOUNT_PATTERN, UNPARSEABLE_SALE_HINT } from './constants.js';
import {
  detectPaymentMethod,
  extractCustomerName,
  extractFee,
  extractLogisticsItems,
  extractPaymentBreakdown,
  extractPhone,
  preprocessMultilineOrder,
} from './extractors.js';

export { parseNumberToken } from './amount.js';
export { UNPARSEABLE_SALE_HINT } from './constants.js';

/**
 * Parses a single item segment, distinguishing unit vs. total pricing:
 *   - "2x sneakers at 25k each" / "2 sneakers @ 25k" -> qty 2, unit 25000, lineTotal 50000
 *   - "2 sneakers 50k total" / "2 sneakers for 50k"  -> qty 2, unit 25000, lineTotal 50000
 */
function parseSingleItemSegment(rawSegment: string): ReceiptItem | null {
  let seg = rawSegment
    .replace(/^[\s,;•\-–—]+|[\s,;•\-–—.]+$/g, '')
    .replace(/^(?:sold|bought|paid\s+for|item[:\s]*|abeg\s+)\s*/i, '')
    .trim();

  if (!seg) return null;

  // Remove payment-channel / confirmation filler left attached to an item after
  // channel extraction (e.g. "Game console 78k Transfer" -> "Game console 78k").
  seg = seg
    .replace(
      /\b(?:transfer|trf|nibss|opay|o[\s-]?pay|palmpay|palm[\s-]?pay|moniepoint|monie[\s-]?point|kuda|paystack|flutterwave|monnify|ussd|pos|card|cash|confirmed|payment|paid)\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();

  if (!seg) return null;

  // Extract leading quantity if present
  let quantity = 1;
  let rest = seg;
  const qtyMatch = rest.match(
    /^(\d+(?:\.\d+)?)\s*(?:x|×|pcs?|pieces?|pairs?|packs?|units?|bottles?|boxes?)?\s+(?:of\s+)?(.+)$/i
  );
  if (qtyMatch) {
    const q = parseFloat(qtyMatch[1]);
    if (Number.isFinite(q) && q > 0 && q < 10000) {
      quantity = q;
      rest = qtyMatch[2].trim();
    }
  }

  let rawAmount = NaN;
  let isTotalHint = false;
  let itemName = rest;

  // Explicit separator ("at", "@", "=", "for", "price", ":", "-") before amount
  const explicitMatch = rest.match(
    new RegExp(
      `^(.+?)\\s+(at|@|=|for|price|:|[-–—])\\s*(${AMOUNT_PATTERN})(?:\\s*(each|ea|per\\s+(?:unit|pc|piece|pair|pack|item)|total|all))?$`,
      'i'
    )
  );

  if (explicitMatch) {
    itemName = explicitMatch[1].trim();
    const separator = explicitMatch[2].toLowerCase();
    rawAmount = parseNumberToken(explicitMatch[3]);
    const qualifier = (explicitMatch[4] || '').toLowerCase();

    const explicitlyEach = qualifier === 'each' || qualifier === 'ea' || qualifier.startsWith('per');
    const explicitlyTotal = qualifier === 'total' || qualifier === 'all';
    // "2 sneakers for 50k" treats 50k as line total unless user explicitly writes "each"
    isTotalHint = explicitlyTotal || (separator === 'for' && quantity > 1 && !explicitlyEach);
  } else {
    // Trailing amount without separator, e.g. "Socks 3,000" or "2 sneakers 50k total"
    const trailingMatch = rest.match(
      new RegExp(
        `^(.+?)\\s+(${AMOUNT_PATTERN})(?:\\s*(each|ea|per\\s+(?:unit|pc|piece|pair|pack|item)|total|all))?$`,
        'i'
      )
    );
    if (trailingMatch) {
      const candidateName = trailingMatch[1].trim();
      const candidatePrice = parseNumberToken(trailingMatch[2]);
      if (
        looksLikePriceToken(trailingMatch[0], trailingMatch[2], candidatePrice) &&
        candidateName.length >= 2
      ) {
        itemName = candidateName;
        rawAmount = candidatePrice;
        const qualifier = (trailingMatch[3] || '').toLowerCase();
        isTotalHint = qualifier === 'total' || qualifier === 'all';
      }
    }
  }

  itemName = itemName.replace(/\s+(?:each|ea|of)$/i, '').replace(/[,;:\-–—]+$/g, '').trim();
  if (!itemName || !Number.isFinite(rawAmount) || rawAmount <= 0) {
    return null;
  }

  const unitPrice = roundMoney(isTotalHint ? rawAmount / quantity : rawAmount);
  const lineTotal = roundMoney(isTotalHint ? rawAmount : unitPrice * quantity);

  return {
    name: titleCase(itemName),
    quantity,
    unitPrice,
    lineTotal,
  };
}

/**
 * Computes consistent `amountPaid`, `balanceDue`, and `paymentStatus` values
 * for a receipt from its grand total and parsed deposit/balance hints.
 */
export function computePaymentBreakdown(
  total: number,
  sale: Pick<ParsedSale, 'amountPaid' | 'balanceDue' | 'isUnpaidHint'>
): { amountPaid: number; balanceDue: number; paymentStatus: PaymentStatus } {
  const safeTotal = Math.max(0, roundMoney(total));

  if (sale.amountPaid !== null) {
    const paid = Math.max(0, roundMoney(sale.amountPaid));
    if (paid === 0) {
      return {
        amountPaid: 0,
        balanceDue: safeTotal,
        paymentStatus: safeTotal > 0 ? 'UNPAID' : 'PAID',
      };
    }
    if (paid < safeTotal) {
      return {
        amountPaid: paid,
        balanceDue: roundMoney(safeTotal - paid),
        paymentStatus: 'PART_PAID',
      };
    }
    // Overpayment or exact payment counts as fully settled
    return {
      amountPaid: safeTotal,
      balanceDue: 0,
      paymentStatus: 'PAID',
    };
  }

  if (sale.balanceDue !== null) {
    const bal = Math.max(0, roundMoney(sale.balanceDue));
    if (bal === 0) {
      return { amountPaid: safeTotal, balanceDue: 0, paymentStatus: 'PAID' };
    }
    if (bal < safeTotal) {
      return {
        amountPaid: roundMoney(safeTotal - bal),
        balanceDue: bal,
        paymentStatus: 'PART_PAID',
      };
    }
    return {
      amountPaid: 0,
      balanceDue: safeTotal,
      paymentStatus: safeTotal > 0 ? 'UNPAID' : 'PAID',
    };
  }

  if (sale.isUnpaidHint) {
    return {
      amountPaid: 0,
      balanceDue: safeTotal,
      paymentStatus: safeTotal > 0 ? 'UNPAID' : 'PAID',
    };
  }

  return {
    amountPaid: safeTotal,
    balanceDue: 0,
    paymentStatus: 'PAID',
  };
}

/**
 * Zero-cost, 100% deterministic parser tailored for Nigerian MSME WhatsApp messages,
 * Pidgin phrasing, shorthand amounts (`25k`, `3.5k`, `1.2m`), fintech channels,
 * logistics auto-items, deposits/part-payments, and multi-line pasted orders.
 */
export function parseSaleMessageDeterministic(rawMessage: string): ParsedSale {
  const prep = preprocessMultilineOrder(rawMessage);
  let working = prep.text;

  // Strip opening payment confirmations like "Paid!", "Sale:", "Confirmed -", "Done!"
  // (Keep "Paid 50k" intact by requiring non-numeric terminator after "paid")
  working = working
    .replace(
      /^(?:payment\s+(?:confirmed|received)|confirmed|sale|new\s+sale|receipt|sold|done|settled|paid(?=\s*(?:[!:.–—,-]|$|[A-Za-z])))\s*[!:.–—,-]*\s*/i,
      ''
    )
    .trim();

  // Remove trailing "confirmed" / "paid" / "thank you"
  working = working
    .replace(/[\s,.!]*(?:payment\s+confirmed|confirmed|paid\s+in\s+full|paid|received|thanks?|thank\s+you)[\s,.!]*$/i, '')
    .trim();

  // 1. Phone extraction (prefer explicit multi-line Phone: label if found)
  const phoneRes = extractPhone(working);
  const customerPhone = prep.customerPhone ?? phoneRes.phone;
  working = phoneRes.stripped.trim();

  // 2. Deposit / part-payment / balance extraction (before payment channel strips "paid")
  const breakdownRes = extractPaymentBreakdown(working);
  working = breakdownRes.stripped.trim();

  // 3. Payment channel detection (defaults to Transfer)
  const methodRes = detectPaymentMethod(working);
  working = methodRes.stripped.trim();

  // 4. Nigerian logistics auto-items (delivery, dispatch, waybill, rider, gig, park)
  const logisticsRes = extractLogisticsItems(working);
  working = logisticsRes.stripped.trim();

  // 5. Generic non-NG shipping/logistics fee (preserved for Phase 1 compatibility)
  const deliveryRes = extractFee(working, ['shipping', 'logistics']);
  working = deliveryRes.stripped.trim();

  // 6. Discount
  const discountRes = extractFee(working, ['discount', 'less', 'promo', 'off']);
  working = discountRes.stripped.trim();

  // Cleanup stray punctuation left by stripped sections
  working = working
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s*\.\s*\.+/g, '. ')
    .replace(/^[\s,.;:\-–—]+|[\s,.;:\-–—]+$/g, '')
    .trim();

  // 7. Customer name (prefer explicit multi-line Name:/Customer: label if found)
  const customerRes = prep.customerName
    ? { customerName: prep.customerName, stripped: working }
    : extractCustomerName(working);
  const itemsText = customerRes.stripped
    .replace(/^[\s,.;:\-–—]+|[\s,.;:\-–—]+$/g, '')
    .trim();

  let normalizedItemsText = stripNumberCommas(itemsText);

  // Split items that were written without a separating comma but introduce a
  // new quantity marker, e.g. "2x Sneakers @ 2k each 1x Socks 1.9k"
  // -> "2x Sneakers @ 2k each" + "1x Socks 1.9k".
  normalizedItemsText = normalizedItemsText.replace(
    /\s+(?=\d+(?:\.\d+)?\s*(?:x|×|pcs?|pieces?|pairs?|packs?|units?|bottles?|boxes?)\s+[A-Za-z])/gi,
    ', '
  );

  const segments = normalizedItemsText
    .split(/\s*(?:,|;|\+|\band\b|&|\.\s+(?=\d|[A-Za-z]))\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(?:paid|confirmed|received|delivered|done|via|by|with|in\s+full)$/i.test(s));

  const items: ReceiptItem[] = [];
  const failedSegments: string[] = [];

  for (const seg of segments) {
    const parsed = parseSingleItemSegment(seg);
    if (parsed) {
      items.push(parsed);
    } else if (seg.length > 2) {
      failedSegments.push(seg);
    }
  }

  // Append auto-detected logistics/delivery items (1x each)
  items.push(...logisticsRes.items);

  const missingFields: string[] = [];
  if (items.length === 0) {
    missingFields.push('items with prices (e.g. 2x Sneakers at 25k each)');
  }

  const confidence: ParsedSale['confidence'] =
    items.length > 0 && failedSegments.length === 0
      ? 'high'
      : items.length > 0
      ? 'medium'
      : 'low';

  return {
    customerName: customerRes.customerName || 'Walk-in Customer',
    customerPhone,
    items,
    discount: discountRes.amount,
    deliveryFee: deliveryRes.amount,
    paymentMethod: methodRes.method,
    amountPaid: breakdownRes.amountPaid,
    balanceDue: breakdownRes.balanceDue,
    isUnpaidHint: breakdownRes.isUnpaidHint,
    confidence,
    missingFields,
    notes: failedSegments.length > 0 ? `Could not parse: ${failedSegments.join(', ')}` : undefined,
  };
}

const aiSaleSchema = z.object({
  customerName: z.string().default('Walk-in Customer'),
  customerPhone: z.string().nullable().default(null),
  items: z.array(
    z.object({
      name: z.string(),
      quantity: z.number().positive(),
      unitPrice: z.number().positive(),
    })
  ),
  discount: z.number().min(0).default(0),
  deliveryFee: z.number().min(0).default(0),
  paymentMethod: z.string().default('Transfer'),
  amountPaid: z.number().min(0).nullable().default(null),
  balanceDue: z.number().min(0).nullable().default(null),
});

/**
 * Main parser entry point.
 * OpenAI is DISABLED by default whenever `OPENAI_API_KEY` is blank/unset:
 * zero network calls are attempted and zero errors are logged.
 */
export async function parseSaleMessage(rawMessage: string): Promise<ParsedSale> {
  const deterministic = parseSaleMessageDeterministic(rawMessage);
  const apiKey = (config.openai.apiKey || '').trim();
  if (deterministic.confidence === 'high' || !apiKey) {
    return deterministic;
  }

  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: config.openai.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Extract a sales receipt from a short WhatsApp message. Return JSON with keys: customerName (string), customerPhone (string|null), items (array of {name, quantity, unitPrice}), discount (number), deliveryFee (number), paymentMethod (string), amountPaid (number|null), balanceDue (number|null). Convert "25k" to 25000 and "1.2m" to 1200000. Only include items with clear prices.',
          },
          { role: 'user', content: rawMessage },
        ],
      }),
    });

    if (!resp.ok) return deterministic;
    const data = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content;
    if (!content) return deterministic;

    const parsed = aiSaleSchema.safeParse(JSON.parse(content));
    if (!parsed.success || parsed.data.items.length === 0) return deterministic;

    const items: ReceiptItem[] = parsed.data.items.map((i) => ({
      name: titleCase(i.name),
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      lineTotal: roundMoney(i.quantity * i.unitPrice),
    }));

    return {
      customerName: parsed.data.customerName || 'Walk-in Customer',
      customerPhone: parsed.data.customerPhone ? normalizePhone(parsed.data.customerPhone) : null,
      items,
      discount: parsed.data.discount,
      deliveryFee: parsed.data.deliveryFee,
      paymentMethod: parsed.data.paymentMethod || 'Transfer',
      amountPaid: parsed.data.amountPaid,
      balanceDue: parsed.data.balanceDue,
      confidence: 'high',
      missingFields: [],
    };
  } catch {
    return deterministic;
  }
}

export function looksLikeSaleMessage(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) return false;
  if (/\d/.test(lower)) {
    if (
      /(bought|sold|paid|confirmed|order|item|transfer|opay|palmpay|moniepoint|kuda|usdt|cash|pos|card|deposit|balance|bal|delivery|waybill|dispatch|rider|gig|park|@|at\s+\d|\d+\s*[x×]|\d+(?:\.\d+)?[km]\b|[₦$£€])/i.test(
        lower
      )
    ) {
      return true;
    }
  }
  return /(bought|sold|purchased|paid\s+for)/i.test(lower);
}
