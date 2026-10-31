// Homepage sections for the website editor (REQUIREMENTS §16). Shared by the page (server) and /admin (browser).
// A section is { id, style, visible, fields }. Each style is one of the pre-designed homepage blocks.

export type Kind = 'text' | 'textarea' | 'list' | 'pairs' | 'link' | 'image';
export type FieldSpec = { name: string; label: string; kind: Kind; max: number; help?: string };
export type Style = { label: string; once: boolean; fields: FieldSpec[] };
export type Section = { id: string; style: string; visible: boolean; fields: Record<string, any> };

const t = (name: string, label: string, max: number, help?: string): FieldSpec => ({ name, label, kind: 'text', max, help });
const area = (name: string, label: string, max: number): FieldSpec => ({ name, label, kind: 'textarea', max });

export const STYLES: Record<string, Style> = {
  hero: { label: 'Hero: headline, buttons, message board, benefits', once: true, fields: [
    t('title', 'Headline', 80), area('text', 'Supporting sentence', 220), t('button', 'Main button', 40),
    { name: 'benefits', label: 'Benefit tiles: one per line, "Title | text" (up to 4)', kind: 'pairs', max: 4 },
  ] },
  services: { label: 'Services overview', once: true, fields: [t('title', 'Heading', 80), area('text', 'Intro', 220)] },
  how: { label: 'How working with us goes', once: true, fields: [
    t('title', 'Heading', 80), area('text', 'Intro', 220),
    { name: 'steps', label: 'Steps: one per line, "Title | text" (up to 6). Numbers before "hours" count up.', kind: 'pairs', max: 6 },
  ] },
  products: { label: 'Products', once: true, fields: [t('title', 'Heading', 80)] },
  work: { label: 'Our Work (hidden while there are no posts)', once: true, fields: [t('title', 'Heading', 80)] },
  reviews: { label: 'Reviews', once: true, fields: [t('title', 'Heading', 80), area('cta', 'Invitation text', 220), t('button', 'Button', 40)] },
  marquee: { label: 'Moving banner', once: false, fields: [t('text', 'Banner text', 60)] },
  enquiry: { label: 'Enquiry form', once: true, fields: [
    t('title', 'Heading', 80), area('text', 'Intro', 220),
    { name: 'notes', label: 'Notes beside the form, one per line (up to 5)', kind: 'list', max: 5 },
  ] },
  text: { label: 'Text block', once: false, fields: [t('title', 'Heading', 80), area('text', 'Text', 1200)] },
  cta: { label: 'Call to action', once: false, fields: [
    t('title', 'Heading', 80), area('text', 'Text', 300), t('button', 'Button', 40),
    { name: 'link', label: 'Button link', kind: 'link', max: 300, help: 'A page on this site like /enquiry, or a full https:// address.' },
  ] },
  image: { label: 'Image', once: false, fields: [
    { name: 'src', label: 'Image', kind: 'image', max: 500, help: 'Upload a picture (JPG, PNG or WebP).' },
    t('alt', 'Describe the image for people who can’t see it', 200), t('caption', 'Caption', 200),
  ] },
};

const pairs = (rows: [string, string][]) => rows.map(([title, text]) => ({ title, text }));

// Today's homepage, used until something is published.
export const DEFAULT_SECTIONS: Section[] = [
  { id: 'hero', style: 'hero', visible: true, fields: {
    title: 'Helping businesses grow through technology.',
    text: 'We build AI agents, websites, apps and technical products that take repetitive work off your hands.',
    button: 'Tell us about your project',
    benefits: pairs([
      ['Automate repetitive work', 'Let software do the tasks you repeat every day.'],
      ['Reply to customers faster', 'Answers on WhatsApp and email, even after hours.'],
      ['Better digital experiences', 'Websites and apps your customers enjoy using.'],
      ['Solve practical problems', 'Technology picked for your business, not for show.'],
    ]),
  } },
  { id: 'services', style: 'services', visible: true, fields: {
    title: 'What we can build for you', text: 'Start with one thing or combine them. More services are added as Protonics grows.' } },
  { id: 'how', style: 'how', visible: true, fields: {
    title: 'How working with us goes', text: 'No login, no long forms. Ideas, scope and price are shared with you on WhatsApp.',
    steps: pairs([
      ['You tell us what you need', 'Use the form or WhatsApp.'],
      ['We review it', 'Every request is read by the team.'],
      ['We talk', 'A call or a meeting to understand the problem. Calls need 24 hours’ notice; meeting in person needs 36 hours, Chennai only.'],
      ['Ideas, scope and price', 'Shared with you on WhatsApp.'],
      ['Work starts', 'After you approve and pay the agreed advance.'],
    ]),
  } },
  { id: 'products', style: 'products', visible: true, fields: { title: 'Products' } },
  { id: 'work', style: 'work', visible: true, fields: { title: 'Our work' } },
  { id: 'reviews', style: 'reviews', visible: true, fields: {
    title: 'Reviews', cta: 'Worked with us or used something we built? Tell others how it went. No login needed.', button: 'Write a review' } },
  { id: 'marquee', style: 'marquee', visible: true, fields: { text: 'Have a project in mind? Let’s talk.' } },
  { id: 'enquiry', style: 'enquiry', visible: true, fields: {
    title: 'Tell us about your project', text: 'Three short steps. No login. We’ll review it and contact you.',
    notes: ['Calls need at least 24 hours’ notice.', 'In-person meetings need 36 hours’ notice, Chennai only.', 'Your requested time is confirmed by us personally.'],
  } },
];

export const emptyFields = (style: string) =>
  Object.fromEntries(STYLES[style].fields.map((f) => [f.name, f.kind === 'list' || f.kind === 'pairs' ? [] : '']));

// Only same-site paths, in-page anchors or https addresses: never javascript: or data: links.
export const safeLink = (v: string) => /^(\/(?!\/)[^\s]*|#[\w-]*|https:\/\/[^\s]+)$/.test(v);
const safeImage = (v: string) => /^https:\/\/[^\s"'<>]+$/.test(v);

// Returns a list of problems in plain words; empty means the sections can be published.
export function validate(sections: unknown): string[] {
  if (!Array.isArray(sections)) return ['The page content is damaged. Discard the draft and start again.'];
  const errors: string[] = [];
  if (sections.length > 30) errors.push('A page can have at most 30 sections.');
  const seen = new Set<string>();
  const ids = new Set<string>();
  sections.forEach((s: Section, i) => {
    const where = `Section ${i + 1}`;
    const style = STYLES[s?.style];
    if (!style) return errors.push(`${where} has an unknown style.`);
    if (typeof s.id !== 'string' || !/^[\w-]{1,40}$/.test(s.id) || ids.has(s.id)) errors.push(`${where} has a bad id.`);
    ids.add(s.id);
    if (style.once && seen.has(s.style)) errors.push(`${where}: “${style.label}” can only appear once.`);
    seen.add(s.style);
    for (const f of style.fields) {
      const v = s.fields?.[f.name];
      const label = `${where} (${style.label}), ${f.label.split(':')[0]}`;
      if (f.kind === 'list' || f.kind === 'pairs') {
        if (v != null && !Array.isArray(v)) { errors.push(`${label}: wrong format.`); continue; }
        if ((v ?? []).length > f.max) errors.push(`${label}: at most ${f.max}.`);
        for (const item of v ?? []) {
          const texts = f.kind === 'pairs' ? [item?.title, item?.text] : [item];
          if (texts.some((x) => typeof x !== 'string' || x.length > 400)) errors.push(`${label}: each line must be text under 400 characters.`);
        }
      } else {
        if (v != null && typeof v !== 'string') { errors.push(`${label}: wrong format.`); continue; }
        if ((v ?? '').length > f.max) errors.push(`${label}: at most ${f.max} characters.`);
        if (v && f.kind === 'link' && !safeLink(v)) errors.push(`${label}: use a page like /enquiry or a full https:// address.`);
        if (v && f.kind === 'image' && !safeImage(v)) errors.push(`${label}: the image address must start with https://.`);
      }
    }
    if (s.style === 'image' && s.fields?.src && !s.fields?.alt?.trim()) errors.push(`${where} (Image): describe the image for people who can’t see it.`);
  });
  return errors;
}

// Text for the page: escaped, with "24 hours"-style numbers wrapped so they count up.
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const countify = (s: string) => esc(s).replace(/\b(\d{1,3})(?= hours)/g, '<strong data-count="$1">$1</strong>');
