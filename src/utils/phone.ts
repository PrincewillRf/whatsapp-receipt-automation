/**
 * Normalizes phone numbers to digits-only international format (e.g. 2348031234567).
 * Handles local Nigerian numbers (0803..., 0901..., 070..., 081...) by default.
 */
export function normalizePhone(raw: string | null | undefined, defaultCountryCode = '234'): string {
  if (!raw) return '';
  const digits = raw.replace(/\D+/g, '');
  if (!digits) return '';

  // Already has country code prefix without 00
  if (digits.startsWith('00')) {
    return digits.slice(2);
  }

  // Local 11-digit Nigerian format: 08031234567 -> 2348031234567
  if (digits.length === 11 && digits.startsWith('0')) {
    return `${defaultCountryCode}${digits.slice(1)}`;
  }

  // Local 10-digit Nigerian format without leading 0: 8031234567 -> 2348031234567
  if (digits.length === 10 && /^[789]/.test(digits)) {
    return `${defaultCountryCode}${digits}`;
  }

  return digits;
}

/**
 * Formats digits-only phone numbers for clean display on receipts.
 */
export function formatDisplayPhone(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('+')) return trimmed;

  const digits = trimmed.replace(/\D+/g, '');
  if (digits.startsWith('234') && digits.length === 13) {
    return `+234 ${digits.slice(3, 6)} ${digits.slice(6, 9)} ${digits.slice(9)}`;
  }
  if (digits.startsWith('44') && digits.length >= 12) {
    return `+44 ${digits.slice(2, 6)} ${digits.slice(6)}`;
  }
  if (digits.startsWith('1') && digits.length === 11) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  return `+${digits}`;
}
