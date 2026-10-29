import { cleanCode, RESEND_SECONDS } from '../lib/login-code';

// Code boxes keep only the digits as people type or paste (DECISIONS D133).
export function codeBox(input: HTMLInputElement) {
  input.addEventListener('input', () => { input.value = cleanCode(input.value); });
}

// "Send a new code" waits a minute between sends, the same as Supabase, and shows how long is left.
export function coolDown(button: HTMLButtonElement) {
  const label = (button.dataset.label ??= button.textContent ?? '');
  clearTimeout(Number(button.dataset.timer));
  let left = RESEND_SECONDS;
  button.disabled = true;
  const tick = () => {
    if (left <= 0) { button.disabled = false; button.textContent = label; return; }
    button.textContent = `${label} (${left--} s)`;
    button.dataset.timer = String(setTimeout(tick, 1000));
  };
  tick();
}
