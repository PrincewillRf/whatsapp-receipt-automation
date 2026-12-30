/**
 * Shared constants and patterns for SlipBot's deterministic Nigerian MSME parser.
 */

export const CURRENCY_TOKEN =
  /(?:NGN|USD|GBP|EUR|GHS|KES|ZAR|CAD|AED|GH₵|KSh|CA\$|\bN(?=\s*\d)|[₦$£€])/gi;

/** Matches a currency-prefixed or plain numeric token with optional k/m suffix. */
export const AMOUNT_PATTERN =
  `(?:(?:NGN|USD|GBP|EUR|GHS|KES|ZAR|CAD|AED|GH₵|KSh|CA\\$|\\bN(?=\\s*\\d)|[₦$£€])\\s*)?\\d+(?:,\\d{3})*(?:\\.\\d+)?\\s*[kKmM]?`;

/**
 * Nigerian fintech, bank, POS, cash, and crypto payment channels.
 * Specific fintech brands are ordered before generic "Transfer" / "Card".
 */
export const PAYMENT_CHANNEL_PATTERNS: Array<{ regex: RegExp; method: string }> = [
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*o[\s-]?pay(?:\s+(?:confirmed|received|paid|transfer))?\b/i, method: 'OPay' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*palm[\s-]?pay(?:\s+(?:confirmed|received|paid|transfer))?\b/i, method: 'PalmPay' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*monie[\s-]?point(?:\s+(?:confirmed|received|paid|transfer))?\b/i, method: 'Moniepoint' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*kuda(?:\s+bank)?(?:\s+(?:confirmed|received|paid|transfer))?\b/i, method: 'Kuda' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*paystack(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Paystack' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*flutterwave(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Flutterwave' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*monnify(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Monnify' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*usdt(?:\s+(?:confirmed|received|paid|trc20|erc20))?\b/i, method: 'USDT' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*p\.?o\.?s\.?(?:\s+(?:confirmed|received|paid))?\b/i, method: 'POS' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*(?:debit|credit)?\s*card(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Card' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*cash(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Cash' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*zelle(?:\s+(?:confirmed|paid))?\b/i, method: 'Zelle' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*venmo(?:\s+(?:confirmed|paid))?\b/i, method: 'Venmo' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*paypal(?:\s+(?:confirmed|paid))?\b/i, method: 'PayPal' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*ussd(?:\s+(?:confirmed|received|paid))?\b/i, method: 'USSD' },
  { regex: /\b(?:via|by|paid\s+(?:via|by|with|on)|method[:\s]*)?\s*(?:bank\s+)?(?:transfer|trf|nibss)(?:\s+(?:confirmed|received|paid))?\b/i, method: 'Transfer' },
];

/**
 * Nigerian logistics/delivery keywords automatically promoted to 1x line items.
 * Order puts compound phrases before single keywords.
 */
export const LOGISTICS_ITEM_PATTERNS: Array<{ keyword: string; label: string }> = [
  { keyword: 'dispatch\\s+rider', label: 'Dispatch Rider' },
  { keyword: 'gig\\s+logistics', label: 'GIG Logistics' },
  { keyword: 'gig\\s+delivery', label: 'GIG Delivery' },
  { keyword: 'park\\s+delivery', label: 'Park Delivery' },
  { keyword: 'delivery', label: 'Delivery' },
  { keyword: 'dispatch', label: 'Dispatch' },
  { keyword: 'waybill', label: 'Waybill' },
  { keyword: 'rider', label: 'Rider' },
  { keyword: 'gig', label: 'GIG Logistics' },
  { keyword: 'park', label: 'Park Delivery' },
];

/** Friendly 2-line WhatsApp hint returned when a message cannot be parsed deterministically. */
export const UNPARSEABLE_SALE_HINT = [
  `Couldn't read that sale — please include item names and prices.`,
  `Example: Ada Obi - 2x sneakers at 25k each, waybill 4k, OPay, deposit 30k`,
].join('\n');
