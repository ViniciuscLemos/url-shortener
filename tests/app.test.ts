import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { browserOf, deviceOf, isBot, referrerOf } from '../src/clicks.ts';
import { RateLimit } from '../src/limits.ts';
import { readLines } from '../src/bulk.ts';
import { badgeSvg, checkAlias, checkUrl, passQuery, randomCode, shortCount, similarNames, tidyAlias, tidyPasted } from '../src/links.ts';
import { hashPassword, passwordMatches } from '../src/password.ts';
import { startDatabase } from './db.ts';

const BASE = 'http://sho.rt';
const CHROME_PHONE = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36';
const FIREFOX_PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0';

let db: Awaited<ReturnType<typeof startDatabase>>;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  db = await startDatabase();
  // clicks only go to the database when the test flushes them
  // a high link limit here: the limit has its own test, with its own app
  app = buildApp({ pool: db.pool, baseUrl: BASE, clickFlushMs: 0, linksPer10Min: 1000 });
  await app.ready();
}, 120_000);

afterAll(async () => {
  await app?.close();
  await db?.stop();
});

beforeEach(async () => {
  // clicks left in the queue by the test before would land on the new links (ids restart at 1)
  await app.clicks.flush();
  await db.clear();
});

const shorten = (body: object) => app.inject({ method: 'POST', url: '/api/links', payload: body });
const visit = (code: string, headers: Record<string, string> = { 'user-agent': FIREFOX_PC }) =>
  app.inject({ method: 'GET', url: `/${code}`, headers });

describe('changing a link later', () => {
  const change = (code: string, body: object, token?: string) => app.inject({
    method: 'PATCH', url: `/api/links/${code}`, payload: body,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  it('whoever made it can point it somewhere else, and the next click goes there', async () => {
    const link = (await shorten({ url: 'https://old.example.com' })).json();
    expect(link.ownerToken).toMatch(/^[\w-]{32}$/);
    expect((await visit(link.code)).headers.location).toBe('https://old.example.com/');

    const res = await change(link.code, { url: 'new.example.com/page' }, link.ownerToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().url).toBe('https://new.example.com/page');
    // the link was in memory after the first visit, and that copy has to go
    expect((await visit(link.code)).headers.location).toBe('https://new.example.com/page');
  });

  it('can get a new name, and the old one stops working', async () => {
    const link = (await shorten({ url: 'https://example.com', alias: 'blak-friday' })).json();
    await visit('blak-friday');
    await shorten({ url: 'https://other.example.com', alias: 'taken' });

    const res = await change('blak-friday', { alias: 'Black Friday' }, link.ownerToken);
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe('black-friday');
    expect((await visit('black-friday')).headers.location).toBe('https://example.com/');
    expect((await visit('blak-friday')).statusCode).toBe(404);
    // the click before the rename stays with the link, next to the one after it
    await app.clicks.flush();
    expect((await app.inject({ method: 'GET', url: '/api/links/black-friday' })).json().clicks).toBe(2);

    const clash = await change('black-friday', { alias: 'taken' }, link.ownerToken);
    expect(clash.statusCode).toBe(409);
    expect(clash.json().suggestions).toContain('taken-2');
    expect((await change('black-friday', { alias: 42 }, link.ownerToken)).statusCode).toBe(400);
    expect((await change('black-friday', { alias: 'other' })).statusCode).toBe(403);
  });

  it('nobody else can, and the token never comes back in a read', async () => {
    const link = (await shorten({ url: 'https://example.com' })).json();
    expect((await change(link.code, { url: 'https://evil.example' })).statusCode).toBe(403);
    expect((await change(link.code, { url: 'https://evil.example' }, 'guess')).statusCode).toBe(403);
    const read = (await app.inject({ method: 'GET', url: `/api/links/${link.code}` })).json();
    expect(read.ownerToken).toBeUndefined();
    expect(JSON.stringify(read)).not.toContain(link.ownerToken);
  });

  it('turned off answers 410 without counting, and comes back on', async () => {
    const link = (await shorten({ url: 'https://example.com' })).json();
    await visit(link.code);
    const off = await change(link.code, { disabled: true }, link.ownerToken);
    expect(off.json().disabled).toBe(true);

    const gone = await visit(link.code);
    expect(gone.statusCode).toBe(410);
    expect(gone.body).toContain('turned off');
    await app.clicks.flush();
    expect((await app.inject({ method: 'GET', url: `/api/links/${link.code}` })).json().clicks).toBe(1);

    await change(link.code, { disabled: false }, link.ownerToken);
    expect((await visit(link.code)).statusCode).toBe(302);
  });

  it('whoever made it can delete it, clicks and all, and the name is free again', async () => {
    const link = (await shorten({ url: 'https://example.com', alias: 'old-promo' })).json();
    await visit(link.code);
    const remove = (token?: string) => app.inject({
      method: 'DELETE', url: `/api/links/${link.code}`, headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    expect((await remove()).statusCode).toBe(403);
    // the click still in the queue goes in before the delete, so nothing fails later
    expect((await remove(link.ownerToken)).statusCode).toBe(204);
    expect((await visit(link.code)).statusCode).toBe(404);
    const left = await db.pool.query('SELECT (SELECT count(*) FROM clicks) + (SELECT count(*) FROM link_days) AS n');
    expect(Number(left.rows[0].n)).toBe(0);
    expect((await shorten({ url: 'https://example.com/2027', alias: 'old-promo' })).statusCode).toBe(201);
  });

  it('a click waiting for a link deleted meanwhile doesn\'t take the batch down', async () => {
    const a = (await shorten({ url: 'https://a.example.com' })).json();
    const b = (await shorten({ url: 'https://b.example.com' })).json();
    await visit(a.code);
    await visit(b.code);
    await db.pool.query('DELETE FROM links WHERE code = $1', [a.code]);
    await app.clicks.flush();
    expect((await app.inject({ method: 'GET', url: `/api/links/${b.code}` })).json().clicks).toBe(1);
  });

  it('a link with an end date stops on its own, and the date can change', async () => {
    const soon = new Date(Date.now() + 60_000).toISOString();
    const link = (await shorten({ url: 'https://sale.example.com', expiresAt: soon })).json();
    expect(link.expiresAt).toBe(soon);
    expect(link.expired).toBe(false);
    expect((await visit(link.code)).statusCode).toBe(302);
    // moved to the past by hand, like the date arriving: the copy in memory has to see it too
    await db.pool.query("UPDATE links SET expires_at = now() - interval '1 second' WHERE code = $1", [link.code]);
    await change(link.code, { expiresAt: null }, link.ownerToken);
    expect((await visit(link.code)).statusCode).toBe(302);
    await db.pool.query("UPDATE links SET expires_at = now() - interval '1 second' WHERE code = $1", [link.code]);
    await change(link.code, { url: 'https://sale.example.com/' }, link.ownerToken);
    const gone = await visit(link.code);
    expect(gone.statusCode).toBe(410);
    expect(gone.body).toContain('has ended');
    await app.clicks.flush();
    expect((await app.inject({ method: 'GET', url: `/api/links/${link.code}` })).json()).toMatchObject({ clicks: 2, expired: true });
  });

  it('a link with an opening date waits for it, without saying where it goes', async () => {
    const year = new Date().getFullYear() + 1;
    const link = (await shorten({ url: 'https://launch.example.com', startsAt: `${year}-12-05`, alias: 'launch' })).json();
    expect(link).toMatchObject({ waiting: true, startsAt: `${year}-12-05T03:00:00.000Z`, url: 'https://launch.example.com/' });
    for (const code of ['launch', 'launch+']) {
      const early = await visit(code);
      expect(early.statusCode).toBe(404);
      expect(early.headers['cache-control']).toBe('no-store');
      expect(early.body).toContain(`opens on December 5, ${year}.`);
      expect(early.body).not.toContain('launch.example.com');
    }
    const numbers = async () => (await app.inject({ method: 'GET', url: '/api/links/launch' })).json();
    expect(await numbers()).toMatchObject({ url: null, waiting: true, locked: false, clicks: 0 });

    // the date arriving, moved by hand in the database while the link is in memory: the patch
    // drops that copy
    await db.pool.query("UPDATE links SET starts_at = now() - interval '1 second' WHERE code = 'launch'");
    await change('launch', { url: 'https://launch.example.com/' }, link.ownerToken);
    expect((await visit('launch')).headers.location).toBe('https://launch.example.com/');
    await app.clicks.flush();
    expect(await numbers()).toMatchObject({ url: 'https://launch.example.com/', waiting: false, clicks: 1 });
  });

  it('a link in memory opens by itself when the moment comes', async () => {
    const startsAt = new Date(Date.now() + 1500).toISOString();
    const link = (await shorten({ url: 'https://launch.example.com', startsAt })).json();
    expect((await visit(link.code)).statusCode).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 1600));
    expect((await visit(link.code)).statusCode).toBe(302);
  });

  it('the owner can open it early, and the two dates have to fit', async () => {
    const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
    const link = (await shorten({ url: 'https://a.example.com', startsAt: day(5), expiresAt: day(9) })).json();
    expect((await visit(link.code)).statusCode).toBe(404);
    expect((await change(link.code, { startsAt: day(20) }, link.ownerToken)).json().error).toContain('end before it opens');
    expect((await change(link.code, { expiresAt: day(3) }, link.ownerToken)).statusCode).toBe(400);
    expect((await change(link.code, { startsAt: null }, link.ownerToken)).json()).toMatchObject({ startsAt: null, waiting: false });
    expect((await visit(link.code)).statusCode).toBe(302);

    for (const startsAt of ['2020-01-01', 'friday', '2099-01-01', 5]) {
      expect((await shorten({ url: 'https://a.example.com', startsAt })).statusCode).toBe(400);
    }
    expect((await shorten({ url: 'https://a.example.com', startsAt: day(9), expiresAt: day(5) })).statusCode).toBe(400);
    // opening and ending on the same day is a link for that one day
    expect((await shorten({ url: 'https://a.example.com', startsAt: day(5), expiresAt: day(5) })).statusCode).toBe(201);
  });

  it('the owner downloads every click as a CSV', async () => {
    const link = (await shorten({ url: 'https://example.com' })).json();
    await visit(link.code, { 'user-agent': CHROME_PHONE, referer: 'https://www.instagram.com/p/1' });
    await visit(link.code);
    const csv = (token?: string) => app.inject({
      method: 'GET', url: `/api/links/${link.code}/clicks.csv`, headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    expect((await csv()).statusCode).toBe(403);
    const res = await csv(link.ownerToken);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    const lines = res.body.trim().split('\r\n');
    expect(lines[0]).toBe('time,from,device,browser');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2},instagram\.com,phone,Chrome$/);
    expect(lines[2]).toContain(',direct,computer,Firefox');
  });

  it('the end date has to make sense', async () => {
    expect((await shorten({ url: 'https://a.example.com', expiresAt: '2020-01-01' })).statusCode).toBe(400);
    expect((await shorten({ url: 'https://a.example.com', expiresAt: 'friday' })).statusCode).toBe(400);
    expect((await shorten({ url: 'https://a.example.com', expiresAt: '2099-01-01' })).statusCode).toBe(400);
    // a plain date runs until the end of that day in São Paulo
    const day = new Date(Date.now() + 5 * 864e5).toISOString().slice(0, 10);
    const ok = (await shorten({ url: 'https://a.example.com', expiresAt: day })).json();
    expect(new Date(ok.expiresAt).toISOString()).toBe(new Date(`${day}T23:59:59-03:00`).toISOString());
  });

  it('the new address goes through the same checks', async () => {
    const link = (await shorten({ url: 'https://example.com' })).json();
    expect((await change(link.code, { url: 'javascript:alert(1)' }, link.ownerToken)).statusCode).toBe(400);
    expect((await change(link.code, { url: `${BASE}/loop` }, link.ownerToken)).statusCode).toBe(400);
    expect((await change(link.code, { disabled: 'yes' }, link.ownerToken)).statusCode).toBe(400);
    expect((await change('nope', { disabled: true }, link.ownerToken)).statusCode).toBe(404);
  });
});

describe('making links', () => {
  it('shortens a link and redirects with 302', async () => {
    const res = await shorten({ url: 'https://example.com/a/very/long/path?with=query' });
    expect(res.statusCode).toBe(201);
    const link = res.json();
    expect(link.code).toMatch(/^[a-z2-9]{7}$/);
    expect(link.shortUrl).toBe(`${BASE}/${link.code}`);

    const hop = await visit(link.code);
    expect(hop.statusCode).toBe(302);
    expect(hop.headers.location).toBe('https://example.com/a/very/long/path?with=query');
    const tagged = await visit(`${link.code}?utm_source=story&with=other`);
    expect(tagged.headers.location).toBe('https://example.com/a/very/long/path?with=query&utm_source=story');
  });

  it('adds https when it was left out', async () => {
    expect((await shorten({ url: 'example.com/page' })).json().url).toBe('https://example.com/page');
  });

  it('custom names, case insensitive, and taken ones are refused', async () => {
    expect((await shorten({ url: 'https://example.com', alias: 'Black-Friday' })).json().code).toBe('black-friday');
    expect((await visit('BLACK-friday')).statusCode).toBe(302);
    const taken = await shorten({ url: 'https://other.com', alias: 'black-friday' });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toContain('taken');
  });

  it('a taken name comes back with free ones like it, and they work', async () => {
    const year = new Date().getFullYear();
    for (const alias of ['natal', 'natal-2']) await shorten({ url: 'https://example.com', alias });
    const { suggestions } = (await shorten({ url: 'https://example.com', alias: 'Natal' })).json();
    expect(suggestions).toEqual([`natal-${year}`, 'natal-3', 'natal-4']);
    expect((await shorten({ url: 'https://example.com', alias: suggestions[0] })).statusCode).toBe(201);
  });

  it('similar names go on from a number, move a year and always pass the name check', () => {
    expect(similarNames('natal', 2026).slice(0, 3)).toEqual(['natal-2026', 'natal-2', 'natal-3']);
    expect(similarNames('natal-2', 2026).slice(0, 3)).toEqual(['natal-2026', 'natal-3', 'natal-4']);
    expect(similarNames('natal-2025', 2026).slice(0, 2)).toEqual(['natal-2026', 'natal-2025-2']);
    expect(similarNames('natal-2026', 2026).slice(0, 2)).toEqual(['natal-2026-2', 'natal-2026-3']);
    for (const alias of ['a'.repeat(32), `${'a'.repeat(26)}-bcdef`, '1-2', 'abc']) {
      for (const name of similarNames(alias, 2026)) {
        expect(checkAlias(name), name).toEqual({ ok: true, value: name });
        expect(name).not.toBe(alias);
      }
    }
  });

  it('refuses what would be dangerous or loop', async () => {
    for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'file:///etc/passwd', `${BASE}/abc`, 'not a link', '']) {
      expect((await shorten({ url })).statusCode, url).toBe(400);
    }
    for (const alias of ['api', 'ab', 'has/slash', '-start', 'x'.repeat(33)]) {
      expect((await shorten({ url: 'https://example.com', alias })).statusCode, alias).toBe(400);
    }
  });

  it('one IP can only make so many links in a row', async () => {
    const strict = buildApp({ pool: db.pool, baseUrl: BASE, clickFlushMs: 0, linksPer10Min: 3 });
    const make = (ip: string) => strict.inject({ method: 'POST', url: '/api/links', payload: { url: 'https://example.com' }, remoteAddress: ip });
    for (let i = 0; i < 3; i++) expect((await make('10.0.0.1')).statusCode).toBe(201);
    const blocked = await make('10.0.0.1');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error).toContain('Try again in 10 minutes');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(590);
    expect((await make('10.0.0.2')).statusCode).toBe(201);
    await strict.close();
  });

  it('gives a QR code of the short link', async () => {
    const { code } = (await shorten({ url: 'https://example.com', alias: 'menu' })).json();
    const qr = await app.inject({ method: 'GET', url: `/api/links/${code}/qr.svg` });
    expect(qr.statusCode).toBe(200);
    expect(qr.headers['content-type']).toContain('image/svg+xml');
    expect(qr.body).toMatch(/^<svg[\s\S]*<path/);
    expect((await app.inject({ method: 'GET', url: '/api/links/nope123/qr.svg' })).statusCode).toBe(404);
    // a brand color, a PNG at the size asked for, and colors too light to scan refused
    const green = await app.inject({ method: 'GET', url: `/api/links/${code}/qr.svg?color=1a6b4c` });
    expect(green.body).toContain('#1a6b4c');
    const png = await app.inject({ method: 'GET', url: `/api/links/${code}/qr.png?size=300` });
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    expect(png.rawPayload.readUInt32BE(16)).toBe(300);
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}/qr.svg?color=ffee88` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}/qr.svg?color=red` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}/qr.gif` })).statusCode).toBe(404);
  });

  it('a clicks badge for a README', async () => {
    const { code } = (await shorten({ url: 'https://example.com', alias: 'my-repo' })).json();
    await visit(code);
    await visit(code);
    await app.clicks.flush();
    const badge = await app.inject({ method: 'GET', url: `/api/links/${code}/badge.svg` });
    expect(badge.statusCode).toBe(200);
    expect(badge.headers['content-type']).toContain('image/svg+xml');
    expect(badge.body).toContain('aria-label="clicks: 2"');
    // a label of your own, escaped, and the checks
    const own = await app.inject({ method: 'GET', url: `/api/links/MY-REPO/badge.svg?label=${encodeURIComponent('<visits>')}` });
    expect(own.body).toContain('&lt;visits&gt;: 2');
    expect(own.body).not.toContain('<visits>');
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}/badge.svg?label=${'x'.repeat(25)}` })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/links/nope123/badge.svg' })).statusCode).toBe(404);
  });

  it('health and the examples of the demo', async () => {
    expect((await app.inject({ method: 'GET', url: '/health' })).json()).toEqual({ ok: true });
    expect((await app.inject({ method: 'GET', url: '/api/config' })).json()).toEqual({ examples: [] });
    const demo = buildApp({ pool: db.pool, baseUrl: BASE, clickFlushMs: 0, demo: true });
    expect((await demo.inject({ method: 'GET', url: '/api/config' })).json().examples).toContain('black-friday');
    await demo.close();
  });

  it('a + at the end shows where it goes, without counting a click', async () => {
    const { code } = (await shorten({ url: 'https://www.example.com/promo?a=1&b=<2>' })).json();
    const res = await visit(`${code}+`, { 'user-agent': CHROME_PHONE });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('<h1>example.com</h1>');
    // the long link is escaped, not pasted into the page as it is
    expect(res.body).toContain('promo?a=1&amp;b=');
    expect(res.body).not.toContain('<2>');
    expect((await visit(`${code.toUpperCase()}+`)).statusCode).toBe(200);
    expect((await visit('nothere+')).statusCode).toBe(404);
    await app.clicks.flush();
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}` })).json().clicks).toBe(0);
  });

  it('a link behind a password asks for it, and only then goes and counts', async () => {
    const made = (await shorten({ url: 'https://files.example.com/proposal.pdf', alias: 'proposal', password: 'north42' })).json();
    expect(made.locked).toBe(true);
    // whoever made it sees where it goes; anyone else reading it doesn't
    expect(made.url).toBe('https://files.example.com/proposal.pdf');
    expect((await app.inject({ method: 'GET', url: '/api/links/proposal' })).json().url).toBeNull();
    expect((await app.inject({ method: 'GET', url: '/api/links/proposal', headers: { authorization: `Bearer ${made.ownerToken}` } })).json().url)
      .toBe('https://files.example.com/proposal.pdf');

    const page = await visit('proposal', { 'user-agent': CHROME_PHONE, referer: 'https://www.instagram.com/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('asks for a password');
    expect(page.body).toContain('value="https://www.instagram.com/"');
    expect(page.body).not.toContain('files.example.com');
    expect((await visit('proposal+')).body).not.toContain('files.example.com');

    const open = (password: string) => app.inject({
      method: 'POST', url: '/proposal', headers: { 'user-agent': CHROME_PHONE, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ password, from: 'https://www.instagram.com/' }).toString(),
    });
    const wrong = await open('south42');
    expect(wrong.statusCode).toBe(401);
    expect(wrong.body).toContain('not the password');
    const right = await open('north42');
    expect(right.statusCode).toBe(303);
    expect(right.headers.location).toBe('https://files.example.com/proposal.pdf');
    await app.clicks.flush();
    const stats = (await app.inject({ method: 'GET', url: '/api/links/proposal' })).json();
    expect(stats.clicks).toBe(1);
    expect(stats.stats.referrers[0].name).toBe('instagram.com');

    // taking the password off makes it a plain link again
    const change = await app.inject({ method: 'PATCH', url: '/api/links/proposal', payload: { password: null }, headers: { authorization: `Bearer ${made.ownerToken}` } });
    expect(change.json().locked).toBe(false);
    expect((await visit('proposal')).statusCode).toBe(302);
    expect((await shorten({ url: 'https://example.com', password: 'abc' })).statusCode).toBe(400);
  });

  it('a password can only be guessed a few times', async () => {
    await shorten({ url: 'https://example.com/secret', alias: 'vault', password: 'right-one' });
    const guess = (password: string) => app.inject({
      method: 'POST', url: '/vault', remoteAddress: '10.9.9.9',
      headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload: `password=${password}`,
    });
    for (let i = 0; i < 10; i++) expect((await guess(`try${i}`)).statusCode).toBe(401);
    // the eleventh is stopped even when it's right
    expect((await guess('right-one')).statusCode).toBe(429);
  });

  it('keeps passwords as salted scrypt hashes', () => {
    const a = hashPassword('north42');
    expect(a).toMatch(/^scrypt\$/);
    expect(a).not.toBe(hashPassword('north42'));
    expect(passwordMatches('north42', a)).toBe(true);
    expect(passwordMatches('North42', a)).toBe(false);
    expect(passwordMatches(undefined, a)).toBe(false);
  });

  it('makes a list of links at once, each line on its own', async () => {
    await shorten({ url: 'https://example.com', alias: 'taken' });
    const res = await app.inject({ method: 'POST', url: '/api/links/bulk', payload: {
      text: 'url,name\nexample.com/summer, summer\nhttps://example.com/menu\nnot a link\nexample.com/x;taken\n\nexample.com/again, summer',
    } });
    expect(res.statusCode).toBe(200);
    const { made, links } = res.json();
    expect(made).toBe(2);
    expect(links.map((l: { line: number; ok: boolean }) => [l.line, l.ok])).toEqual([[2, true], [3, true], [4, false], [5, false], [7, false]]);
    expect(links[0].shortUrl).toBe(`${BASE}/summer`);
    expect(links[0].ownerToken).toBeTruthy();
    expect(links[3].error).toContain('taken');
    expect(links[4].error).toContain('twice');
    expect((await visit('summer')).headers.location).toBe('https://example.com/summer');

    expect((await app.inject({ method: 'POST', url: '/api/links/bulk', payload: { text: '' } })).statusCode).toBe(400);
    const tooMany = Array.from({ length: 51 }, (_, i) => `example.com/${i}`).join('\n');
    expect((await app.inject({ method: 'POST', url: '/api/links/bulk', payload: { text: tooMany } })).json().error).toContain('At most 50');
  });

  it('reads lists pasted or from a spreadsheet', () => {
    expect(readLines('Link;Name\n"example.com/a";"a"\nexample.com/b	b\n  \nexample.com/c')).toEqual([
      { line: 2, url: 'example.com/a', alias: 'a' },
      { line: 3, url: 'example.com/b', alias: 'b' },
      { line: 5, url: 'example.com/c', alias: '' },
    ]);
  });

  it('keeps the commas that belong to the link', () => {
    expect(readLines('https://example.com/a?ids=1,2,abc\nhttps://maps.example.com/@-23.5,-46.6,15z\nhttps://maps.example.com/@-23.5,-46.6,15z, mapa\nexample.com/b,promo\nexample.com/c,')).toEqual([
      { line: 1, url: 'https://example.com/a?ids=1,2,abc', alias: '' },
      { line: 2, url: 'https://maps.example.com/@-23.5,-46.6,15z', alias: '' },
      { line: 3, url: 'https://maps.example.com/@-23.5,-46.6,15z', alias: 'mapa' },
      { line: 4, url: 'example.com/b', alias: 'promo' },
      { line: 5, url: 'example.com/c', alias: '' },
    ]);
  });

  it('unknown codes get a 404 page', async () => {
    const res = await visit('nothere');
    expect(res.statusCode).toBe(404);
    expect(res.body).toContain("doesn't exist");
  });
});

describe('counting clicks', () => {
  it('counts people, not link previews, and groups the stats', async () => {
    const { code } = (await shorten({ url: 'https://example.com' })).json();
    await visit(code, { 'user-agent': CHROME_PHONE, referer: 'https://www.instagram.com/p/123' });
    await visit(code, { 'user-agent': CHROME_PHONE, referer: 'https://www.instagram.com/' });
    await visit(code, { 'user-agent': FIREFOX_PC });
    // WhatsApp drawing the card, and a script
    await visit(code, { 'user-agent': 'WhatsApp/2.24.1 A' });
    await visit(code, { 'user-agent': 'curl/8.4.0' });

    const res = await app.inject({ method: 'GET', url: `/api/links/${code}` });
    const { clicks, stats } = res.json();
    expect(clicks).toBe(3);
    expect(stats.total).toBe(3);
    expect(stats.days).toHaveLength(30);
    expect(stats.days.at(-1).clicks).toBe(3);
    expect(stats.hours).toHaveLength(24);
    expect(stats.hours.reduce((s: number, n: number) => s + n, 0)).toBe(3);
    // all three today, so one day of the week has them all
    expect(stats.weekdays).toHaveLength(7);
    expect(Math.max(...stats.weekdays)).toBe(3);
    expect(stats.weekdays.reduce((s: number, n: number) => s + n, 0)).toBe(3);
    expect(stats.days.slice(0, -1).every((d: { clicks: number }) => d.clicks === 0)).toBe(true);
    // the newest click just happened
    expect(Date.now() - new Date(stats.lastClick).getTime()).toBeLessThan(60_000);
    expect(stats.referrers).toEqual([{ name: 'instagram.com', clicks: 2 }, { name: 'direct', clicks: 1 }]);
    expect(stats.devices).toEqual([{ name: 'phone', clicks: 2 }, { name: 'computer', clicks: 1 }]);
    expect(stats.browsers).toEqual([{ name: 'Chrome', clicks: 2 }, { name: 'Firefox', clicks: 1 }]);
  });

  it('says when the last click came, even before the chart window', async () => {
    const { code } = (await shorten({ url: 'https://example.com/old-one' })).json();
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}` })).json().stats.lastClick).toBeNull();
    const id = (await db.pool.query('SELECT id FROM links WHERE code = $1', [code])).rows[0].id;
    await db.pool.query(
      `INSERT INTO clicks (link_id, clicked_at, device, browser) VALUES ($1, now() - interval '200 days', 'phone', 'Chrome'), ($1, now() - interval '120 days', 'phone', 'Chrome')`,
      [id],
    );
    const { stats } = (await app.inject({ method: 'GET', url: `/api/links/${code}?days=7` })).json();
    const daysAgo = (Date.now() - new Date(stats.lastClick).getTime()) / 86_400_000;
    expect(Math.round(daysAgo)).toBe(120);
  });

  it('says which day had the most clicks, any time back', async () => {
    const { code } = (await shorten({ url: 'https://example.com/best-day' })).json();
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}` })).json().stats.bestDay).toBeNull();
    const id = (await db.pool.query('SELECT id FROM links WHERE code = $1', [code])).rows[0].id;
    // 90 days ago is out of the chart but still the best; two days tied at 40, the newer one wins
    await db.pool.query(
      `INSERT INTO link_days (link_id, day, clicks)
       VALUES ($1, '2026-01-10', 40), ($1, '2026-02-01', 40), ($1, '2025-11-28', 12)`,
      [id],
    );
    const { stats } = (await app.inject({ method: 'GET', url: `/api/links/${code}?days=7` })).json();
    expect(stats.bestDay).toEqual({ day: '2026-02-01', clicks: 40 });
  });

  it('says how many clicks came in the days before the chart', async () => {
    const { code } = (await shorten({ url: 'https://example.com/before' })).json();
    await visit(code, { 'user-agent': FIREFOX_PC });
    const id = (await db.pool.query('SELECT id FROM links WHERE code = $1', [code])).rows[0].id;
    // 35 days ago is in the 30 before the chart, 61 days ago is too far back
    await db.pool.query(
      `INSERT INTO link_days (link_id, day, clicks)
       VALUES ($1, (now() AT TIME ZONE 'America/Sao_Paulo')::date - 35, 6), ($1, (now() AT TIME ZONE 'America/Sao_Paulo')::date - 61, 100)`,
      [id],
    );
    const { stats } = (await app.inject({ method: 'GET', url: `/api/links/${code}` })).json();
    expect(stats.previous).toBe(6);
    // with 7 days, the week before has none of those
    expect((await app.inject({ method: 'GET', url: `/api/links/${code}?days=7` })).json().stats.previous).toBe(0);
  });

  it('gives as many days as asked, from 1 to 90', async () => {
    const { code } = (await shorten({ url: 'https://example.com/period' })).json();
    for (const [asked, got] of [['7', 7], ['90', 90], ['500', 90], ['7.5', 7], ['0.4', 30], ['-3', 1], ['week', 30]] as const) {
      const res = await app.inject({ method: 'GET', url: `/api/links/${code}?days=${asked}` });
      expect(res.statusCode, asked).toBe(200);
      expect(res.json().stats.days, asked).toHaveLength(got);
    }
  });

  it('a batch of clicks across links lands in one go', async () => {
    const a = (await shorten({ url: 'https://a.com' })).json().code;
    const b = (await shorten({ url: 'https://b.com' })).json().code;
    for (let i = 0; i < 25; i++) await visit(i % 5 === 0 ? b : a);
    await app.clicks.flush();
    const { rows } = await db.pool.query('SELECT url, clicks FROM links ORDER BY url');
    expect(rows.map((r) => [r.url, Number(r.clicks)])).toEqual([['https://a.com/', 20], ['https://b.com/', 5]]);
    expect((await db.pool.query('SELECT count(*) FROM clicks')).rows[0].count).toBe('25');
  });

  it('the chart reads the daily summary, which every batch keeps up to date', async () => {
    const { code } = (await shorten({ url: 'https://example.com' })).json();
    for (let i = 0; i < 3; i++) await visit(code);
    await app.clicks.flush();
    await visit(code);
    await app.clicks.flush();
    const { rows } = await db.pool.query('SELECT clicks FROM link_days');
    expect(rows.map((r) => Number(r.clicks))).toEqual([4]);

    // with the raw clicks gone the days still add up: they don't come from there anymore
    await db.pool.query('DELETE FROM clicks');
    const stats = (await app.inject({ method: 'GET', url: `/api/links/${code}` })).json().stats;
    expect(stats.days.at(-1).clicks).toBe(4);
  });

  it('the list of links in one request, with the last 7 days of each', async () => {
    const a = (await shorten({ url: 'https://a.example.com' })).json().code;
    const b = (await shorten({ url: 'https://b.example.com' })).json().code;
    for (let i = 0; i < 3; i++) await visit(a);
    const res = await app.inject({ method: 'GET', url: `/api/links?codes=${a},${b.toUpperCase()},nothere` });
    expect(res.statusCode).toBe(200);
    const list = res.json();
    // the one that doesn't exist is simply not there
    expect(list.map((l: { code: string }) => l.code).sort()).toEqual([a, b].sort());
    const first = list.find((l: { code: string }) => l.code === a);
    expect(first.clicks).toBe(3);
    expect(first.week).toHaveLength(7);
    expect(first.week.at(-1)).toBe(3);
    expect(first.ownerToken).toBeUndefined();
    expect((await app.inject({ method: 'GET', url: '/api/links' })).statusCode).toBe(400);
  });

  it('stats of a link that does not exist is a 404', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/links/nope123' })).statusCode).toBe(404);
  });
});

describe('small pieces', () => {
  it('badge numbers stay short', () => {
    expect([940, 9412, 12_345, 123_456, 1_250_000, 12_000].map(shortCount)).toEqual(['940', '9,412', '12.3k', '123k', '1.2M', '12k']);
    const svg = badgeSvg('clicks', '9,412');
    expect(svg).toMatch(/^<svg[^>]*width="(\d+)"/);
    expect(svg).toContain('<title>clicks: 9,412</title>');
  });

  it('random codes avoid look-alike characters', () => {
    const codes = Array.from({ length: 500 }, randomCode);
    expect(codes.join('')).not.toMatch(/[01lo]/);
    expect(new Set(codes).size).toBe(500);
  });

  it('reads the browser, device and referrer', () => {
    expect(browserOf('Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36 Edg/130.0')).toBe('Edge');
    expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari');
    expect(deviceOf('Mozilla/5.0 (iPad; CPU OS 17_0) Safari')).toBe('tablet');
    expect(deviceOf('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36')).toBe('phone');
    expect(deviceOf('Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 Chrome/130.0 Safari/537.36')).toBe('tablet');
    expect(browserOf('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/130.0 Mobile Safari/537.36 EdgA/130.0')).toBe('Edge');
    expect(browserOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) AppleWebKit/605.1.15 Version/18.0 EdgiOS/130.0 Mobile/15E148 Safari/605.1.15')).toBe('Edge');
    expect(isBot('Mozilla/5.0 (compatible; Googlebot/2.1)')).toBe(true);
    expect(referrerOf('not a url')).toBeNull();
    expect(referrerOf('https://www.google.com/search?q=x')).toBe('google.com');
    expect(referrerOf('https://l.instagram.com/?u=https%3A%2F%2Fexample.com')).toBe('instagram.com');
    expect(referrerOf('https://t.co/abc123')).toBe('x.com');
    expect(referrerOf('android-app://com.google.android.gm/')).toBe('gmail');
  });

  it('the limit counts per key and frees up as time passes', () => {
    let now = 0;
    const limit = new RateLimit(2, 1000, () => now);
    expect(limit.take('a')).toBe(0);
    expect(limit.take('a')).toBe(0);
    expect(limit.take('a')).toBe(1000);
    expect(limit.take('b')).toBe(0);
    now = 1001;
    expect(limit.take('a')).toBe(0);
  });

  it('checks links and names without a database', () => {
    expect(checkUrl('HTTPS://Example.com', 'sho.rt')).toEqual({ ok: true, value: 'https://example.com/' });
    expect(checkUrl('localhost:3000/x', 'sho.rt').ok).toBe(true);
    expect(checkAlias(' Promo ')).toEqual({ ok: true, value: 'promo' });
  });

  it('the query of the short link goes on to the long one', () => {
    expect(passQuery('https://example.com/promo', {})).toBe('https://example.com/promo');
    expect(passQuery('https://example.com/promo', { utm_source: 'story' })).toBe('https://example.com/promo?utm_source=story');
    // what the long link already has stays as it was made
    expect(passQuery('https://example.com/p?utm_source=bio', { utm_source: 'story', ref: 'a b' }))
      .toBe('https://example.com/p?utm_source=bio&ref=a+b');
  });

  it('a custom name typed with spaces or accents becomes a usable one', () => {
    expect(tidyAlias('Black Friday')).toBe('black-friday');
    expect(tidyAlias('promoção_natal')).toBe('promocao-natal');
    expect(tidyAlias('  Café   da  Manhã ')).toBe('cafe-da-manha');
    expect(checkAlias('Black Friday')).toEqual({ ok: true, value: 'black-friday' });
    // what's left still has to be a valid name
    expect(checkAlias('ç').ok).toBe(false);
    expect(checkAlias('a/b c').ok).toBe(false);
  });

  it('drops what a link copied out of a sentence brings along', () => {
    expect(tidyPasted('https://example.com/page.')).toBe('https://example.com/page');
    expect(tidyPasted('(https://example.com/page),')).toBe('https://example.com/page');
    expect(tidyPasted('<https://example.com/a?b=1>')).toBe('https://example.com/a?b=1');
    expect(tidyPasted('https://en.wikipedia.org/wiki/Java_(programming_language)')).toBe('https://en.wikipedia.org/wiki/Java_(programming_language)');
    expect(tidyPasted('https://en.wikipedia.org/wiki/Java_(programming_language)).')).toBe('https://en.wikipedia.org/wiki/Java_(programming_language)');
    expect(checkUrl('"example.com/promo";', 'sho.rt')).toEqual({ ok: true, value: 'https://example.com/promo' });
  });
});
