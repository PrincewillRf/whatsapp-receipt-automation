export interface CurrencyPreset {
  code: string;
  symbol: string;
  label: string;
  decimals: number;
}

export const CURRENCY_PRESETS: CurrencyPreset[] = [
  { code: 'NGN', symbol: '₦', label: 'Nigerian Naira', decimals: 0 },
  { code: 'USD', symbol: '$', label: 'US Dollar', decimals: 2 },
  { code: 'GBP', symbol: '£', label: 'British Pound', decimals: 2 },
  { code: 'EUR', symbol: '€', label: 'Euro', decimals: 2 },
  { code: 'GHS', symbol: 'GH₵', label: 'Ghanaian Cedi', decimals: 2 },
  { code: 'KES', symbol: 'KSh', label: 'Kenyan Shilling', decimals: 0 },
  { code: 'ZAR', symbol: 'R', label: 'South African Rand', decimals: 2 },
  { code: 'CAD', symbol: 'CA$', label: 'Canadian Dollar', decimals: 2 },
  { code: 'AED', symbol: 'AED ', label: 'UAE Dirham', decimals: 2 },
];

export function resolveCurrencyInput(input: string): { code: string; symbol: string } | null {
  const cleaned = input.trim();
  if (!cleaned) return null;

  const upper = cleaned.toUpperCase();
  const byPreset = CURRENCY_PRESETS.find(
    (c) =>
      c.code === upper ||
      c.symbol.trim().toUpperCase() === upper ||
      c.label.toUpperCase() === upper ||
      (upper === 'NAIRA' && c.code === 'NGN') ||
      (upper === 'DOLLAR' && c.code === 'USD') ||
      (upper === 'DOLLARS' && c.code === 'USD') ||
      (upper === 'POUND' && c.code === 'GBP') ||
      (upper === 'POUNDS' && c.code === 'GBP') ||
      (upper === 'EURO' && c.code === 'EUR') ||
      (upper === 'CEDI' && c.code === 'GHS') ||
      (upper === 'CEDIS' && c.code === 'GHS') ||
      (upper === 'SHILLING' && c.code === 'KES') ||
      (upper === 'RAND' && c.code === 'ZAR')
  );
  if (byPreset) {
    return { code: byPreset.code, symbol: byPreset.symbol };
  }

  // Allow "USD $" or "GBP £" or custom "XOF CFA"
  const parts = cleaned.split(/\s+/);
  if (parts.length === 2) {
    const first = parts[0].toUpperCase();
    const second = parts[1];
    if (/^[A-Z]{3}$/.test(first)) {
      return { code: first, symbol: second.length <= 5 ? second : first + ' ' };
    }
    if (/^[A-Z]{3}$/.test(second.toUpperCase())) {
      return { code: second.toUpperCase(), symbol: first.length <= 5 ? parts[0] : second.toUpperCase() + ' ' };
    }
  }

  // Fallback for custom 3-letter ISO code
  if (/^[A-Z]{3}$/.test(upper)) {
    return { code: upper, symbol: `${upper} ` };
  }

  // Fallback for short symbol
  if (cleaned.length <= 4) {
    return { code: 'CUSTOM', symbol: cleaned };
  }

  return null;
}

export function formatMoney(amount: number, symbol: string, code?: string): string {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const hasFraction = Math.abs(safeAmount % 1) > 0.001;
  const preset = CURRENCY_PRESETS.find((p) => p.code === (code ?? '').toUpperCase());
  const useDecimals = hasFraction || (preset ? preset.decimals === 2 && !Number.isInteger(safeAmount) : false);

  const formattedNumber = safeAmount.toLocaleString('en-US', {
    minimumFractionDigits: useDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  });

  // Avoid ugly "₦-500" -> show "-₦500"
  if (safeAmount < 0) {
    return `-${symbol}${formattedNumber.replace(/^-/, '')}`;
  }
  return `${symbol}${formattedNumber}`;
}
