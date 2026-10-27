// Phone numbers with a country code, saved as E.164 (+919840011111). Test-first.
import { describe, expect, it } from 'vitest';
import { COUNTRIES, formatPhone, isE164, normalizePhone, toE164 } from '../src/lib/phone';

describe('phone numbers (E.164)', () => {
  it('joins the country code and the number, ignoring spaces, dashes and a leading 0', () => {
    expect(toE164('91', '98400 11111')).toEqual({ phone: '+919840011111', problem: null });
    expect(toE164('91', '098400-11111').phone).toBe('+919840011111');
    expect(toE164('1', '(415) 555-0100').phone).toBe('+14155550100');
    expect(toE164('44', '7911 123456').phone).toBe('+447911123456');
  });
  it('an Indian number needs 10 digits; any number needs 7 to 15 digits in all', () => {
    expect(toE164('91', '98400 1111').problem).toMatch(/10 digits/);
    expect(toE164('91', '').problem).toMatch(/Enter/);
    expect(toE164('44', '12').problem).toMatch(/too short/);
    expect(toE164('44', '1234567890123456').problem).toMatch(/too long/);
    expect(toE164('91', '98400abc11').problem).toMatch(/digits/);
  });
  it('reads numbers written in other ways (imports, old records), assuming India for 10 digits', () => {
    expect(normalizePhone('98400 11111')).toBe('+919840011111');
    expect(normalizePhone('+91-98400-11111')).toBe('+919840011111');
    expect(normalizePhone('0091 98400 11111')).toBe('+919840011111');
    expect(normalizePhone('919840011111')).toBe('+919840011111');
    expect(normalizePhone('09840011111')).toBe('+919840011111');
    expect(normalizePhone('+44 7911 123456')).toBe('+447911123456');
    expect(normalizePhone('12345')).toBeNull();
    expect(normalizePhone('')).toBeNull();
  });
  it('checks the saved form and shows it readably', () => {
    expect(isE164('+919840011111')).toBe(true);
    expect(isE164('9840011111')).toBe(false);
    expect(isE164('+0123456789')).toBe(false);
    expect(formatPhone('+919840011111')).toBe('+91 98400 11111');
    expect(formatPhone('+447911123456')).toBe('+44 7911123456');
  });
  it('the picker lists India first and has each code once per country', () => {
    expect(COUNTRIES[0]).toEqual(['IN', 'India', '91']);
    expect(new Set(COUNTRIES.map(([iso]) => iso)).size).toBe(COUNTRIES.length);
    expect(COUNTRIES.length).toBeGreaterThan(200);
  });
});
