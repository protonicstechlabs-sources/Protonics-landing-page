// Sends a [data-api] form with fetch and shows field errors next to their fields (and a summary on top).
export function apiForm(form: HTMLFormElement, onOk: () => void) {
  const summary = form.querySelector<HTMLElement>('[data-summary]')!;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = form.querySelector<HTMLButtonElement>('[type="submit"]')!;
    form.querySelectorAll('.err').forEach((n) => n.remove());
    form.querySelectorAll('[aria-invalid]').forEach((n) => n.removeAttribute('aria-invalid'));
    summary.hidden = true;
    btn.disabled = true;
    try {
      const res = await fetch(form.action, { method: 'POST', body: new FormData(form) });
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; errors?: Record<string, string> };
      if (res.ok && out.ok) return onOk();
      if (out.errors) {
        let first: HTMLElement | null = null;
        for (const [name, msg] of Object.entries(out.errors)) {
          const input = form.querySelector<HTMLElement>(`[name="${name}"]`);
          const field = input?.closest('.field');
          if (!input || !field) continue;
          const id = `err-${name}`;
          field.insertAdjacentHTML('beforeend', `<span class="err" id="${id}"></span>`);
          field.querySelector(`#${id}`)!.textContent = msg;
          input.setAttribute('aria-invalid', 'true');
          input.setAttribute('aria-describedby', id);
          first ??= input;
        }
        form.dispatchEvent(new CustomEvent('invalid-fields', { detail: first }));
        summary.textContent = 'Please check the highlighted fields.';
      } else {
        summary.textContent = out.error ?? 'Something went wrong. Please try again.';
      }
      summary.hidden = false;
      summary.focus();
    } catch {
      summary.textContent = 'Could not reach the server. Check your connection and try again.';
      summary.hidden = false;
    } finally {
      btn.disabled = false;
      (window as any).turnstile?.reset();
    }
  });
}
