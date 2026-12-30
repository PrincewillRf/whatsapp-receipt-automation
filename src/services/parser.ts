import { z } from 'zod';
import { config } from '../config.js';
import type { ParsedSale, ReceiptItem } from '../types.js';
import { normalizePhone } from '../utils/phone.js';

const CURRENCY_TOKEN = /(?:NGN|USD|GBP|EUR|GHS|KES|ZAR|CAD|AED|GH₵|KSh|CA\$|[₦$£€])/gi;

function parseNumberToken(raw: string): number {
  const cleaned = raw
    .replace(CURRENCY_TOKEN, '')
    .replace(/,/g, '')
    .trim()
    .toLowerCase();

  const kMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*k$/i);
  if (kMatch) return Math.round(parseFloat(kMatch[1]) * 1000);

  const mMatch = cleaned.match(/^(\d+(?:\.\d+)?)\s*m$/i);
  if (mMatch) return Math.round(parseFloat(mMatch[1]) * 1_000_000);

  const value = parseFloat(cleaned);
  return Number.isFinite(value) ? value : NaN;
}

function titleCase(str: string): string {
  return str
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      if (word.length <= 2 && word === word.toUpperCase()) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

function detectPaymentMethod(text: string): { method: string; stripped: string } {
  const patterns: Array<{ regex: RegExp; method: string }> = [
    { regex: /\b(?:via|by|paid\s+by|method[:\s]*)?\s*(?:bank\s+)?transfer(?:\s+confirmed|\s+received|\s+paid)?\b/i, method: 'Bank Transfer' },
    { regex: /\b(?:via|by|paid\s+by)?\s*p\.?o\.?s\.?(?:\s+paid|\s+confirmed)?\b/i, method: 'POS' },
    { regex: /\b(?:via|by|paid\s+by)?\s*paystack(?:\s+confirmed|\s+paid)?\b/i, method: 'Paystack' },
    { regex: /\b(?:via|by|paid\s+by)?\s*flutterwave(?:\s+confirmed|\s+paid)?\b/i, method: 'Flutterwave' },
    { regex: /\b(?:via|by|paid\s+by)?\s*monnify(?:\s+confirmed|\s+paid)?\b/i, method: 'Monnify' },
    { regex: /\b(?:via|by|paid\s+by)?\s*(?:debit|credit)?\s*card(?:\s+confirmed|\s+paid)?\b/i, method: 'Card' },
    { regex: /\b(?:via|by|paid\s+by)?\s*cash(?:\s+confirmed|\s+received|\s+paid)?\b/i, method: 'Cash' },
    { regex: /\b(?:via|by|paid\s+by)?\s*zelle(?:\s+confirmed|\s+paid)?\b/i, method: 'Zelle' },
    { regex: /\b(?:via|by|paid\s+by)?\s*venmo(?:\s+confirmed|\s+paid)?\b/i, method: 'Venmo' },
    { regex: /\b(?:via|by|paid\s+by)?\s*paypal(?:\s+confirmed|\s+paid)?\b/i, method: 'PayPal' },
    { regex: /\b(?:via|by|paid\s+by)?\s*ussd(?:\s+confirmed|\s+paid)?\b/i, method: 'USSD' },
  ];

  for (const p of patterns) {
    if (p.regex.test(text)) {
      return { method: p.method, stripped: text.replace(p.regex, ' ') };
    }
  }
  return { method: 'Transfer', stripped: text };
}

function extractPhone(text: string): { phone: string | null; stripped: string } {
  // Explicit label like "phone 08031234567" or "whatsapp +234..."
  const labeled = text.match(/(?:customer\s*)?(?:phone|whatsapp|wa|tel|number|to\s*wa)[:\s]+(\+?[\d][\d\s-]{8,16})/i);
  if (labeled) {
    const phone = normalizePhone(labeled[1]);
    if (phone.length >= 10) {
      return { phone, stripped: text.replace(labeled[0], ' ') };
    }
  }

  // Standalone phone pattern (avoid matching receipt amounts)
  const standalone = text.match(/(?:\+?\d{1,3}[\s-]?)?0?[789]\d{2}[\s-]?\d{3}[\s-]?\d{4}\b|\+\d{10,15}\b/);
  if (standalone) {
    const phone = normalizePhone(standalone[0]);
    if (phone.length >= 10 && phone.length <= 15) {
      return { phone, stripped: text.replace(standalone[0], ' ') };
    }
  }

  return { phone: null, stripped: text };
}

function extractFee(
  text: string,
  keywords: string[]
): { amount: number; stripped: string } {
  const kwPattern = keywords.join('|');
  const amountPattern = `(?:(?:NGN|USD|GBP|EUR|GHS|KES|ZAR|CAD|AED|GH₵|KSh|CA\\$|[₦$£€])\\s*)?\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*[kKmM]?`;
  const regex = new RegExp(`\\b(?:${kwPattern})\\b\\s*(?:fee|charge|of|:|-|is|@|=)?\\s*(${amountPattern})`, 'i');
  const match = text.match(regex);
  if (match) {
    const amount = parseNumberToken(match[1]);
    if (Number.isFinite(amount) && amount >= 0) {
      return { amount, stripped: text.replace(match[0], ' ') };
    }
  }
  return { amount: 0, stripped: text };
}

function extractCustomerName(text: string): { customerName: string; stripped: string } {
  // Pattern 1: "Ada Obi bought ..." / "Chidi Eze paid for ..."
  const boughtMatch = text.match(
    /^([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,3})\s+(?:just\s+)?(?:bought|purchased|ordered|paid\s+for|got|picked\s+up)\s+(.+)$/i
  );
  if (boughtMatch) {
    const name = titleCase(boughtMatch[1]);
    if (!/^(i|we|someone|customer|client|sale|order)$/i.test(name)) {
      return { customerName: name, stripped: boughtMatch[2] };
    }
    return { customerName: 'Walk-in Customer', stripped: boughtMatch[2] };
  }

  // Pattern 2: "... to Ada Obi" / "... for Ada Obi" at the end
  const toMatch = text.match(/\s+(?:to|for|customer[:\s]+)\s*([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})\s*$/i);
  if (toMatch) {
    const candidate = toMatch[1].trim();
    if (!/^(each|ea|unit|pc|pcs|pair|pairs|pack|packs|box|boxes|bottle|bottles|cash|pos|card|transfer)$/i.test(candidate)) {
      return { customerName: titleCase(candidate), stripped: text.slice(0, toMatch.index ?? text.length) };
    }
  }

  // Pattern 3: "Ada Obi - 2x Sneakers @ 25k, ..." or "Ada Obi: ..."
  const prefixMatch = text.match(
    /^([A-Za-z][A-Za-z'’-]+(?:\s+[A-Za-z][A-Za-z'’-]+){0,2})\s*(?::|\s[-–—]\s)\s*(.+)$/
  );
  if (prefixMatch && !/\d/.test(prefixMatch[1])) {
    const name = titleCase(prefixMatch[1]);
    if (!/^(paid|sold|order|sale|receipt|total|payment|items?)$/i.test(name)) {
      return { customerName: name, stripped: prefixMatch[2] };
    }
  }

  return { customerName: 'Walk-in Customer', stripped: text };
}

function parseSingleItemSegment(rawSegment: string): ReceiptItem | null {
  const seg = rawSegment
    .replace(/^[\s,;•\-–—]+|[\s,;•\-–—.]+$/g, '')
    .replace(/^(?:sold|bought|paid\s+for|item[:\s]*)\s+/i, '')
    .trim();

  if (!seg) return null;

  // Match optional explicit unit price keywords ("at 25,000 each", "@ 25k", "for 3000", "- 25000", or trailing price)
  const pricePattern =
    `(?:(?:NGN|USD|GBP|EUR|GHS|KES|ZAR|CAD|AED|GH₵|KSh|CA\\$|[₦$£€])\\s*)?(\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*[kKmM]?)`;

  // Extract quantity first
  let quantity = 1;
  let rest = seg;

  const qtyMatch = rest.match(/^(\d+(?:\.\d+)?)\s*(?:x|×|pcs?|pieces?|pairs?|packs?|units?|bottles?|boxes?)?\s+(?:of\s+)?(.+)$/i);
  if (qtyMatch) {
    const q = parseFloat(qtyMatch[1]);
    if (Number.isFinite(q) && q > 0 && q < 10000) {
      quantity = q;
      rest = qtyMatch[2].trim();
    }
  }

  // Try explicit separator ("at", "@", "=", "-", ":") before price
  let unitPrice = NaN;
  let isTotalHint = false;
  let itemName = rest;

  const explicitMatch = rest.match(
    new RegExp(
      `^(.+?)\\s+(?:at|@|=|for|price|:|[-–—])\\s*${pricePattern}(?:\\s*(each|ea|per\\s+(?:unit|pc|piece|pair|pack|item)|total|all))?$`,
      'i'
    )
  );

  if (explicitMatch) {
    itemName = explicitMatch[1].trim();
    unitPrice = parseNumberToken(explicitMatch[2]);
    const qualifier = (explicitMatch[3] || '').toLowerCase();
    isTotalHint = qualifier === 'total' || qualifier === 'all';
  } else {
    // Fallback: trailing amount without separator, e.g. "Socks 3,000" or "Sneakers ₦25k each"
    const trailingMatch = rest.match(
      new RegExp(
        `^(.+?)\\s+${pricePattern}(?:\\s*(each|ea|per\\s+(?:unit|pc|piece|pair|pack|item)|total|all))?$`,
        'i'
      )
    );
    if (trailingMatch) {
      const candidateName = trailingMatch[1].trim();
      const candidatePrice = parseNumberToken(trailingMatch[2]);
      // Avoid misreading "iPhone 15" as item "iPhone" at price 15
      const hasCurrency = new RegExp(CURRENCY_TOKEN.source, 'i').test(trailingMatch[0]);
      const hasSuffix = /[kKmM]$/.test(trailingMatch[2].trim());
      const hasComma = trailingMatch[2].includes(',');
      const looksLikePrice = hasCurrency || hasSuffix || hasComma || candidatePrice >= 100;

      if (looksLikePrice && candidateName.length >= 2) {
        itemName = candidateName;
        unitPrice = candidatePrice;
        const qualifier = (trailingMatch[3] || '').toLowerCase();
        isTotalHint = qualifier === 'total' || qualifier === 'all';
      }
    }
  }

  itemName = itemName.replace(/\s+(?:each|ea|of)$/i, '').replace(/[,;:\-–—]+$/g, '').trim();
  if (!itemName || !Number.isFinite(unitPrice) || unitPrice <= 0) {
    return null;
  }

  const finalUnitPrice = isTotalHint ? unitPrice / quantity : unitPrice;
  const roundedUnit = Math.round(finalUnitPrice * 100) / 100;
  const lineTotal = Math.round(roundedUnit * quantity * 100) / 100;

  return {
    name: titleCase(itemName),
    quantity,
    unitPrice: roundedUnit,
    lineTotal,
  };
}

export function parseSaleMessageDeterministic(rawMessage: string): ParsedSale {
  let working = rawMessage
    .replace(/\r/g, '\n')
    .replace(/\n+/g, ', ')
    .replace(/\s+/g, ' ')
    .trim();

  // Strip opening payment confirmations like "Paid!", "Sale:", "Confirmed -", "Done!"
  working = working
    .replace(/^(?:paid|payment\s+(?:confirmed|received)|confirmed|sale|new\s+sale|receipt|sold|done|settled)\s*[!:.–—-]*\s*/i, '')
    .trim();

  // Remove trailing "confirmed" / "paid" / "thank you"
  working = working
    .replace(/[\s,.!]*(?:payment\s+confirmed|confirmed|paid\s+in\s+full|paid|received|thanks?|thank\s+you)[\s,.!]*$/i, '')
    .trim();

  const phoneRes = extractPhone(working);
  working = phoneRes.stripped.trim();

  const methodRes = detectPaymentMethod(working);
  working = methodRes.stripped.trim();

  const deliveryRes = extractFee(working, ['delivery', 'shipping', 'logistics', 'dispatch', 'waybill']);
  working = deliveryRes.stripped.trim();

  const discountRes = extractFee(working, ['discount', 'less', 'promo', 'off']);
  working = discountRes.stripped.trim();

  // Cleanup stray punctuation from stripped sections
  working = working
    .replace(/\s*,\s*,+/g, ', ')
    .replace(/\s*\.\s*\.+/g, '. ')
    .replace(/^[\s,.;:\-–—]+|[\s,.;:\-–—]+$/g, '')
    .trim();

  const customerRes = extractCustomerName(working);
  const itemsText = customerRes.stripped
    .replace(/^[\s,.;:\-–—]+|[\s,.;:\-–—]+$/g, '')
    .trim();

  // Normalize thousands-separator commas inside numbers (e.g. 25,000 -> 25000, 1,450,000 -> 1450000)
  // so splitting on commas never breaks a price in half.
  let normalizedItemsText = itemsText;
  while (/(\d),(\d{3})(?!\d)/.test(normalizedItemsText)) {
    normalizedItemsText = normalizedItemsText.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  }

  // Split items by commas, semicolons, "+", " & ", or " and "
  const segments = normalizedItemsText
    .split(/\s*(?:,|;|\+|\band\b|&|\.\s+(?=\d|[A-Za-z]))\s*/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !/^(?:paid|confirmed|received|delivered|done)$/i.test(s));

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

  const missingFields: string[] = [];
  if (items.length === 0) {
    missingFields.push('items with prices (e.g. 2x Sneakers at 25,000)');
  }

  const confidence: ParsedSale['confidence'] =
    items.length > 0 && failedSegments.length === 0
      ? 'high'
      : items.length > 0
      ? 'medium'
      : 'low';

  return {
    customerName: customerRes.customerName || 'Walk-in Customer',
    customerPhone: phoneRes.phone,
    items,
    discount: discountRes.amount,
    deliveryFee: deliveryRes.amount,
    paymentMethod: methodRes.method,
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
});

/**
 * Optional AI fallback using OpenAI only when OPENAI_API_KEY is set AND
 * the fast $0 deterministic parser could not confidently extract items.
 */
export async function parseSaleMessage(rawMessage: string): Promise<ParsedSale> {
  const deterministic = parseSaleMessageDeterministic(rawMessage);
  if (deterministic.confidence === 'high' || !config.openai.apiKey) {
    return deterministic;
  }

  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openai.apiKey}`,
      },
      body: JSON.stringify({
        model: config.openai.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Extract a sales receipt from a short WhatsApp message. Return JSON with keys: customerName (string), customerPhone (string|null), items (array of {name, quantity, unitPrice}), discount (number), deliveryFee (number), paymentMethod (string). Convert "25k" to 25000. Only include items with clear prices.',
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
      lineTotal: Math.round(i.quantity * i.unitPrice * 100) / 100,
    }));

    return {
      customerName: parsed.data.customerName || 'Walk-in Customer',
      customerPhone: parsed.data.customerPhone ? normalizePhone(parsed.data.customerPhone) : null,
      items,
      discount: parsed.data.discount,
      deliveryFee: parsed.data.deliveryFee,
      paymentMethod: parsed.data.paymentMethod || 'Transfer',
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
    if (/(bought|sold|paid|confirmed|order|transfer|cash|pos|card|@|at\s+\d|\d+\s*[x×]|\d+k\b|[₦$£€])/i.test(lower)) {
      return true;
    }
  }
  return /(bought|sold|purchased|paid\s+for)/i.test(lower);
}
