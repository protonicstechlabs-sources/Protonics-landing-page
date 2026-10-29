// Emailed codes for sign-in, sign-up and password reset (DECISIONS D133): 6 digits, valid 10 minutes (Supabase →
// Email OTP Expiration 600), and Supabase sends at most one email per address per minute. Small on purpose: the
// browser pages import it.
export const CODE_MINUTES = 10;
export const RESEND_SECONDS = 60;

// People paste "123 456", "123-456" or a whole line from the email.
export const cleanCode = (text: string) => text.replace(/\D/g, '').slice(0, 6);

// Supabase answers a wrong code and an expired code the same way ("Token has expired or is invalid"), so the time
// since the code was sent tells them apart.
export function codeError(error: { status?: number }, sentAt: number, now = Date.now()) {
  if (error.status === 429) return 'Too many tries. Please wait a few minutes, then send a new code.';
  if (now - sentAt > CODE_MINUTES * 60e3) return 'That code has expired. Please send a new code.';
  return 'That code isn’t right. Check the latest email, or send a new code.';
}
