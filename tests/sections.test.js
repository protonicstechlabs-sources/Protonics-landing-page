import { describe, expect, it } from 'vitest';
import { DEFAULT_SECTIONS, STYLES, countify, emptyFields, safeLink, validate } from '../src/lib/sections';

const copy = () => structuredClone(DEFAULT_SECTIONS);

describe('homepage sections', () => {
  it('today’s homepage is valid content', () => {
    expect(validate(DEFAULT_SECTIONS)).toEqual([]);
  });
  it('every style can be added empty', () => {
    const all = Object.keys(STYLES).map((style, i) => ({ id: `s${i}`, style, visible: true, fields: emptyFields(style) }));
    expect(validate(all)).toEqual([]);
  });
  it('rejects unknown styles, duplicates of one-off sections and repeated ids', () => {
    const s = copy();
    s.push({ id: 'x', style: 'nope', visible: true, fields: {} });
    s.push({ ...structuredClone(s[0]), id: 'hero2' });
    s.push({ ...structuredClone(s[1]), id: 'hero' });
    const errors = validate(s).join(' | ');
    expect(errors).toMatch(/unknown style/);
    expect(errors).toMatch(/can only appear once/);
    expect(errors).toMatch(/bad id/);
  });
  it('enforces length limits', () => {
    const s = copy();
    s[0].fields.title = 'x'.repeat(81);
    expect(validate(s).join()).toMatch(/at most 80 characters/);
  });
  it('blocks unsafe links and images', () => {
    expect(safeLink('/enquiry')).toBe(true);
    expect(safeLink('https://wa.me/91')).toBe(true);
    expect(safeLink('javascript:alert(1)')).toBe(false);
    expect(safeLink('//evil.com')).toBe(false);
    const s = [{ id: 'c', style: 'cta', visible: true, fields: { title: 'Hi', link: 'javascript:alert(1)' } },
      { id: 'i', style: 'image', visible: true, fields: { src: 'data:image/png;base64,AAA', alt: 'x' } }];
    const errors = validate(s).join(' | ');
    expect(errors).toMatch(/Button link/);
    expect(errors).toMatch(/must start with https/);
  });
  it('requires a description for images', () => {
    expect(validate([{ id: 'i', style: 'image', visible: true, fields: { src: 'https://x.supabase.co/a.png', alt: '' } }]).join()).toMatch(/describe the image/);
  });
  it('escapes text and makes "N hours" count up', () => {
    expect(countify('Calls need 24 hours’ notice <b>')).toBe('Calls need <strong data-count="24">24</strong> hours’ notice &#60;b&#62;');
  });
});
