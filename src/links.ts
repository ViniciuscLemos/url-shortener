import { randomInt } from 'node:crypto';

// lower case letters and digits, minus the ones that get mixed up when read aloud or by hand
const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';
const CODE_LENGTH = 7;

// paths the app itself uses, so nobody can take them as an alias
const RESERVED = new Set(['api', 'assets', 'stats', 'admin', 'login', 'health', 'index', 'favicon']);

/** 7 random characters from 32: about 34 billion codes, and nothing to learn from them (unlike 1, 2, 3...). */
export function randomCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

export type Check<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A custom name the way people type it: "Black Friday" or "promoção_natal" become
 * "black-friday" and "promocao-natal", since a link can't have spaces and an accent in it
 * turns into %C3%A7 when the link is shared.
 */
export function tidyAlias(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-{2,}/g, '-');
}

export function checkAlias(text: string): Check<string> {
  const alias = tidyAlias(text);
  if (!/^[a-z0-9][a-z0-9-]{2,31}$/.test(alias)) {
    return { ok: false, error: 'The custom name needs 3 to 32 letters, numbers or dashes, starting with a letter or number.' };
  }
  if (RESERVED.has(alias)) return { ok: false, error: `"${alias}" is used by the site itself, pick another one.` };
  return { ok: true, value: alias };
}

/**
 * Names to offer when the one asked for is taken: "natal" gives natal-2026, natal-2,
 * natal-3... and "natal-2" goes on from 3 instead of becoming natal-2-2. A long name is
 * cut so the ending fits in the 32 characters.
 */
export function similarNames(alias: string, year = new Date().getFullYear()): string[] {
  const numbered = /^(.+)-(\d{1,3})$/.exec(alias);
  const base = numbered ? numbered[1]! : alias;
  const first = numbered ? Number(numbered[2]) + 1 : 2;
  const endings = Array.from({ length: 8 }, (_, i) => String(first + i));
  // "natal-2025" is one year late, not a reason to offer natal-2025-2026
  if (/-20\d\d$/.test(base)) {
    const next = base.replace(/\d{4}$/, String(year));
    return [...(next === alias ? [] : [next]), ...endings.map((end) => withEnding(base, end))];
  }
  return [String(year), ...endings].map((end) => withEnding(base, end));
}

const withEnding = (base: string, end: string) => `${base.slice(0, 31 - end.length).replace(/-+$/, '')}-${end}`;

/**
 * A link copied out of a sentence brings the sentence with it: "see https://x.com/a." or
 * "(https://x.com/a)" or "<https://x.com/a>" from an email. The dot or bracket at the end
 * isn't part of the link, unless the link opened that bracket itself (Wikipedia's
 * "Java_(programming_language)" keeps its ")").
 */
export function tidyPasted(text: string): string {
  // a link never starts with these, so they can only be the sentence around it
  let raw = text.trim().replace(/^["'<(]+/, '');
  for (;;) {
    const last = raw.at(-1);
    if (last && '.,;:!?\'">'.includes(last)) raw = raw.slice(0, -1);
    else if (last === ')' && raw.split('(').length < raw.split(')').length) raw = raw.slice(0, -1);
    else return raw;
  }
}

export function checkUrl(text: string, ownHost: string): Check<string> {
  const raw = tidyPasted(text);
  if (!raw) return { ok: false, error: 'Paste a link to shorten.' };
  if (raw.length > 2048) return { ok: false, error: 'This link is too long (more than 2048 characters).' };

  // people paste "example.com/page" without the https all the time
  // ("localhost:3000/x" also looks like a scheme, so only "something://" or a known one counts)
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(javascript|data|vbscript|file|blob|mailto):/i.test(raw);
  const withScheme = hasScheme ? raw : `https://${raw}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return { ok: false, error: "That doesn't look like a link." };
  }
  // javascript:, data:, file: and friends would turn a short link into a way to attack someone
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: 'Only http and https links can be shortened.' };
  }
  if (!url.hostname.includes('.') && url.hostname !== 'localhost') {
    return { ok: false, error: "That doesn't look like a link." };
  }
  // a short link pointing to another short link of this site can loop forever
  if (url.host === ownHost) return { ok: false, error: "That's already a short link from here." };
  return { ok: true, value: url.href };
}

/**
 * The query of the short link goes on to the long one: /promo?utm_source=story lands with
 * utm_source=story, so one link can be told apart per post without making another. What the
 * long link already has wins, since the person who made it chose it.
 */
export function passQuery(target: string, query: Record<string, unknown>): string {
  const keys = Object.keys(query);
  if (!keys.length) return target;
  const url = new URL(target);
  for (const key of keys.slice(0, 20)) {
    const value = query[key];
    if (typeof value !== 'string' || url.searchParams.has(key)) continue;
    url.searchParams.set(key, value);
  }
  return url.href;
}

const MAX_AHEAD = 2 * 365 * 24 * 3600_000;

/** When the link stops working: a future moment up to two years ahead, or null for never. */
export function checkExpiry(value: unknown, now = new Date()): { ok: true; value: Date | null } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'The end date is a date like 2026-12-01 or an ISO time.' };
  // a plain date means the end of that day in São Paulo, which is how people think about "until the 1st"
  const at = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T23:59:59-03:00`) : new Date(value);
  if (Number.isNaN(at.getTime())) return { ok: false, error: 'The end date is a date like 2026-12-01 or an ISO time.' };
  if (at.getTime() <= now.getTime()) return { ok: false, error: 'The end date has to be in the future.' };
  if (at.getTime() - now.getTime() > MAX_AHEAD) return { ok: false, error: 'The end date can be at most two years ahead.' };
  return { ok: true, value: at };
}

/** When the link starts working: a future moment up to two years ahead, or null for right away. */
export function checkStart(value: unknown, now = new Date()): Check<Date | null> {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  // a plain date opens as that day begins in São Paulo, the other end of what checkExpiry does
  const text = typeof value === 'string' ? value : '';
  const at = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00-03:00`) : new Date(text);
  if (Number.isNaN(at.getTime())) return { ok: false, error: 'The opening date is a date like 2026-12-01 or an ISO time.' };
  if (at.getTime() <= now.getTime()) return { ok: false, error: 'The opening date has to be in the future. Leave it out and the link works right away.' };
  if (at.getTime() - now.getTime() > MAX_AHEAD) return { ok: false, error: 'The opening date can be at most two years ahead.' };
  return { ok: true, value: at };
}

/** A click count short enough for a badge: 940, 9,412, 12.3k, 1.2M. */
export function shortCount(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-US');
  const [size, unit] = n < 1_000_000 ? [1_000, 'k'] : [1_000_000, 'M'];
  // 12.0k reads worse than 12k, and 123.4k is longer than it needs to be
  const value = n / size;
  const text = value >= 100 ? Math.floor(value).toString() : (Math.floor(value * 10) / 10).toString();
  return text + unit;
}

const escapeXml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * A small "clicks | 1,234" image for a README or a blog post, in the style people already
 * know from the badges on GitHub. Text width is a guess (about 7px a character at 11px), the
 * same trick those badges use, which is close enough for digits and short words.
 */
export function badgeSvg(label: string, value: string): string {
  const width = (text: string) => Math.round(text.length * 6.8) + 12;
  const left = width(label);
  const right = width(value);
  const total = left + right;
  const l = escapeXml(label);
  const v = escapeXml(value);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img" aria-label="${l}: ${v}">` +
    `<title>${l}: ${v}</title>` +
    `<rect width="${left}" height="20" fill="#555"/><rect x="${left}" width="${right}" height="20" fill="#1a6b4c"/>` +
    `<g fill="#fff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">` +
    `<text x="${left / 2}" y="14">${l}</text><text x="${left + right / 2}" y="14">${v}</text></g></svg>`;
}

// The color of a QR code: six hex digits, dark enough against white for a phone camera to
// read it. The contrast is the WCAG formula; 4.5 is the line for text, and cameras are
// pickier than eyes about light colors, so the same line holds here.
export function qrColor(value: string | undefined): { ok: true; value: string } | { ok: false; error: string } {
  if (!value) return { ok: true, value: '#161513' };
  const hex = value.replace(/^#/, '').toLowerCase();
  if (!/^[0-9a-f]{6}$/.test(hex)) return { ok: false, error: 'The color looks like 1a6b4c (six hex digits).' };
  const channel = (i: number) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  const contrast = 1.05 / (light + 0.05);
  if (contrast < 4.5) return { ok: false, error: 'That color is too light: a phone camera may not read it on white.' };
  return { ok: true, value: `#${hex}` };
}
