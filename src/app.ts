import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import QRCode from 'qrcode';
import type pg from 'pg';
import { ClickQueue, browserOf, deviceOf, isBot, referrerOf } from './clicks.ts';
import { RateLimit } from './limits.ts';
import { badgeSvg, checkAlias, checkExpiry, checkStart, checkUrl, passQuery, qrColor, randomCode, shortCount, similarNames } from './links.ts';
import { DEMO_LINKS } from './demo.ts';
import { BULK_MAX, readLines } from './bulk.ts';
import { newOwnerToken, ownerMatches } from './owner.ts';
import { checkPassword, hashPassword, passwordMatches } from './password.ts';
import { linkStats } from './stats.ts';

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

interface Link {
  id: number;
  code: string;
  url: string;
  created_at: Date;
  clicks: string;
  owner_token_hash: Buffer | null;
  disabled_at: Date | null;
  expires_at: Date | null;
  starts_at: Date | null;
  password_hash: string | null;
}

export interface Options {
  pool: pg.Pool;
  /** what goes in front of the code, e.g. https://trail.link */
  baseUrl: string;
  timezone?: string;
  clickFlushMs?: number;
  /** links one IP can make per 10 minutes (default 20) */
  linksPer10Min?: number;
  /** lists of many links one IP can send per 10 minutes (default 3, of up to 50 each) */
  listsPer10Min?: number;
  /** the public demo: the page shows the example links to someone who hasn't made any */
  demo?: boolean;
}

/**
 * The most used links stay in memory, so a redirect usually doesn't touch the database.
 * A Map keeps insertion order: reading an entry moves it to the end, the oldest goes first.
 */
interface Cached { id: number; url: string; startsAt: number | null; expiresAt: number | null; password: string | null }

class RecentLinks {
  private map = new Map<string, Cached>();
  constructor(private max = 1000) {}

  get(code: string) {
    const hit = this.map.get(code);
    if (hit) {
      this.map.delete(code);
      this.map.set(code, hit);
    }
    return hit;
  }

  forget(code: string) {
    this.map.delete(code);
  }

  set(code: string, link: Cached) {
    this.map.set(code, link);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}

export function buildApp(options: Options): FastifyInstance & { clicks: ClickQueue } {
  const { pool, baseUrl } = options;
  const ownHost = new URL(baseUrl).host;
  const app = Fastify({ logger: false, trustProxy: true });
  const clicks = new ClickQueue(pool, options.clickFlushMs ?? 2000, 200, options.timezone);
  const recent = new RecentLinks();
  // a shortener without a limit turns into a free tool for spam
  const limit = new RateLimit(options.linksPer10Min ?? 20, 10 * 60_000);
  const lists = new RateLimit(options.listsPer10Min ?? 3, 10 * 60_000);
  // guessing a link's password: a few tries per IP and link, then wait
  const tries = new RateLimit(10, 10 * 60_000);

  const waiting = (link: Link) => link.starts_at != null && link.starts_at.getTime() > Date.now();

  // a link behind a password, or one that hasn't opened yet, doesn't say where it goes, except
  // to whoever made it
  const view = (link: Link, owner = false) => ({
    code: link.code,
    shortUrl: `${baseUrl}/${link.code}`,
    url: (link.password_hash || waiting(link)) && !owner ? null : link.url,
    locked: link.password_hash != null,
    createdAt: link.created_at,
    clicks: Number(link.clicks),
    disabled: link.disabled_at != null,
    startsAt: link.starts_at,
    waiting: waiting(link),
    expiresAt: link.expires_at,
    expired: link.expires_at != null && link.expires_at.getTime() <= Date.now(),
  });

  app.register(fastifyStatic, { root: PUBLIC, prefix: '/assets/' });
  // the password page is a plain HTML form, so it works without JavaScript
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  // One insert: a name asked for (taken comes back as null), or a random code, tried again
  // on the rare collision among 34 billion. undefined when no code could be made.
  async function insertLink(url: string, alias: string | null, expiresAt: Date | null, ownerHash: Buffer, passwordHash: string | null, startsAt: Date | null = null) {
    for (let attempt = 0; attempt < (alias ? 1 : 5); attempt++) {
      const { rows } = await pool.query<Link>(
        `INSERT INTO links (code, url, owner_token_hash, expires_at, password_hash, starts_at) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (code) DO NOTHING RETURNING *`,
        [alias ?? randomCode(), url, ownerHash, expiresAt, passwordHash, startsAt],
      );
      if (rows[0]) return rows[0];
      if (alias) return null;
    }
    return undefined;
  }

  // a 409 with up to three names like the one asked for that are still free. Someone can take
  // one in the meantime, and then it's just another 409
  async function takenAnswer(alias: string) {
    const names = similarNames(alias);
    const { rows } = await pool.query<{ code: string }>('SELECT code FROM links WHERE code = ANY($1)', [names]);
    const used = new Set(rows.map((r) => r.code));
    return { error: `"${alias}" is taken, try another name.`, suggestions: names.filter((n) => !used.has(n)).slice(0, 3) };
  }

  app.get('/', (_req, reply) => reply.sendFile('index.html'));

  // for the host's health check and the ping that keeps the free instance awake
  app.get('/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  app.get('/api/config', async () => ({ examples: options.demo ? DEMO_LINKS.map((l) => l.code) : [] }));

  app.post<{ Body: { url?: unknown; alias?: unknown; startsAt?: unknown; expiresAt?: unknown; password?: unknown } }>('/api/links', async (req, reply) => {
    const wait = limit.take(req.ip);
    if (wait) {
      const minutes = Math.ceil(wait / 60_000);
      return reply.code(429).header('Retry-After', Math.ceil(wait / 1000))
        .send({ error: `That's a lot of links in a short time. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }
    const body = req.body ?? {};
    const url = checkUrl(typeof body.url === 'string' ? body.url : '', ownHost);
    if (!url.ok) return reply.code(400).send({ error: url.error });
    const expiry = checkExpiry(body.expiresAt);
    if (!expiry.ok) return reply.code(400).send({ error: expiry.error });
    const start = checkStart(body.startsAt);
    if (!start.ok) return reply.code(400).send({ error: start.error });
    if (neverOpens(start.value, expiry.value)) return reply.code(400).send({ error: NEVER_OPENS });
    const password = checkPassword(body.password);
    if (!password.ok) return reply.code(400).send({ error: password.error });
    let alias: string | null = null;
    if (typeof body.alias === 'string' && body.alias.trim()) {
      const checked = checkAlias(body.alias);
      if (!checked.ok) return reply.code(400).send({ error: checked.error });
      alias = checked.value;
    }
    const owner = newOwnerToken();
    const link = await insertLink(url.value, alias, expiry.value, owner.hash, password.value && hashPassword(password.value), start.value);
    if (link === null) return reply.code(409).send(await takenAnswer(alias!));
    if (!link) return reply.code(503).send({ error: 'Could not make a code right now, try again.' });
    return reply.code(201).send({ ...view(link, true), ownerToken: owner.token });
  });

  // A list of links in one go (a CSV from a spreadsheet, or lines pasted): each line made or
  // refused on its own, so one bad address doesn't stop the other 49. Each link gets its own
  // owner token, the same as one made by hand.
  app.post<{ Body: { text?: unknown; expiresAt?: unknown } }>('/api/links/bulk', async (req, reply) => {
    const body = req.body ?? {};
    const lines = readLines(typeof body.text === 'string' ? body.text : '');
    if (!lines.length) return reply.code(400).send({ error: 'No links in there: one per line, like example.com/page, name' });
    if (lines.length > BULK_MAX) return reply.code(400).send({ error: `At most ${BULK_MAX} links at a time (this has ${lines.length}).` });
    const expiry = checkExpiry(body.expiresAt);
    if (!expiry.ok) return reply.code(400).send({ error: expiry.error });
    const wait = lists.take(req.ip);
    if (wait) {
      const minutes = Math.ceil(wait / 60_000);
      return reply.code(429).header('Retry-After', Math.ceil(wait / 1000))
        .send({ error: `That's a lot of lists in a short time. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
    }
    const results = [];
    const asked = new Set<string>();
    for (const line of lines) {
      const url = checkUrl(line.url, ownHost);
      if (!url.ok) {
        results.push({ line: line.line, ok: false, input: line.url, error: url.error });
        continue;
      }
      let alias: string | null = null;
      if (line.alias) {
        const checked = checkAlias(line.alias);
        if (!checked.ok || asked.has(checked.value)) {
          results.push({ line: line.line, ok: false, input: line.url, error: checked.ok ? `"${checked.value}" is twice in the list.` : checked.error });
          continue;
        }
        alias = checked.value;
        asked.add(alias);
      }
      const owner = newOwnerToken();
      const link = await insertLink(url.value, alias, expiry.value, owner.hash, null);
      if (!link) {
        results.push({ line: line.line, ok: false, input: line.url, error: link === null ? `"${alias}" is taken.` : 'Could not make a code, try again.' });
        continue;
      }
      results.push({ line: line.line, ok: true, ...view(link, true), ownerToken: owner.token });
    }
    return { made: results.filter((r) => r.ok).length, links: results };
  });

  // The list of "your links" in one request instead of one per link: clicks so far and the
  // last 7 days of each, for the little bars next to them. Codes that don't exist are left out,
  // which is how the page learns a link is gone.
  app.get<{ Querystring: { codes?: string } }>('/api/links', async (req, reply) => {
    const codes = [...new Set((req.query.codes ?? '').toLowerCase().split(',').map((c) => c.trim()).filter(Boolean))];
    if (!codes.length) return reply.code(400).send({ error: 'Which links? Send ?codes=a,b,c' });
    if (codes.length > 50) return reply.code(400).send({ error: 'At most 50 links at a time.' });
    await clicks.flush();
    const { rows } = await pool.query<Link & { week: string[] }>(
      `SELECT l.*, ARRAY(
         SELECT COALESCE(s.clicks, 0)::text
         FROM generate_series((now() AT TIME ZONE $2)::date - 6, (now() AT TIME ZONE $2)::date, interval '1 day') AS d(day)
         LEFT JOIN link_days s ON s.link_id = l.id AND s.day = d.day::date
         ORDER BY d.day) AS week
       FROM links l WHERE l.code = ANY($1)`,
      [codes, options.timezone ?? 'America/Sao_Paulo'],
    );
    return rows.map((link) => ({ ...view(link), week: link.week.map(Number) }));
  });

  app.get<{ Params: { code: string }; Querystring: { days?: string } }>('/api/links/:code', async (req, reply) => {
    const { rows } = await pool.query<Link>('SELECT * FROM links WHERE code = $1', [req.params.code.toLowerCase()]);
    const link = rows[0];
    if (!link) return reply.code(404).send({ error: 'No short link with this name.' });
    // the clicks still waiting in the queue would make the numbers look behind
    await clicks.flush();
    const fresh = (await pool.query<Link>('SELECT * FROM links WHERE id = $1', [link.id])).rows[0]!;
    // whole days: ?days=7.5 used to reach Postgres, which has no half day to give back
    const days = Math.min(Math.max(Math.trunc(Number(req.query.days)) || 30, 1), 90);
    return { ...view(fresh, ownerMatches(req.headers.authorization, fresh.owner_token_hash)), stats: await linkStats(pool, fresh.id, Number(fresh.clicks), days, options.timezone) };
  });

  // Change where a link goes, or turn it off and on. Only with the token given when it was
  // made: there are no accounts, the browser that made the link is the owner.
  app.patch<{ Params: { code: string }; Body: { url?: unknown; disabled?: unknown; startsAt?: unknown; expiresAt?: unknown; password?: unknown; alias?: unknown } }>('/api/links/:code', async (req, reply) => {
    const code = req.params.code.toLowerCase();
    const { rows } = await pool.query<Link>('SELECT * FROM links WHERE code = $1', [code]);
    const link = rows[0];
    if (!link) return reply.code(404).send({ error: 'No short link with this name.' });
    if (!ownerMatches(req.headers.authorization, link.owner_token_hash)) {
      return reply.code(403).send({ error: 'Only the browser that made this link can change it.' });
    }
    const body = req.body ?? {};
    let target = link.url;
    if (body.url !== undefined) {
      const url = checkUrl(typeof body.url === 'string' ? body.url : '', ownHost);
      if (!url.ok) return reply.code(400).send({ error: url.error });
      target = url.value;
    }
    let disabledAt = link.disabled_at;
    if (body.disabled !== undefined) {
      if (typeof body.disabled !== 'boolean') return reply.code(400).send({ error: '"disabled" is true or false.' });
      disabledAt = body.disabled ? (link.disabled_at ?? new Date()) : null;
    }
    let expiresAt = link.expires_at;
    if (body.expiresAt !== undefined) {
      const expiry = checkExpiry(body.expiresAt);
      if (!expiry.ok) return reply.code(400).send({ error: expiry.error });
      expiresAt = expiry.value;
    }
    // null opens it right away
    let startsAt = link.starts_at;
    if (body.startsAt !== undefined) {
      const start = checkStart(body.startsAt);
      if (!start.ok) return reply.code(400).send({ error: start.error });
      startsAt = start.value;
    }
    if (neverOpens(startsAt, expiresAt)) return reply.code(400).send({ error: NEVER_OPENS });
    // a new password replaces the old one; null takes it off
    let passwordHash = link.password_hash;
    if (body.password !== undefined) {
      const password = checkPassword(body.password);
      if (!password.ok) return reply.code(400).send({ error: password.error });
      passwordHash = password.value && hashPassword(password.value);
    }
    // a new name, for the typo noticed after the link went out. The old name stops working,
    // so it's the owner's call (a QR code already printed keeps the old one)
    let newCode = link.code;
    if (body.alias !== undefined) {
      const checked = typeof body.alias === 'string' ? checkAlias(body.alias) : { ok: false as const, error: 'The new name is text.' };
      if (!checked.ok) return reply.code(400).send({ error: checked.error });
      newCode = checked.value;
    }
    let updated: Link;
    try {
      updated = (await pool.query<Link>(
        'UPDATE links SET url = $1, disabled_at = $2, expires_at = $3, password_hash = $4, code = $5, starts_at = $6 WHERE id = $7 RETURNING *',
        [target, disabledAt, expiresAt, passwordHash, newCode, startsAt, link.id])).rows[0]!;
    } catch (err) {
      if ((err as { code?: string }).code === '23505') return reply.code(409).send(await takenAnswer(newCode));
      throw err;
    }
    // the copy in memory would keep sending people to the old address (or the old name)
    recent.forget(code);
    return view(updated, true);
  });

  // Every click of a link as a CSV, to open in a spreadsheet: when (in the stats timezone),
  // where from, the device and the browser. Owner only, like changing it: the page of numbers
  // is public, but the list of every single visit is the owner's business.
  app.get<{ Params: { code: string } }>('/api/links/:code/clicks.csv', async (req, reply) => {
    const code = req.params.code.toLowerCase();
    const { rows } = await pool.query<Link>('SELECT * FROM links WHERE code = $1', [code]);
    const link = rows[0];
    if (!link) return reply.code(404).send({ error: 'No short link with this name.' });
    if (!ownerMatches(req.headers.authorization, link.owner_token_hash)) {
      return reply.code(403).send({ error: 'Only the browser that made this link can download its clicks.' });
    }
    await clicks.flush();
    const list = await pool.query<{ at: string; referrer: string | null; device: string; browser: string }>(
      `SELECT to_char(clicked_at AT TIME ZONE $2, 'YYYY-MM-DD HH24:MI:SS') AS at, referrer, device, browser
       FROM clicks WHERE link_id = $1 ORDER BY clicked_at, id`,
      [link.id, options.timezone ?? 'America/Sao_Paulo'],
    );
    const lines = ['time,from,device,browser', ...list.rows.map((r) =>
      [r.at, r.referrer ?? 'direct', r.device, r.browser].map(csvCell).join(','))];
    return reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${code}-clicks.csv"`)
      .send(lines.join('\r\n') + '\r\n');
  });

  // Deleting for good, clicks and all. Same token as changing it. The name is free again
  // afterwards, so "black-friday" can be made again next year.
  app.delete<{ Params: { code: string } }>('/api/links/:code', async (req, reply) => {
    const code = req.params.code.toLowerCase();
    const { rows } = await pool.query<Link>('SELECT * FROM links WHERE code = $1', [code]);
    const link = rows[0];
    if (!link) return reply.code(404).send({ error: 'No short link with this name.' });
    if (!ownerMatches(req.headers.authorization, link.owner_token_hash)) {
      return reply.code(403).send({ error: 'Only the browser that made this link can delete it.' });
    }
    await clicks.flush();
    await pool.query('DELETE FROM links WHERE id = $1', [link.id]);
    recent.forget(code);
    return reply.code(204).send();
  });

  // a QR code of the short link, for a poster or a menu on the table. The short link is
  // what goes in it, so the clicks from the QR are counted too. ?color= paints it in a brand
  // color (refused when it's too light to scan), and .png comes at the size asked for
  app.get<{ Params: { code: string; kind: string }; Querystring: { color?: string; size?: string } }>(
    '/api/links/:code/qr.:kind', async (req, reply) => {
      const kind = req.params.kind;
      if (kind !== 'svg' && kind !== 'png') return reply.code(404).send({ error: 'QR codes come as .svg or .png.' });
      const { rows } = await pool.query<{ code: string }>('SELECT code FROM links WHERE code = $1', [req.params.code.toLowerCase()]);
      if (!rows[0]) return reply.code(404).send({ error: 'No short link with this name.' });
      const color = qrColor(req.query.color);
      if (!color.ok) return reply.code(400).send({ error: color.error });
      const options = { margin: 2, errorCorrectionLevel: 'M' as const, color: { dark: color.value, light: '#ffffff' } };
      const url = `${baseUrl}/${rows[0].code}`;
      reply.header('Cache-Control', 'public, max-age=86400');
      if (kind === 'svg') return reply.type('image/svg+xml').send(await QRCode.toString(url, { ...options, type: 'svg' }));
      const size = Math.min(2048, Math.max(128, Number(req.query.size) || 1024));
      return reply.type('image/png').send(await QRCode.toBuffer(url, { ...options, type: 'png', width: size }));
    });

  // the total as a small image, to put in a README or a post: ![clicks](.../badge.svg).
  // Only the total, which the numbers page already shows to anyone, so no token
  app.get<{ Params: { code: string }; Querystring: { label?: string } }>('/api/links/:code/badge.svg', async (req, reply) => {
    const label = (req.query.label ?? 'clicks').trim();
    if (!label || label.length > 24) return reply.code(400).send({ error: 'The label has 1 to 24 characters.' });
    const { rows } = await pool.query<{ clicks: string }>('SELECT clicks FROM links WHERE code = $1', [req.params.code.toLowerCase()]);
    if (!rows[0]) return reply.code(404).send({ error: 'No short link with this name.' });
    // GitHub keeps its own copy of README images, so a few minutes stale is the best it gets anyway
    reply.header('Cache-Control', 'public, max-age=300');
    return reply.type('image/svg+xml').send(badgeSvg(label, shortCount(Number(rows[0].clicks))));
  });

  // a + at the end (trail.app/abc+) shows where the link goes instead of going there, for
  // whoever wants to look before clicking. No click is counted
  // the link behind a code, or the page to answer instead (not there, off, ended)
  async function lookUp(code: string): Promise<Cached | { status: number; page: string }> {
    let link = recent.get(code);
    if (!link) {
      const { rows } = await pool.query<{ id: string; url: string; disabled_at: Date | null; expires_at: Date | null; starts_at: Date | null; password_hash: string | null }>(
        'SELECT id, url, disabled_at, expires_at, starts_at, password_hash FROM links WHERE code = $1', [code]);
      if (!rows[0]) return { status: 404, page: notFoundPage(baseUrl) };
      // turned off: 410 Gone, and not kept in memory, so turning it back on works right away
      if (rows[0].disabled_at) return { status: 410, page: offPage(baseUrl) };
      link = { id: Number(rows[0].id), url: rows[0].url, startsAt: rows[0].starts_at?.getTime() ?? null, expiresAt: rows[0].expires_at?.getTime() ?? null, password: rows[0].password_hash };
      recent.set(code, link);
    }
    // past its end date: gone, and no click counted. The copy in memory knows the date too
    if (link.expiresAt != null && Date.now() >= link.expiresAt) return { status: 410, page: expiredPage(baseUrl) };
    // not open yet: a 404 for now, with the day it opens but not where it goes
    if (link.startsAt != null && Date.now() < link.startsAt) {
      return { status: 404, page: waitingPage(baseUrl, new Date(link.startsAt), options.timezone ?? 'America/Sao_Paulo') };
    }
    return link;
  }

  const count = (link: Cached, ua: string | undefined, referer: string | undefined) => {
    if (!isBot(ua)) {
      clicks.add({ linkId: link.id, at: new Date(), referrer: referrerOf(referer), device: deviceOf(ua!), browser: browserOf(ua!) });
    }
  };

  app.get<{ Params: { code: string }; Querystring: Record<string, unknown> }>('/:code', async (req, reply) => {
    const preview = req.params.code.endsWith('+');
    const code = (preview ? req.params.code.slice(0, -1) : req.params.code).toLowerCase();
    const link = await lookUp(code);
    // no-store: whoever came a minute too early must not get the same page again from their browser
    if ('page' in link) return reply.code(link.status).header('Cache-Control', 'no-store').type('text/html').send(link.page);
    reply.header('Cache-Control', 'private, max-age=0');
    // behind a password: the form, and the click counts once it's opened. The page carries
    // where the visit came from, so the numbers still say Instagram and not "this site"
    if (link.password) {
      if (preview) return reply.type('text/html').send(lockedPreviewPage(baseUrl, code));
      return reply.type('text/html').send(passwordPage(baseUrl, code, req.headers.referer ?? ''));
    }
    if (preview) return reply.type('text/html').send(previewPage(baseUrl, code, link.url));
    count(link, req.headers['user-agent'], req.headers.referer);
    // 302 and not 301: a browser keeps a 301 forever and stops asking, so later clicks
    // wouldn't be counted (and the link could never point somewhere else)
    return reply.redirect(passQuery(link.url, req.query ?? {}), 302);
  });

  app.post<{ Params: { code: string }; Body: { password?: string; from?: string } }>('/:code', async (req, reply) => {
    const code = req.params.code.toLowerCase();
    const link = await lookUp(code);
    if ('page' in link) return reply.code(link.status).type('text/html').send(link.page);
    if (!link.password) return reply.redirect(`/${code}`, 303);
    const from = req.body?.from ?? '';
    reply.header('Cache-Control', 'no-store');
    if (tries.take(`${req.ip} ${code}`)) {
      return reply.code(429).type('text/html').send(passwordPage(baseUrl, code, from, 'Too many tries. Wait a few minutes and try again.'));
    }
    if (!passwordMatches(req.body?.password, link.password)) {
      return reply.code(401).type('text/html').send(passwordPage(baseUrl, code, from, "That's not the password."));
    }
    count(link, req.headers['user-agent'], from || undefined);
    // 303: the browser follows it with a GET, and going back doesn't send the form again
    return reply.redirect(link.url, 303);
  });

  app.addHook('onClose', async () => {
    await clicks.flush();
  });

  return Object.assign(app, { clicks });
}

function notFoundPage(baseUrl: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link not found</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing"><p class="kicker">404</p><h1>This short link doesn't exist.</h1>
<p>It may have been typed wrong. <a href="${baseUrl}/">Make a new one</a></p></main></body></html>`;
}

// quotes around anything with a comma or a quote, and a leading = + - @ neutralized so a
// spreadsheet doesn't run it as a formula (a referrer can be anything someone sends)
function csvCell(value: string): string {
  const safe = /^[=+\-@]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function expiredPage(baseUrl: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link ended</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing"><p class="kicker">410</p><h1>This short link has ended.</h1>
<p>It was made to work until a date, and that date has passed. <a href="${baseUrl}/">Make your own</a></p></main></body></html>`;
}

// a link that ends before it opens would never work, which nobody means to make
const NEVER_OPENS = 'The link would end before it opens. Check the two dates.';
const neverOpens = (startsAt: Date | null, expiresAt: Date | null) => startsAt != null && expiresAt != null && startsAt >= expiresAt;

function waitingPage(baseUrl: string, opens: Date, timeZone: string): string {
  const day = opens.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone });
  const time = opens.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone });
  // midnight is just "that day"
  const when = time === '00:00' ? day : `${day} at ${time}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Not open yet</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing"><p class="kicker">Not yet</p><h1>This short link opens on ${when}.</h1>
<p>Come back then, the same link will work. <a href="${baseUrl}/">Make your own</a></p></main></body></html>`;
}

function offPage(baseUrl: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link turned off</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing"><p class="kicker">410</p><h1>This short link was turned off.</h1>
<p>Whoever made it switched it off, so it doesn't lead anywhere for now. <a href="${baseUrl}/">Make your own</a></p></main></body></html>`;
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function passwordPage(baseUrl: string, code: string, from: string, error = ''): string {
  const shortHost = new URL(baseUrl).host;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(shortHost)}/${escapeHtml(code)} asks for a password</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing locked"><p class="kicker">${escapeHtml(shortHost)}/${escapeHtml(code)}</p>
<h1>This link asks for a password.</h1><p class="muted">Whoever sent it to you should have it too.</p>
<form method="post" action="/${escapeHtml(code)}" class="lock-form">
<label for="password">Password</label>
<span class="lock-row"><input id="password" name="password" type="password" required autofocus autocomplete="off"${error ? ' aria-invalid="true" aria-describedby="lock-error"' : ''}>
<button type="submit" class="go">Open</button></span>
<input type="hidden" name="from" value="${escapeHtml(from)}">
${error ? `<p class="error" id="lock-error" role="alert">${escapeHtml(error)}</p>` : ''}
</form></main></body></html>`;
}

function lockedPreviewPage(baseUrl: string, code: string): string {
  const shortHost = new URL(baseUrl).host;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Where ${escapeHtml(shortHost)}/${escapeHtml(code)} goes</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing preview"><p class="kicker">${escapeHtml(shortHost)}/${escapeHtml(code)}</p>
<h1>Behind a password.</h1><p>Where it goes is only shown once the password is in. <a href="/${escapeHtml(code)}">Open it</a></p></main></body></html>`;
}

function previewPage(baseUrl: string, code: string, url: string): string {
  const host = new URL(url).hostname.replace(/^www\./, '');
  const shortHost = new URL(baseUrl).host;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Where ${escapeHtml(shortHost)}/${escapeHtml(code)} goes</title><link rel="stylesheet" href="/assets/styles.css"></head>
<body><main class="wrap missing preview"><p class="kicker">${escapeHtml(shortHost)}/${escapeHtml(code)} goes to</p>
<h1>${escapeHtml(host)}</h1><p class="preview-url">${escapeHtml(url)}</p>
<p><a class="go preview-go" href="${escapeHtml(url)}" rel="noopener noreferrer">Go there</a></p>
<p class="muted">You're seeing this because the link ended in +. Without it, it takes you straight there.</p></main></body></html>`;
}
