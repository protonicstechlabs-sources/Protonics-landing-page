// The password rule for sign-up and password reset (DECISIONS D83): 8 to 72 characters. Supabase hashes passwords
// with bcrypt, which ignores anything after 72 bytes. Small on purpose: the browser pages import it.
export function passwordProblem(password: string, confirm?: string) {
  if (password.length < 8) return 'Use at least 8 characters.';
  if (new TextEncoder().encode(password).length > 72) return 'Use at most 72 characters.';
  if (confirm !== undefined && password !== confirm) return 'The two passwords don’t match.';
  return '';
}
