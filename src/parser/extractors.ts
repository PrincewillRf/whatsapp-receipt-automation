import type { ReceiptItem } from '../types.js';
import { normalizePhone } from '../utils/phone.js';
import { looksLikePriceToken, parseNumberToken, roundMoney, titleCase } from './amount.js';
import {
  AMOUNT_PATTERN,
  LOGISTICS_ITEM_PATTERNS,
  PAYMENT_CHANNEL_PATTERNS,
} from './constants.js';

export interface PreprocessedPaste {
  text: string;
  customerName: string | null;
  customerPhone: string | null;
}

/**
 * Cleans multi-line pasted WhatsApp orders by extracting explicit labels
 * (`Name:`, `Customer:`, `Phone:`), stripping structural labels (`Item:`, `Order:`),
 * normalizing `Delivery: <amount>` so the logistics auto-item rule catches it,
 * and dropping non-item address/subtotal/total summary lines.
 */
export function preprocessMultilineOrder(rawMessage: string): PreprocessedPaste {
  const rawLines = rawMessage
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^[•*\-–—\u2022]+\s*/, '').trim())
    .filter(Boolean);

  let customerName: string | null = null;
  let customerPhone: string | null = null;
  const keptLines: string[] = [];

  for (const line of rawLines) {
    // Name / Customer / Buyer / Client line
    const nameMatch = line.match(/^(?:customer\s*name|customer|name|buyer|client)\s*[:\-]\s*(.+)$/i);
    if (nameMatch) {
      const value = nameMatch[1].trim();
      if (value && !/^\d+$/.test(value)) {
        customerName = titleCase(value);
      }
      continue;
    }

    // Phone / Tel / WhatsApp / WA line
    const phoneMatch = line.match(/^(?:customer\s*)?(?:phone|tel|telephone|whatsapp|wa|mobile|contact|number)\s*[:\-]\s*(.+)$/i);
    if (phoneMatch) {
      const normalized = normalizePhone(phoneMatch[1]);
      if (normalized.length >= 10 && normalized.length <= 15) {
        customerPhone = normalized;
      }
      continue;
    }

    // Address / Location lines should not pollute line-item parsing
    if (/^(?:delivery\s+address|shipping\s+address|address|location)\s*[:\-]/i.test(line)) {
      continue;
    }

    // Delivery: <amount> stays normalized as "Delivery <amount>" for auto-item extraction;
    // Delivery: <address text without amount> is stripped cleanly.
    const deliveryLabelMatch = line.match(/^delivery(?:\s+fee)?\s*[:\-]\s*(.+)$/i);
    if (deliveryLabelMatch) {
      const value = deliveryLabelMatch[1].trim();
      const amountOnly = value.match(new RegExp(`^(${AMOUNT_PATTERN})\\b`, 'i'));
      if (amountOnly) {
        const parsed = parseNumberToken(amountOnly[1]);
        if (Number.isFinite(parsed) && parsed > 0 && looksLikePriceToken(value, amountOnly[1], parsed)) {
          keptLines.push(`Delivery ${amountOnly[1]}`);
          continue;
        }
      }
      // Otherwise treat as a delivery address/note and skip it
      continue;
    }

    // Drop standalone summary lines like "Total: ₦56,500" or "Subtotal: 50k"
    if (/^(?:grand\s+total|total|sub[\s-]?total|amount\s+due)\s*[:\-=]\s*/i.test(line)) {
      continue;
    }

    // Strip pure structural prefixes like "Order:", "Item:", "Items:"
    const orderItemMatch = line.match(/^(?:order(?:\s+details)?|items?|products?)\s*[:\-]\s*(.*)$/i);
    if (orderItemMatch) {
      const rest = orderItemMatch[1].trim();
      if (rest) keptLines.push(rest);
      continue;
    }

    // Strip payment method label prefix so the channel detector sees the value cleanly
    const methodLabelMatch = line.match(/^(?:payment\s*(?:method|channel|mode|via)?|method|channel|paid\s+via)\s*[:\-]\s*(.+)$/i);
    if (methodLabelMatch) {
      const rest = methodLabelMatch[1].trim();
      if (rest) keptLines.push(rest);
      continue;
    }

    keptLines.push(line);
  }

  let joined = keptLines.join(', ').replace(/\s+/g, ' ').trim();

  // Also strip inline copy-paste labels if pasted on a single line (comma/semicolon separated)
  if (!customerName) {
    const inlineName = joined.match(/(?:^|[,;]\s*)(?:customer\s*name|customer|name)\s*[:]\s*([^,;]+?)(?=[,;]|$)/i);
    if (inlineName) {
      const val = inlineName[1].trim();
      if (val && !/\d{4,}/.test(val)) {
        customerName = titleCase(val);
        joined = joined.replace(inlineName[0], ' ');
      }
    }
  }

  joined = joined
    .replace(/(?:^|[,;]\s*)(?:items?|order)\s*[:]\s*/gi, ', ')
    .replace(/\bdelivery\s*[:]\s*/gi, 'Delivery ')
    .replace(/\s+/g, ' ')
    .trim();

  return { text: joined, customerName, customerPhone };
}

/**
 * Extracts and normalizes Nigerian phone numbers (`0803...`, `+234803...`, `234803...`)
 * into digits-only `234...` format.
 */
export function extractPhone(text: string): { phone: string | null; stripped: string } {
  const labeled = text.match(
    /(?:customer\s*)?(?:phone|whatsapp|wa|tel|mobile|number|to\s*wa)[:\s]+(\+?[\d][\d\s-]{8,16})/i
  );
  if (labeled) {
    const phone = normalizePhone(labeled[1]);
    if (phone.length >= 10 && phone.length <= 15) {
      return { phone, stripped: text.replace(labeled[0], ' ') };
    }
  }

  // Standalone NG/intl phone numbers (avoid matching large monetary totals)
  const standalone = text.match(/(?:\+?234[\s-]?0?[789]\d{2}[\s-]?\d{3}[\s-]?\d{4}|0[789]\d{2}[\s-]?\d{3}[\s-]?\d{4}|\+\d{10,15})\b/);
  if (standalone) {
    const phone = normalizePhone(standalone[0]);
    if (phone.length >= 10 && phone.length <= 15) {
      return { phone, stripped: text.replace(standalone[0], ' ') };
    }
  }

  return { phone: null, stripped: text };
}

/**
 * Extracts deposit / part-payment / balance hints BEFORE item & channel stripping
 * so phrases like "paid 50k" or "bal 30k" are never swallowed as stray text.
 */
export function extractPaymentBreakdown(text: string): {
  amountPaid: number | null;
  balanceDue: number | null;
  isUnpaidHint: boolean;
  stripped: string;
} {
  let working = text;
  let amountPaid: number | null = null;
  let balanceDue: number | null = null;
  let isUnpaidHint = false;

  // Explicit deposit / part-payment keywords
  const depositRegex = new RegExp(
    `\\b(?:initial\\s+deposit|part[\\s-]?payment|part[\\s-]?pay|part[\\s-]?paid|deposit|dep|advance)\\b\\s*(?:of|is|:|-|=|@)?\\s*(${AMOUNT_PATTERN})(?![x×])`,
    'i'
  );
  const depMatch = working.match(depositRegex);
  if (depMatch) {
    const amt = parseNumberToken(depMatch[1]);
    if (Number.isFinite(amt) && amt >= 0) {
      amountPaid = roundMoney(amt);
      working = working.replace(depMatch[0], ' ');
    }
  }

  // "paid 50k" / "paid ₦50,000" (guards against "paid 2x sneakers" and "paid for 2 sneakers")
  if (amountPaid === null) {
    const paidAmountRegex = new RegExp(
      `\\bpaid\\b\\s*(?:only|about|sum\\s+of|:|-|=)?\\s*(${AMOUNT_PATTERN})(?!\\s*[x×])\\b`,
      'i'
    );
    const paidMatch = working.match(paidAmountRegex);
    if (paidMatch) {
      const amt = parseNumberToken(paidMatch[1]);
      if (Number.isFinite(amt) && amt >= 0 && looksLikePriceToken(paidMatch[0], paidMatch[1], amt)) {
        amountPaid = roundMoney(amt);
        working = working.replace(paidMatch[0], ' ');
      }
    }
  }

  // Remaining balance keywords: "balance 30k", "bal 30k", "remaining 30k"
  const balanceRegex = new RegExp(
    `\\b(?:to\\s+balance|balance\\s+due|balance|bal|remaining|rem|left\\s+to\\s+pay|owing)\\b\\s*(?:is|of|:|-|=)?\\s*(${AMOUNT_PATTERN})(?![x×])`,
    'i'
  );
  const balMatch = working.match(balanceRegex);
  if (balMatch) {
    const amt = parseNumberToken(balMatch[1]);
    if (Number.isFinite(amt) && amt >= 0) {
      balanceDue = roundMoney(amt);
      working = working.replace(balMatch[0], ' ');
    }
  }

  // Unpaid / pay-on-delivery hints (only if no payment was recorded)
  const unpaidRegex = /\b(?:unpaid|not\s+(?:yet\s+)?paid|pending\s+payment|pay\s+on\s+delivery|on\s+credit|credit\s+sale)\b/i;
  if (amountPaid === null && unpaidRegex.test(working)) {
    isUnpaidHint = true;
    working = working.replace(unpaidRegex, ' ');
  }

  return { amountPaid, balanceDue, isUnpaidHint, stripped: working };
}

/**
 * Extracts Nigerian fintech & payment channel names, defaulting to `Transfer`
 * when no channel is specified (including when `"paid"` appears without a channel).
 */
export function detectPaymentMethod(text: string): { method: string; stripped: string } {
  for (const p of PAYMENT_CHANNEL_PATTERNS) {
    if (p.regex.test(text)) {
      return { method: p.method, stripped: text.replace(p.regex, ' ') };
    }
  }
  return { method: 'Transfer', stripped: text };
}

/**
 * Promotes Nigerian logistics/delivery keywords (`delivery`, `dispatch`, `waybill`,
 * `rider`, `gig`, `park`) followed by an amount into `1x` receipt line items automatically.
 */
export function extractLogisticsItems(text: string): { items: ReceiptItem[]; stripped: string } {
  let working = text;
  const items: ReceiptItem[] = [];

  for (const { keyword, label } of LOGISTICS_ITEM_PATTERNS) {
    const regex = new RegExp(
      `\\b(?:${keyword})\\b\\s*(?:fee|charge|cost|is|of|:|-|@|=)?\\s*(${AMOUNT_PATTERN})(?!\\s*[x×])`,
      'gi'
    );

    const matches = [...working.matchAll(regex)];
    for (const match of matches) {
      const amount = parseNumberToken(match[1]);
      if (Number.isFinite(amount) && amount > 0 && looksLikePriceToken(match[0], match[1], amount)) {
        const rounded = roundMoney(amount);
        items.push({
          name: label,
          quantity: 1,
          unitPrice: rounded,
          lineTotal: rounded,
        });
        working = working.replace(match[0], ' ');
      }
    }
  }

  return { items, stripped: working };
}

/** Extracts fee/discount amounts that remain outside line items (e.g. `shipping`, `discount`). */
export function extractFee(
  text: string,
  keywords: string[]
): { amount: number; stripped: string } {
  const kwPattern = keywords.join('|');
  const regex = new RegExp(
    `\\b(?:${kwPattern})\\b\\s*(?:fee|charge|of|:|-|is|@|=)?\\s*(${AMOUNT_PATTERN})`,
    'i'
  );
  const match = text.match(regex);
  if (match) {
    const amount = parseNumberToken(match[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return { amount: roundMoney(amount), stripped: text.replace(match[0], ' ') };
    }
  }
  return { amount: 0, stripped: text };
}

/** Extracts customer name from natural WhatsApp patterns ("Ada bought ...", "... to Ada", "Ada - ..."). */
export function extractCustomerName(text: string): { customerName: string; stripped: string } {
  // Pattern 0a: explicit inline label anywhere in the message, including a
  // trailing comma clause: "...Transfer confirmed., name -Emeka" / "name: Emeka".
  const inlineLabel = text.match(
    /(?:^|[\s,;])(?:customer\s*name|customer|buyer|client|name)\s*[:\-–—]\s*([A-Za-z][A-Za-z'’-]*(?:\s+[A-Za-z][A-Za-z'’-]*){0,2})(?=\s*(?:[,;.]|$))/i
  );
  if (inlineLabel && inlineLabel[1]) {
    const name = titleCase(inlineLabel[1].trim());
    if (!/^(?:phone|number|order|item|items|address)$/i.test(name)) {
      return { customerName: name, stripped: text.replace(inlineLabel[0], ' ') };
    }
  }

  // Pattern 0b: bare capitalized name appended after a payment-confirmed sale,
  // e.g. "...Game console 78k Transfer confirmed.,Emeka".
  if (/(?:confirm|paid|transfer|opay|palmpay|moniepoint|cash|pos|\d{2,}k|\d{4,})/i.test(text)) {
    const trailingName = text.match(/,\s*([A-Z][a-z]{2,20}(?:\s+[A-Z][a-z]{2,20})?)\s*\.?\s*$/);
    if (trailingName && trailingName[1]) {
      const candidate = trailingName[1].trim();
      const stopWords =
        /^(?:Transfer|Opay|Palmpay|Moniepoint|Kuda|Cash|Card|Pos|Ussd|Confirmed|Payment|Paid|Total|Balance|Deposit|Delivery|Discount|Receipt|Invoice|Customer|Name|Lagos|Abuja|Kano|Ibadan|Lekki|Ikeja|Enugu|Aba|Onitsha|Port|Harcourt|Owerri|Benin|Warri|Asaba|Abakaliki)$/i;
      if (!stopWords.test(candidate)) {
        return { customerName: titleCase(candidate), stripped: text.replace(trailingName[0], ' ') };
      }
    }
  }

  // Pattern 1: "Ada Obi bought ..." / "Chidi Eze paid for ..."
  const boughtMatch = text.match(
    /^([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,3})\s+(?:just\s+)?(?:bought|purchased|ordered|paid\s+for|got|picked\s+up|carry)\s+(.+)$/i
  );
  if (boughtMatch) {
    const name = titleCase(boughtMatch[1]);
    if (!/^(i|we|someone|customer|client|sale|order|abeg)$/i.test(name)) {
      return { customerName: name, stripped: boughtMatch[2] };
    }
    return { customerName: 'Walk-in Customer', stripped: boughtMatch[2] };
  }

  // Pattern 2: "... to Ada Obi" / "... for Ada Obi" at the end
  const toMatch = text.match(/\s+(?:\b(?:to|for)\b|customer[:\s]+)\s*([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})\s*$/i);
  if (toMatch) {
    const candidate = toMatch[1].trim();
    if (
      !/^(each|ea|unit|pc|pcs|pair|pairs|pack|packs|box|boxes|bottle|bottles|cash|pos|card|transfer|opay|palmpay|moniepoint|kuda|usdt|total|all)$/i.test(
        candidate
      )
    ) {
      return { customerName: titleCase(candidate), stripped: text.slice(0, toMatch.index ?? text.length) };
    }
  }

  // Pattern 3: "Ada Obi - 2x Sneakers @ 25k, ..." or "Ada Obi: ..."
  const prefixMatch = text.match(
    /^([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})\s*(?::|\s[-–—]\s)\s*(.+)$/
  );
  if (prefixMatch && !/\d/.test(prefixMatch[1])) {
    const name = titleCase(prefixMatch[1]);
    if (!/^(paid|sold|order|sale|receipt|total|payment|items?|deposit|balance|bal|delivery|waybill|invoice)$/i.test(name)) {
      return { customerName: name, stripped: prefixMatch[2] };
    }
  }

  // Pattern 4: "Ada Obi 2x Sneakers 25k each" (name directly before qty marker, no dash/verb)
  const nameQtyMatch = text.match(
    /^([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})\s+(\d+(?:\.\d+)?\s*(?:x|×|pcs?|pieces?|pairs?|packs?|units?|bottles?|boxes?)\b[\s\S]+)$/i
  );
  if (nameQtyMatch) {
    const name = titleCase(nameQtyMatch[1]);
    if (!/^(i|we|someone|customer|client|sale|order|invoice|items?|paid|sold|abeg)$/i.test(name)) {
      return { customerName: name, stripped: nameQtyMatch[2] };
    }
  }

  return { customerName: 'Walk-in Customer', stripped: text };
}
