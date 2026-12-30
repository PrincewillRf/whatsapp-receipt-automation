import type { Business } from '../types.js';

export interface BankDetails {
  bankName: string;
  accountNumber: string;
  accountName: string;
}

/**
 * Parses a vendor bank account input string of the form:
 *   `<Bank Name> | <10-digit Account Number> | <Account Name>`
 * Returns a structured result or a user-friendly validation error message.
 */
export function parseBankDetailsInput(
  raw: string
): { ok: true; bank: BankDetails } | { ok: false; error: string } {
  const parts = raw
    .split('|')
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length !== 3) {
    return {
      ok: false,
      error:
        'Use format: *SET BANK <Bank Name> | <10-digit Account Number> | <Account Name>*\nExample: _SET BANK GTBank | 0123456789 | Ada Kicks Lagos_',
    };
  }

  const [bankName, rawAcct, accountName] = parts;
  const accountNumber = rawAcct.replace(/[\s-]+/g, '');

  if (bankName.length < 2) {
    return { ok: false, error: 'Please provide a valid bank name (e.g. GTBank, OPay, Access Bank).' };
  }
  if (!/^\d{10}$/.test(accountNumber)) {
    return {
      ok: false,
      error: 'Account number must be exactly *10 digits* (e.g. `0123456789`).',
    };
  }
  if (accountName.length < 2) {
    return { ok: false, error: 'Please provide the registered account name.' };
  }

  return {
    ok: true,
    bank: { bankName, accountNumber, accountName },
  };
}

/**
 * Returns true when a business has complete bank transfer details saved.
 */
export function hasBankAccount(business: Pick<Business, 'bankName' | 'accountNumber' | 'accountName'>): boolean {
  return Boolean(
    business.bankName?.trim() &&
      /^\d{10}$/.test((business.accountNumber || '').trim()) &&
      business.accountName?.trim()
  );
}

/**
 * Formats a business's saved bank account details for WhatsApp replies.
 */
export function formatBankDetails(
  business: Pick<Business, 'bankName' | 'accountNumber' | 'accountName'>
): string {
  if (!hasBankAccount(business)) {
    return 'No bank account saved yet. Use: *SET BANK <Bank Name> | <10-digit Account Number> | <Account Name>*';
  }
  return [
    `Bank: *${business.bankName.trim()}*`,
    `Account No: *${business.accountNumber.trim()}*`,
    `Account Name: *${business.accountName.trim()}*`,
  ].join('\n');
}
