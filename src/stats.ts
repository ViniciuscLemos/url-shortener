import type pg from 'pg';

export interface Stats {
  total: number;
  days: { day: string; clicks: number }[];
  // clicks in the same number of days right before those, to say if the link is picking up
  previous: number;
  // the 24 hours of the day (in the stats timezone), so you know when to post the link
  hours: number[];
  // Monday to Sunday, same timezone: a link for a lunch place and one for a party don't get
  // clicked on the same days
  weekdays: number[];
  // when the newest click came, any time (not just in the window): a link nobody opened in
  // months is one to turn off or give a new destination. null before the first click
  lastClick: string | null;
  // the day with the most clicks since the link was made, from link_days: the post or the
  // story that worked best, to know what to do again. null before the first click
  bestDay: { day: string; clicks: number } | null;
  referrers: { name: string; clicks: number }[];
  devices: { name: string; clicks: number }[];
  browsers: { name: string; clicks: number }[];
}

/**
 * Clicks of one link over the last `days` days, by day in the given timezone (a click at
 * 23:30 in São Paulo is already "tomorrow" in UTC). The days come from the daily summary;
 * the breakdowns go through the (link_id, clicked_at) index and only touch that link's
 * rows in the window.
 */
export async function linkStats(pool: pg.Pool, linkId: number, total: number, days = 30, tz = 'America/Sao_Paulo'): Promise<Stats> {
  const since = `now() - make_interval(days => $2)`;
  const [perDay, before, perHour, perWeekday, last, best, referrers, devices, browsers] = await Promise.all([
    // one row per day from link_days (kept by each batch of clicks), and generate_series
    // fills the days without clicks with 0, so the chart has no holes
    pool.query<{ day: string; clicks: string }>(
      `SELECT to_char(d.day, 'YYYY-MM-DD') AS day, COALESCE(s.clicks, 0) AS clicks
       FROM generate_series((now() AT TIME ZONE $3)::date - ($2 - 1), (now() AT TIME ZONE $3)::date, interval '1 day') AS d(day)
       LEFT JOIN link_days s ON s.link_id = $1 AND s.day = d.day::date
       ORDER BY d.day`,
      [linkId, days, tz],
    ),
    // the window before, also from link_days: with days = 30, the 30 days that end where the chart starts
    pool.query<{ clicks: string }>(
      `SELECT COALESCE(sum(clicks), 0) AS clicks FROM link_days
       WHERE link_id = $1
         AND day BETWEEN (now() AT TIME ZONE $3)::date - (2 * $2 - 1) AND (now() AT TIME ZONE $3)::date - $2`,
      [linkId, days, tz],
    ),
    pool.query<{ hour: number; clicks: string }>(
      `SELECT h.hour, count(c.id) AS clicks
       FROM generate_series(0, 23) AS h(hour)
       LEFT JOIN clicks c ON c.link_id = $1 AND c.clicked_at > ${since}
         AND extract(hour FROM c.clicked_at AT TIME ZONE $3) = h.hour
       GROUP BY h.hour ORDER BY h.hour`,
      [linkId, days, tz],
    ),
    // isodow is 1 for Monday, 7 for Sunday
    pool.query<{ clicks: string }>(
      `SELECT count(c.id) AS clicks
       FROM generate_series(1, 7) AS w(day)
       LEFT JOIN clicks c ON c.link_id = $1 AND c.clicked_at > ${since}
         AND extract(isodow FROM c.clicked_at AT TIME ZONE $3) = w.day
       GROUP BY w.day ORDER BY w.day`,
      [linkId, days, tz],
    ),
    // the (link_id, clicked_at) index answers this from its last entry
    pool.query<{ at: Date | null }>('SELECT max(clicked_at) AS at FROM clicks WHERE link_id = $1', [linkId]),
    // a tie goes to the newer day, the one people still remember
    pool.query<{ day: string; clicks: string }>(
      `SELECT to_char(day, 'YYYY-MM-DD') AS day, clicks FROM link_days
       WHERE link_id = $1 AND clicks > 0 ORDER BY clicks DESC, day DESC LIMIT 1`,
      [linkId],
    ),
    top(pool, `COALESCE(referrer, 'direct')`, linkId, days, since),
    top(pool, 'device', linkId, days, since),
    top(pool, 'browser', linkId, days, since),
  ]);
  return {
    total,
    days: perDay.rows.map((r) => ({ day: r.day, clicks: Number(r.clicks) })),
    previous: Number(before.rows[0]!.clicks),
    hours: perHour.rows.map((r) => Number(r.clicks)),
    weekdays: perWeekday.rows.map((r) => Number(r.clicks)),
    lastClick: last.rows[0]!.at ? new Date(last.rows[0]!.at).toISOString() : null,
    bestDay: best.rows[0] ? { day: best.rows[0].day, clicks: Number(best.rows[0].clicks) } : null,
    referrers: referrers,
    devices,
    browsers,
  };
}

// column is one of the fixed expressions above, never something that came from a request
async function top(pool: pg.Pool, column: string, linkId: number, days: number, since: string) {
  const { rows } = await pool.query<{ name: string; clicks: string }>(
    `SELECT ${column} AS name, count(*) AS clicks
     FROM clicks WHERE link_id = $1 AND clicked_at > ${since}
     GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 6`,
    [linkId, days],
  );
  return rows.map((r) => ({ name: r.name, clicks: Number(r.clicks) }));
}
