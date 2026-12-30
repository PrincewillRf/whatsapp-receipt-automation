import { CURRENCY_TOKEN } from './constants.js';

/**
 * Parses numeric amount strings including Nigerian shorthand suffixes:
 *   "25k" -> 25000
 *   "3.5k" -> 3500
 *   "1.2m" -> 1200000
 *   "₦1,450,000" -> 1450000
 */
export function parseNumberToken(raw: string): number {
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

/**
 * Removes thousands-separator commas inside numbers (e.g. "25,000" -> "25000")
 * so splitting line items on commas never breaks a price in half.
 */
export function stripNumberCommas(text: string): string {
  let out = text;
  while (/(\d),(\d{3})(?!\d)/.test(out)) {
    out = out.replace(/(\d),(\d{3})(?!\d)/g, '$1$2');
  }
  return out;
}

/** True when a token clearly looks like a monetary price rather than a model number (e.g. "iPhone 15"). */
export function looksLikePriceToken(rawSegment: string, amountToken: string, parsedValue: number): boolean {
  const hasCurrency = new RegExp(CURRENCY_TOKEN.source, 'i').test(rawSegment);
  const hasSuffix = /[kKmM]$/.test(amountToken.trim());
  const hasComma = amountToken.includes(',');
  return hasCurrency || hasSuffix || hasComma || parsedValue >= 100;
}

export function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

export function titleCase(str: string): string {
  return str
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      if (word.length <= 3 && word === word.toUpperCase() && /^[A-Z]+$/.test(word)) return word;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}
