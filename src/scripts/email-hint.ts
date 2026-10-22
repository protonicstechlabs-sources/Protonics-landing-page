// Email checks in the browser (Admin v2 FR-103). Advisory: /api/enquiry and /api/review check again on submit.
type Checked = { ok?: boolean; error?: string; hint?: string };

export const checkEmail = (email: string): Promise<Checked> => {
  const body = new FormData();
  body.set('email', email);
  return fetch('/api/email-check', { method: 'POST', body }).then((r) => r.json()).catch(() => ({})); // offline: no hint
};

// "Did you mean gmail.com?" or "can't receive mail" under the field once the visitor leaves it.
export function emailHint(input: HTMLInputElement) {
  const note = document.createElement('span');
  note.className = 'help';
  note.id = `${input.id}-hint`;
  note.setAttribute('role', 'status');
  input.after(note);
  input.setAttribute('aria-describedby', [input.getAttribute('aria-describedby'), note.id].filter(Boolean).join(' '));
  input.addEventListener('change', async () => {
    note.textContent = '';
    if (!input.value.includes('@')) return;
    const out = await checkEmail(input.value);
    note.textContent = [out.ok === false && out.error, out.hint].filter(Boolean).join(' ');
  });
}
