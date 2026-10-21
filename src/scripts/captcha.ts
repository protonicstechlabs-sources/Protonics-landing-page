// Supabase Auth's captcha (DECISIONS D81). Once it is switched on in Supabase, every sign-up, password sign-in and
// emailed-code request needs a fresh Cloudflare Turnstile token. The widget stays invisible unless Cloudflare wants
// the visitor to tick it. Without a site key (local preview) no token is sent; while the captcha is off in
// Supabase, a token is simply ignored.
declare const turnstile: {
  render(el: HTMLElement, o: Record<string, unknown>): string;
  execute(id: string): void;
  reset(id: string): void;
};
const key = document.querySelector<HTMLMetaElement>('meta[name="turnstile"]')?.content;
let loading: Promise<void> | null = null;
let widget: string | null = null;
let settle: ((token?: string) => void) | null = null;

const load = () => (loading ??= new Promise<void>((resolve) => {
  const s = Object.assign(document.createElement('script'), { src: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit', async: true });
  s.onload = s.onerror = () => resolve();
  document.head.append(s);
}));
if (key) load(); // fetch the script early, so the first token comes quickly

// `place` must stay visible while the visitor moves between steps, in case Cloudflare asks them to tick the box.
export async function captchaToken(place: HTMLElement): Promise<string | undefined> {
  if (!key) return undefined;
  await load();
  if (typeof turnstile === 'undefined') return undefined;
  return new Promise((resolve) => {
    const timer = setTimeout(() => settle?.(undefined), 30000);
    settle = (token) => { clearTimeout(timer); settle = null; resolve(token); };
    if (widget) turnstile.reset(widget);
    else widget = turnstile.render(place.appendChild(document.createElement('div')), {
      sitekey: key, execution: 'execute', appearance: 'interaction-only',
      callback: (token: string) => settle?.(token), 'error-callback': () => settle?.(undefined),
    });
    turnstile.execute(widget);
  });
}

export const captchaFailed = (message = '') => /captcha/i.test(message);
