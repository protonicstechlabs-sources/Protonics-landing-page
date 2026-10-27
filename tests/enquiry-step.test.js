import { describe, expect, it } from 'vitest';
import { phoneProblem } from '../src/lib/enquiry-step.ts';

// Step 1 of the enquiry form checks the phone with the server's own rule (D113) before moving on,
// instead of the visitor finding out two steps later on submit (UI audit P1-10).
describe('enquiry step 1: phone check', () => {
  it('accepts a 10-digit Indian number and an international one', () => {
    expect(phoneProblem('IN', '98400 11111')).toBe('');
    expect(phoneProblem('GB', '7911 123456')).toBe('');
  });
  it('explains what is wrong with a short Indian number', () => {
    expect(phoneProblem('IN', '12345')).toMatch(/10 digits/);
  });
  it('asks for a number when the box is empty, and rejects letters', () => {
    expect(phoneProblem('IN', '')).toMatch(/Enter a phone number/);
    expect(phoneProblem('IN', '98400abcde')).toMatch(/digits only/);
  });
  it('treats an unknown country as India, like the server', () => {
    expect(phoneProblem('ZZ', '12345')).toMatch(/10 digits/);
  });
});
