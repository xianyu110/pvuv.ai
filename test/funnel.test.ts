/** Conversion funnel: path patterns, step rates, comparison, breakdowns, attribution. */
import { suite, eq, ok, freshD1 } from './harness';
import * as Q from '../workers/api/src/queries';
import { eventsTableDDL } from '../shared/events';

const t = suite();
const SITE = 'siteFUN1';
const DAY = 86_400_000;
// 2026-12-20 00:00 UTC
const T0 = Date.UTC(2026, 11, 20);

async function setup() {
  const d1 = freshD1();
  for (const m of ['202611', '202612']) {
    for (const stmt of eventsTableDDL(m)) { try { d1.db.exec(stmt); } catch { /* already in schema */ } }
  }
  await d1.prepare(`INSERT INTO sites (site_id, name, owner_id, allowed_domains, created_at, timezone) VALUES (?, 'f', 'admin', '["x.test"]', 0, 'UTC')`).bind(SITE).run();
  return d1;
}

let n = 0;
async function ev(d1: ReturnType<typeof freshD1>, o: {
  vid: string; ts: number; event?: string; path: string; country?: string | null; sid?: string;
  ft_source?: string | null; ft_referrer?: string | null; revenue?: number | null; currency?: string | null; verdict?: string;
}) {
  const table = new Date(o.ts).getUTCMonth() === 10 ? 'events_202611' : 'events_202612';
  await d1.prepare(`INSERT INTO ${table} (eid, site_id, event, visitor_id, session_id, url, hostname, path, country, ft_source, ft_referrer, revenue, currency, verdict, ts, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'x.test', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(`e${++n}`, SITE, o.event ?? 'pageview', o.vid, o.sid ?? `s_${o.vid}`, `https://x.test${o.path}`, o.path,
      o.country ?? null, o.ft_source ?? null, o.ft_referrer ?? null, o.revenue ?? null, o.currency ?? null, o.verdict ?? 'clean', o.ts, o.ts).run();
}

async function session(d1: ReturnType<typeof freshD1>, sid: string, vid: string, channel: string) {
  await d1.prepare(`INSERT INTO sessions (session_id, site_id, visitor_id, channel, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(sid, SITE, vid, channel, T0, T0).run();
}

const period = () => ({ start: '2026-12-20', end: '2026-12-22', startTs: T0, endTs: T0 + 3 * DAY, tz: 'UTC', now: T0 + 3 * DAY });

async function seed(d1: ReturnType<typeof freshD1>) {
  // current period
  // a: / → /pricing → signup → purchase (CN, google first touch)
  await session(d1, 's_a', 'a', 'organic_search');
  await ev(d1, { vid: 'a', ts: T0 + 1000, path: '/', country: 'CN', ft_referrer: 'https://www.google.com/' });
  await ev(d1, { vid: 'a', ts: T0 + 2000, path: '/zh/pricing', country: 'CN' });
  await ev(d1, { vid: 'a', ts: T0 + 3000, path: '/zh/pricing', event: 'signup', country: 'CN' });
  await ev(d1, { vid: 'a', ts: T0 + 4000, path: '/zh/pricing', event: 'purchase', country: 'CN', revenue: 10, currency: 'USD' });
  // b: / → /pricing (US, facebook)
  await session(d1, 's_b', 'b', 'paid_social');
  await ev(d1, { vid: 'b', ts: T0 + 1000, path: '/', country: 'US', ft_referrer: 'https://l.facebook.com/' });
  await ev(d1, { vid: 'b', ts: T0 + 2000, path: '/pricing', country: 'US' });
  // c: / only (US)
  await ev(d1, { vid: 'c', ts: T0 + 1000, path: '/', country: 'US', ft_source: 'newsletter' });
  // d: signup BEFORE visiting / → must not count as converted (order)
  await ev(d1, { vid: 'd', ts: T0 + 500, path: '/x', event: 'signup', country: 'JP' });
  await ev(d1, { vid: 'd', ts: T0 + 1500, path: '/', country: 'JP' });
  // e: bot, ignored
  await ev(d1, { vid: 'e', ts: T0 + 1000, path: '/', country: 'US', verdict: 'bot' });
  await ev(d1, { vid: 'e', ts: T0 + 2000, path: '/pricing', country: 'US', verdict: 'bot' });

  // previous period (T0 - 3d .. T0): two visitors enter, one converts
  const P = T0 - 2 * DAY;
  await ev(d1, { vid: 'p1', ts: P, path: '/', country: 'US' });
  await ev(d1, { vid: 'p1', ts: P + 1000, path: '/pricing', country: 'US' });
  await ev(d1, { vid: 'p1', ts: P + 2000, path: '/pricing', event: 'signup', country: 'US' });
  await ev(d1, { vid: 'p2', ts: P, path: '/', country: 'CN' });
}

t.test('exact page steps keep old semantics; rates are returned', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'page', value: '/pricing' }, { type: 'event', value: 'signup' },
  ], []);
  eq(r.steps.map((s: any) => s.visitors), [4, 1, 0], 'exact');
  eq(r.steps[1].conversion_from_prev, 0.25);
  eq(r.overall_conversion, 0);
  ok(!('previous' in r), 'no previous unless asked');
});

t.test('*/pricing matches /pricing and locale prefixes', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'page', value: '*/pricing' }, { type: 'event', value: 'signup' },
  ], []);
  eq(r.steps.map((s: any) => s.visitors), [4, 2, 1], 'pattern');
  eq(r.steps[1].dropped, 1);
  eq(r.steps[1].drop_rate, 0.5);
});

t.test('compare returns the previous period of the same length', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'event', value: 'signup' },
  ], [], { compare: true });
  eq(r.previous.steps.map((s: any) => s.visitors), [2, 1]);
  eq(r.previous.overall_conversion, 0.5);
  eq(r.previous.end_ts, T0);
});

t.test('breakdowns: market, channel, first-touch source', async () => {
  const d1 = await setup(); await seed(d1);
  const steps = [{ type: 'page', value: '/' }, { type: 'event', value: 'signup' }] as Q.FunnelStep[];
  const m: any = await Q.funnel(d1 as any, SITE, period(), steps, [], { breakdown: 'market' });
  const mk = Object.fromEntries(m.breakdown.rows.map((x: any) => [x.key, x.counts]));
  eq(mk.CN, [1, 1]);
  eq(mk.overseas, [3, 0]);
  const c: any = await Q.funnel(d1 as any, SITE, period(), steps, [], { breakdown: 'channel' });
  const ck = Object.fromEntries(c.breakdown.rows.map((x: any) => [x.key, x.counts]));
  eq(ck.organic_search, [1, 1]);
  const f: any = await Q.funnel(d1 as any, SITE, period(), steps, [], { breakdown: 'ft_source' });
  const fk = Object.fromEntries(f.breakdown.rows.map((x: any) => [x.key, x.counts]));
  eq(fk['google.com'], [1, 1]);
  eq(fk.newsletter, [1, 0]);
});

t.test('first-touch attribution counts conversions and revenue', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'event', value: 'purchase' },
  ], []);
  const g = r.attribution.find((x: any) => x.key === 'google.com');
  eq([g.entered, g.converted, g.revenue_usd], [1, 1, 10]);
});

t.test('filters still apply with the sessions join', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'event', value: 'signup' },
  ], [{ dim: 'country', value: 'CN' }] as any);
  eq(r.steps.map((s: any) => s.visitors), [1, 1]);
  const r2: any = await Q.funnel(d1 as any, SITE, period(), [
    { type: 'page', value: '/' }, { type: 'event', value: 'signup' },
  ], [{ dim: 'page', value: '/' }] as any);
  eq(r2.steps[0].visitors, 4);
});

t.test('dropoff works with a pattern step', async () => {
  const d1 = await setup(); await seed(d1);
  const r: any = await Q.funnelDropoff(d1 as any, SITE, period(), [
    { type: 'page', value: '*/pricing' }, { type: 'event', value: 'signup' },
  ], 0, [], 20);
  eq(r.rows.map((x: any) => x.visitor_id), ['b']);
});

t.test('a 7-step funnel runs (D1 caps compound SELECTs at 5 terms)', async () => {
  const d1 = await setup(); await seed(d1);
  const steps = [
    { type: 'page', value: '/*' }, { type: 'page', value: '/*' }, { type: 'page', value: '*/pricing' },
    { type: 'event', value: 'signup' }, { type: 'page', value: '/*' }, { type: 'event', value: 'purchase' },
    { type: 'page', value: '/*' },
  ] as Q.FunnelStep[];
  const r: any = await Q.funnel(d1 as any, SITE, period(), steps, [], { compare: true, breakdown: 'market' });
  eq(r.steps.length, 7);
  ok(r.steps[3].median_gap_ms != null, 'median gap computed');
});

export default () => t.run();
