/**
 * pvuv.ai api worker — api.pvuv.ai (PROJECT_PLAN.md §10, §18.5).
 *
 * M1 endpoints under /v1:
 *   GET /v1/sites/:id/overview?period=30d
 *   GET /v1/sites/:id/timeseries?metric=pv&interval=day&period=30d
 *   GET /v1/sites/:id/breakdown?dim=page|source|utm_campaign|country|device
 *   GET /v1/sites/:id/quality?period=30d
 *   GET /v1/sites/:id/vitals?period=30d
 *   GET /v1/sites/:id/traffic?verdict=bot&min_score=70&limit=50
 *   GET /v1/sites/:id/funnels                       — saved funnels
 *   GET /v1/sites/:id/funnel?funnel_id=…&breakdown=source
 *   GET /v1/sites/:id/funnel_dropoff?funnel_id=…&step=1
 *   GET /v1/sites/:id/visitors?path=/pay&limit=50
 *   GET /v1/sites/:id/visitors/:vid/profile
 *
 * Auth (§10): external systems send `Authorization: Bearer <API_TOKEN>`
 * (server-side token, full read access); owners use the console's signed
 * session cookie and can only read their own sites.
 */

import { parsePeriod, siteTimezone, overview, sitesSummary, realtime, timeseries, breakdown, quality, alerts, anomalies, funnel, funnelDropoff, traffic, visitorsList, visitorProfile, ranking, adguardImpact, edge, vitals, conversionTiming, ApiError, FILTERABLE, type Filter, type FunnelStep } from './queries';
import { verifySession } from './auth';
import { siteDb } from '../../../shared/store';
import { bearerFrom, hashToken, looksLikeApiToken } from '../../../shared/tokens';
import { hmacSign, generateSiteId } from '../../../shared/ids';
import { createToken } from '../../../shared/tokens';

export interface Env {
  DB: D1Database;
  /** per-site stores (shared/store.ts); optional so an older config still runs */
  SITE_STORE?: DurableObjectNamespace;
  /** Secrets via `wrangler secret put` — never in any file. */
  HMAC_KEY: string;
  API_TOKEN: string;
  /** optional (momoai patch): enables POST /v1/_mint */
  MINT_SECRET?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (err) {
      if (err instanceof ApiError) return json({ error: err.message }, err.status);
      console.error('api error', err);
      return json({ error: 'internal error' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;


// ---------------------------------------------------------------------------
// momoai.asia local patch (carried over from the live deployment, 2026-12-06):
// programmatic writes used by the GeFeiSites engine.
//   POST /v1/sites                     create (or find by first domain) a site
//   POST /v1/sites/:id/tokens          mint a site-scoped ingest/API token
//   POST /v1/sites/:id/funnels         save a funnel
//   POST /v1/_mint                     owner token, only when MINT_SECRET is set
// All of these touch control-plane tables (sites, api_tokens, funnels), which
// stay in D1 regardless of a site's store mode.
// ---------------------------------------------------------------------------
type JsonBody = Record<string, any>;
async function readJson(request: Request): Promise<JsonBody> {
  try { const b = await request.json(); return (b && typeof b === 'object') ? b as JsonBody : {}; } catch { return {}; }
}
function normalizeDomains(body: JsonBody): string[] {
  const raw: unknown[] = [];
  if (body && body.domain) raw.push(body.domain);
  if (body && Array.isArray(body.domains)) raw.push(...body.domains);
  return [...new Set(raw.map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')).filter((d) => /^[a-z0-9.-]+$/.test(d)))];
}
async function findSiteByDomain(db: D1Database, ownerId: string, domain: string) {
  const rows = await db.prepare(
    "SELECT site_id, name, allowed_domains, timezone, created_at, status FROM sites WHERE owner_id = ? AND (status IS NULL OR status = 'active')",
  ).bind(ownerId).all<{ site_id: string; name: string; allowed_domains: string; timezone: string; created_at: number; status: string }>();
  for (const r of rows.results || []) {
    let domains: string[] = [];
    try { domains = JSON.parse(r.allowed_domains); } catch { /* malformed */ }
    if (Array.isArray(domains) && domains.includes(domain)) return { ...r, domains };
  }
  return null;
}
function sitePayload(site: { site_id: string; name: string; timezone?: string; created_at: number }, domains: string[]) {
  return { site_id: site.site_id, name: site.name, domains, timezone: site.timezone || 'UTC', created_at: site.created_at };
}
async function createSiteV1(request: Request, env: Env, ownerId: string): Promise<Response> {
  const body = await readJson(request);
  const domains = normalizeDomains(body);
  const name = String(body.name ?? domains[0] ?? '').trim().slice(0, 100);
  if (!name || domains.length === 0) return json({ error: 'name and at least one valid domain required' }, 400);
  const existing = await findSiteByDomain(env.DB, ownerId, domains[0]);
  if (existing) return json({ created: false, site: sitePayload(existing, existing.domains), site_id: existing.site_id });
  const siteId = generateSiteId();
  const createdAt = Date.now();
  const timezone = String(body.timezone ?? '').trim() || 'UTC';
  await env.DB.prepare(`
    INSERT INTO sites (site_id, name, owner_id, allowed_domains, adguard_mode, timezone, engaged_seconds, status, created_at)
    VALUES (?, ?, ?, ?, 'off', ?, 15, 'active', ?)
  `).bind(siteId, name, ownerId, JSON.stringify(domains), timezone, createdAt).run();
  const site = { site_id: siteId, name, domains, timezone, created_at: createdAt };
  return json({ created: true, site, site_id: siteId });
}
async function insertToken(env: Env, row: { token_id: string; owner_id: string; name: string; token_hash: string; prefix: string; site_id: string | null; created_at: number }) {
  await env.DB.prepare(`
    INSERT INTO api_tokens (token_id, owner_id, name, token_hash, prefix, site_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(row.token_id, row.owner_id, row.name, row.token_hash, row.prefix, row.site_id, row.created_at).run();
}
async function mintSiteToken(request: Request, env: Env, siteId: string): Promise<Response> {
  const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
  if (!site) throw new ApiError(404, 'not found');
  const body = await readJson(request);
  const name = String(body.name ?? 'ingest').trim().slice(0, 60) || 'ingest';
  const { plaintext, row } = await createToken(env.HMAC_KEY, site.owner_id, name, siteId);
  await insertToken(env, row);
  return json({ token: plaintext, token_id: row.token_id, name: row.name, prefix: row.prefix, site_id: row.site_id, created_at: row.created_at });
}
async function saveFunnelV1(request: Request, env: Env, siteId: string): Promise<Response> {
  const body = await readJson(request);
  const name = String(body.name ?? '').trim().slice(0, 100);
  const steps: any[] = Array.isArray(body.steps) ? body.steps : [];
  const clean = steps
    .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
    .slice(0, 8)
    .map((s) => ({ type: s.type, value: s.value, ...(s.label ? { label: String(s.label).slice(0, 80) } : {}) }));
  if (!name || clean.length < 2) return json({ error: 'name and at least two steps required' }, 400);
  const funnel_id = generateSiteId();
  const now = Date.now();
  await env.DB.prepare(`
    INSERT INTO funnels (site_id, funnel_id, name, steps, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(siteId, funnel_id, name, JSON.stringify(clean), now, now).run();
  return json({ funnel_id, name, steps: clean, created_at: now, updated_at: now });
}
async function routeWrites(request: Request, env: Env, url: URL): Promise<Response | null> {
  if (request.method !== 'POST') return null;
  if (url.pathname === '/v1/sites') {
    const caller = await resolveCaller(request, env);
    if (caller.siteId) throw new ApiError(403, 'token not valid for this site');
    if (!caller.ownerId) throw new ApiError(403, 'token cannot create sites');
    return await createSiteV1(request, env, caller.ownerId);
  }
  const m = url.pathname.match(/^\/v1\/sites\/([A-Za-z0-9]{4,16})\/(tokens|funnels)$/);
  if (m) {
    await authorize(request, env, m[1]);
    return m[2] === 'tokens' ? await mintSiteToken(request, env, m[1]) : await saveFunnelV1(request, env, m[1]);
  }
  if (url.pathname === '/v1/_mint' && env.MINT_SECRET) {
    const given = request.headers.get('x-mint-secret') || '';
    const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, given), hmacSign(env.HMAC_KEY, env.MINT_SECRET)]);
    if (!given || a !== b) throw new ApiError(401, 'auth required');
    const body = await readJson(request);
    const name = String(body.name ?? 'GeFeiSites engine').trim().slice(0, 60) || 'GeFeiSites engine';
    const { plaintext, row } = await createToken(env.HMAC_KEY, 'admin', name, null);
    await insertToken(env, row);
    return json({ token: plaintext, token_id: row.token_id, name: row.name, prefix: row.prefix, created_at: row.created_at });
  }
  return null;
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const written = await routeWrites(request, env, url);
  if (written) return written;
  if (request.method !== 'GET') return json({ error: 'method not allowed' }, 405);

  // cross-site ranking (§14) — not site-scoped; server-side token only. Placed
  // before the site-scoped matcher since it has no site id in the path.
  if (url.pathname === '/v1/ranking') {
    await authorizeToken(request, env);
    // cross-site: no single site timezone, so resolve the period in UTC
    const period = parsePeriod(url.searchParams.get('period'), 'UTC');
    const limit = parseInt(url.searchParams.get('limit') ?? '100', 10);
    return json(await ranking(env.DB, period, limit));
  }

  // site discovery — every programmatic client (MCP, CLI, integrations) needs
  // this before it can query anything, since site ids aren't guessable.
  if (url.pathname === '/v1/sites') {
    const caller = await resolveCaller(request, env);
    const where: string[] = ["status = 'active'"];
    const binds: unknown[] = [];
    if (caller.ownerId) { where.push('owner_id = ?'); binds.push(caller.ownerId); }
    if (caller.siteId) { where.push('site_id = ?'); binds.push(caller.siteId); }
    const rows = await env.DB.prepare(
      `SELECT site_id, name, allowed_domains, timezone, created_at FROM sites WHERE ${where.join(' AND ')} ORDER BY created_at`,
    ).bind(...binds).all<{ site_id: string; name: string; allowed_domains: string; timezone: string; created_at: number }>();
    return json({
      sites: rows.results.map((r) => {
        let domains: string[] = [];
        try { domains = JSON.parse(r.allowed_domains); } catch { /* stored malformed → report none */ }
        return { site_id: r.site_id, name: r.name, domains, timezone: r.timezone, created_at: r.created_at };
      }),
    });
  }

  // batched per-site totals for a site LIST — one pass over the rollups (and,
  // for the current day, one pass per partition) instead of one whole-period
  // raw scan per site. See sitesSummary.
  if (url.pathname === '/v1/sites/summary') {
    const caller = await resolveCaller(request, env);
    const where: string[] = ["status = 'active'", "name != '__pvuv_selftest'"];
    const binds: unknown[] = [];
    if (caller.ownerId) { where.push('owner_id = ?'); binds.push(caller.ownerId); }
    if (caller.siteId) { where.push('site_id = ?'); binds.push(caller.siteId); }
    const rows = await env.DB.prepare(
      `SELECT site_id, timezone FROM sites WHERE ${where.join(' AND ')}`,
    ).bind(...binds).all<{ site_id: string; timezone: string | null }>();
    return json(await sitesSummary(env.DB, rows.results, url.searchParams.get('period'), (id) => siteDb(env, id)));
  }

  const m = url.pathname.match(/^\/v1\/sites\/([A-Za-z0-9]{4,16})\/([a-z_]+)(?:\/([^/]+)\/([a-z_]+))?$/);
  if (!m) return json({ error: 'not found' }, 404);
  const [, siteId, resource, subId, subResource] = m;

  await authorize(request, env, siteId);
  // D1, or the site's own store once it has been moved there (shared/store.ts)
  const db = await siteDb(env, siteId);

  // period is resolved in the site's own timezone (rollups are keyed on it)
  const period = parsePeriod(url.searchParams.get('period'), await siteTimezone(env.DB, siteId));
  const q = url.searchParams;
  const filters = parseFilters(q.get('filters'));

  if (resource === 'realtime') return json(await realtime(db, siteId, Date.now()));
  if (resource === 'overview') return json(await overview(db, siteId, period, filters));
  if (resource === 'timeseries') {
    return json(await timeseries(db, siteId, q.get('metric') ?? 'pv', period, q.get('interval') ?? 'day', filters));
  }
  if (resource === 'breakdown') {
    return json(await breakdown(db, siteId, q.get('dim') ?? 'page', period, parseInt(q.get('limit') ?? '20', 10), q.get('key'), filters));
  }
  if (resource === 'quality') return json(await quality(db, siteId, period, filters));
  if (resource === 'vitals') return json(await vitals(db, siteId, period, filters));
  if (resource === 'ctit') return json(await conversionTiming(db, siteId, period));
  if (resource === 'adguard') return json(await adguardImpact(db, siteId, period));
  if (resource === 'edge') return json(await edge(db, siteId, period));
  if (resource === 'alerts') return json(await alerts(db, siteId, period, filters));
  if (resource === 'anomalies') return json(await anomalies(db, siteId));
  // funnel: ad-hoc `steps`, or a saved funnel by `funnel_id` (so an agent can
  // ask about "the checkout funnel" without being told its steps)
  if (resource === 'funnels') {
    const rows = await env.DB.prepare(
      'SELECT funnel_id, name, steps, created_at, updated_at FROM funnels WHERE site_id = ? ORDER BY created_at',
    ).bind(siteId).all<{ funnel_id: string; name: string; steps: string; created_at: number; updated_at: number }>();
    return json({ funnels: rows.results.map((r) => ({ ...r, steps: parseFunnelSteps(r.steps) })) });
  }
  if (resource === 'funnel' || resource === 'funnel_dropoff') {
    let fsteps = parseFunnelSteps(q.get('steps'));
    const fid = q.get('funnel_id');
    if (fid) {
      const row = await env.DB.prepare('SELECT steps FROM funnels WHERE site_id = ? AND funnel_id = ?')
        .bind(siteId, fid).first<{ steps: string }>();
      if (!row) throw new ApiError(404, 'no such funnel');
      fsteps = parseFunnelSteps(row.steps);
    }
    if (resource === 'funnel_dropoff') {
      return json(await funnelDropoff(db, siteId, period, fsteps, parseInt(q.get('step') ?? '0', 10), filters,
        parseInt(q.get('limit') ?? '50', 10)));
    }
    return json(await funnel(db, siteId, period, fsteps, filters, { breakdown: q.get('breakdown'), compare: q.get('compare') === '1' || q.get('compare') === 'previous' }));
  }
  if (resource === 'traffic') {
    return json(await traffic(db, siteId, period, {
      verdict: q.get('verdict'),
      minScore: q.has('min_score') ? parseInt(q.get('min_score')!, 10) : undefined,
      limit: parseInt(q.get('limit') ?? '50', 10),
    }, filters));
  }
  if (resource === 'visitors' && !subId) {
    return json(await visitorsList(db, siteId, period, {
      path: q.get('path'),
      verdict: q.get('verdict'),
      limit: parseInt(q.get('limit') ?? '50', 10),
    }));
  }
  if (resource === 'visitors' && subId && subResource === 'profile') {
    return json(await visitorProfile(db, siteId, subId, period));
  }

  return json({ error: 'not found' }, 404);
}

// ---------------------------------------------------------------------------
// auth
// ---------------------------------------------------------------------------

/** Require the server-side API token (external ranking / AI systems, §10, §14).
 *  Owner sessions are per-site and can't authorize a cross-site query. */
async function authorizeToken(request: Request, env: Env): Promise<void> {
  const token = bearerFrom(request);
  if (token && env.API_TOKEN) {
    const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
    if (a === b) return;
  }
  throw new ApiError(401, 'auth required');
}

/** Look up a personal API token (§10) by its stored HMAC. Returns the owner and
 *  the token's site restriction, or null when it is unknown or revoked.
 *  `last_used_at` is refreshed opportunistically so an owner can spot tokens
 *  that are no longer in use; a failed refresh never fails the request. */
async function resolveApiToken(env: Env, plaintext: string): Promise<{ owner_id: string; site_id: string | null } | null> {
  const hash = await hashToken(env.HMAC_KEY, plaintext);
  const row = await env.DB
    .prepare('SELECT token_id, owner_id, site_id, revoked_at FROM api_tokens WHERE token_hash = ?')
    .bind(hash).first<{ token_id: string; owner_id: string; site_id: string | null; revoked_at: number | null }>();
  if (!row || row.revoked_at) return null;
  try {
    await env.DB.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_id = ?').bind(Date.now(), row.token_id).run();
  } catch { /* telemetry only */ }
  return { owner_id: row.owner_id, site_id: row.site_id };
}

async function authorize(request: Request, env: Env, siteId: string): Promise<void> {
  const token = bearerFrom(request);
  if (token) {
    // personal API token (§10): scoped to its owner's sites, individually
    // revocable. Checked first — it is the credential MCP/CLI clients use.
    if (looksLikeApiToken(token)) {
      const t = await resolveApiToken(env, token);
      if (!t) throw new ApiError(401, 'bad token');
      if (t.site_id && t.site_id !== siteId) throw new ApiError(403, 'token not valid for this site');
      await requireOwner(env, siteId, t.owner_id);
      return;
    }
    // legacy deployment-wide server token (external ranking / AI systems, §14)
    if (env.API_TOKEN) {
      const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
      if (a === b) return;
    }
    throw new ApiError(401, 'bad token');
  }

  // console owner session
  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');
  await requireOwner(env, siteId, user);
}

/** Identify the caller for non-site-scoped routes. `ownerId` null means the
 *  deployment-wide server token (sees everything); `siteId` non-null means a
 *  personal token that was restricted to a single site. */
async function resolveCaller(request: Request, env: Env): Promise<{ ownerId: string | null; siteId: string | null }> {
  const token = bearerFrom(request);
  if (token) {
    if (looksLikeApiToken(token)) {
      const t = await resolveApiToken(env, token);
      if (!t) throw new ApiError(401, 'bad token');
      return { ownerId: t.owner_id, siteId: t.site_id };
    }
    if (env.API_TOKEN) {
      const [a, b] = await Promise.all([hmacSign(env.HMAC_KEY, token), hmacSign(env.HMAC_KEY, env.API_TOKEN)]);
      if (a === b) return { ownerId: null, siteId: null };
    }
    throw new ApiError(401, 'bad token');
  }
  const user = await verifySession(env.HMAC_KEY, request.headers.get('cookie'));
  if (!user) throw new ApiError(401, 'auth required');
  return { ownerId: user, siteId: null };
}

async function requireOwner(env: Env, siteId: string, ownerId: string): Promise<void> {
  const site = await env.DB.prepare('SELECT owner_id FROM sites WHERE site_id = ?').bind(siteId).first<{ owner_id: string }>();
  if (!site || site.owner_id !== ownerId) throw new ApiError(403, 'not your site');
}

/** Parse the `filters` query param: a JSON array of {dim,value}, capped and
 *  validated against the filterable-dim allowlist. Malformed → no filters. */
function parseFilters(raw: string | null): Filter[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((f) => f && typeof f.dim === 'string' && typeof f.value === 'string' && FILTERABLE.has(f.dim))
      .slice(0, 8)
      .map((f) => {
        const values = Array.isArray(f.values)
          ? f.values.filter((v: unknown) => typeof v === 'string').slice(0, 20) as string[] : [];
        return values.length ? { dim: f.dim, value: f.value, values } : { dim: f.dim, value: f.value };
      });
  } catch { return []; }
}

/** Parse the funnel `steps` param: JSON [{type,value}], capped and validated. */
function parseFunnelSteps(raw: string | null): FunnelStep[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((s) => s && (s.type === 'page' || s.type === 'event') && typeof s.value === 'string')
      .slice(0, 8)
      .map((s) => ({ type: s.type, value: s.value, ...(typeof s.label === 'string' && s.label ? { label: s.label.slice(0, 80) } : {}) }));
  } catch { return []; }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
