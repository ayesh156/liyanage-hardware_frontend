import type { TFunction } from 'i18next';

export const CRORE_DIVISOR = 10_000_000;

/**
 * Formats a numeric rupee amount as an exact full currency string with
 * thousand separators (no K/M compact shortening).
 *
 * Examples:
 * - 11200000 -> "Rs. 11,200,000"
 * - 12209500000 -> "Rs. 12,209,500,000"
 * - 0 / NaN -> "Rs. 0"
 */
export function formatExactRupees(amount: number): string {
  const safeAmount = Number.isFinite(amount) ? Math.round(amount) : 0;
  return `Rs. ${safeAmount.toLocaleString('en-US')}`;
}

/**
 * Converts a raw rupee amount into Crores (1 Crore = 10,000,000) formatted to
 * 2 decimal places with comma separators, plus a singular/plural flag.
 */
export function formatCroresValue(amount: number): {
  formatted: string;
  isSingular: boolean;
} {
  const safeAmount = Number.isFinite(amount) ? amount : 0;
  const crores = safeAmount / CRORE_DIVISOR;
  const formatted = crores.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });

  return {
    formatted,
    isSingular: formatted === '1.00',
  };
}

/**
 * Formats a raw rupee amount into a localized Crores string via react-i18next.
 *
 * - English: "1.00 Crore", "1.12 Crores", "1,220.95 Crores", "0.00 Crores"
 * - Sinhala: "කෝටි 1.00", "කෝටි 1.12", "කෝටි 1,220.95", "කෝටි 0.00"
 */
export function formatCroresLabel(amount: number, t: TFunction): string {
  const { formatted, isSingular } = formatCroresValue(amount);
  const key = isSingular ? 'products.croreSingular' : 'products.crorePlural';
  return t(key, { value: formatted });
}
