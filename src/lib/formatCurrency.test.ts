import { describe, it, expect } from 'vitest';
import i18next from 'i18next';
import { translations } from '../i18n/index';
import {
  formatExactRupees,
  formatCroresValue,
  formatCroresLabel,
} from './formatCurrency';

async function createTestTranslator(lng: 'en' | 'si') {
  const instance = i18next.createInstance();
  await instance.init({
    lng,
    fallbackLng: 'en',
    resources: {
      en: { translation: translations.en },
      si: { translation: translations.si },
    },
    interpolation: { escapeValue: false },
  });
  return instance.t.bind(instance);
}

describe('formatCurrency helpers', () => {
  describe('formatExactRupees', () => {
    it('formats medium and billion-scale amounts with thousand separators and no M/K shortening', () => {
      expect(formatExactRupees(11_200_000)).toBe('Rs. 11,200,000');
      expect(formatExactRupees(12_209_500_000)).toBe('Rs. 12,209,500,000');
    });

    it('handles zero and non-finite inputs safely', () => {
      expect(formatExactRupees(0)).toBe('Rs. 0');
      expect(formatExactRupees(Number.NaN)).toBe('Rs. 0');
      expect(formatExactRupees(Number.POSITIVE_INFINITY)).toBe('Rs. 0');
    });
  });

  describe('formatCroresValue', () => {
    it('converts rupees to 2-decimal Crores with comma separators', () => {
      expect(formatCroresValue(11_200_000)).toEqual({
        formatted: '1.12',
        isSingular: false,
      });
      expect(formatCroresValue(12_209_500_000)).toEqual({
        formatted: '1,220.95',
        isSingular: false,
      });
    });

    it('detects singular 1.00 Crore', () => {
      expect(formatCroresValue(10_000_000)).toEqual({
        formatted: '1.00',
        isSingular: true,
      });
    });

    it('handles zero and NaN safely', () => {
      expect(formatCroresValue(0)).toEqual({
        formatted: '0.00',
        isSingular: false,
      });
      expect(formatCroresValue(Number.NaN)).toEqual({
        formatted: '0.00',
        isSingular: false,
      });
    });
  });

  describe('formatCroresLabel (EN & SI)', () => {
    it('renders English singular/plural and zero labels', async () => {
      const t = await createTestTranslator('en');

      expect(formatCroresLabel(10_000_000, t)).toBe('1.00 Crore');
      expect(formatCroresLabel(11_200_000, t)).toBe('1.12 Crores');
      expect(formatCroresLabel(12_209_500_000, t)).toBe('1,220.95 Crores');
      expect(formatCroresLabel(0, t)).toBe('0.00 Crores');
    });

    it('renders Sinhala labels strictly in Sinhala script', async () => {
      const t = await createTestTranslator('si');

      expect(formatCroresLabel(10_000_000, t)).toBe('කෝටි 1.00');
      expect(formatCroresLabel(11_200_000, t)).toBe('කෝටි 1.12');
      expect(formatCroresLabel(12_209_500_000, t)).toBe('කෝටි 1,220.95');
      expect(formatCroresLabel(0, t)).toBe('කෝටි 0.00');
    });
  });
});
