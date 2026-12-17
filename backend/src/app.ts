import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { serveStatic } from '@hono/node-server/serve-static';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { secureHeaders } from 'hono/secure-headers';
import { bodyLimit } from 'hono/body-limit';
import { timingSafeEqual } from 'node:crypto';
import type { Db } from './db/client.js';
import * as S from './db/schema.js';
import { DomainError } from './domain/errors.js';
import { type Actor, idempotent } from './domain/common.js';
import { actorFromToken, createUser, login, loginWithoutPassword, publicUser, updateUser } from './domain/auth.js';
import * as M from './domain/master.js';
import * as T from './domain/transfers.js';
import * as R from './domain/requests.js';
import { balances, stockView } from './domain/ledger.js';
import { buildState } from './state.js';

export interface AppOpts { db: Db; jwtSecret: string; demoPassword?: string; quickLogin?: string[]; staticDir?: string; secureCookies?: boolean }
type Env = { Variables: { actor: Actor } };

const qty = z.number().positive().finite().max(1e9);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const text = z.string().trim().min(1).max(200);
const opt = z.string().trim().max(500).optional();
const items = <T extends z.ZodRawShape>(shape: T) => z.array(z.object(shape)).min(1).max(500);

const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

export function createApp(o: AppOpts) {
  const { db } = o;
  const app = new Hono<Env>();
  const tries = new Map<string, number[]>();
  const run = <T>(fn: (tx: Db) => Promise<T>) => db.transaction(fn as any) as Promise<T>;

  app.use('*', secureHeaders({ contentSecurityPolicy: undefined, crossOriginEmbedderPolicy: false }));
  app.use('/api/*', bodyLimit({ maxSize: 5 * 1024 * 1024, onError: c => c.json({ error: 'validation', message: 'Request body too large' }, 413) }));

  app.onError((e, c) => {
    if (e instanceof DomainError) return c.json({ error: e.code, message: e.message, detail: e.detail }, e.status as any);
    const pg = (e as any)?.code ?? (e as any)?.cause?.code;
    if (pg === '23505') return c.json({ error: 'conflict', message: 'Duplicate record' }, 409);
    if (pg === '23503') return c.json({ error: 'validation', message: 'Referenced record does not exist' }, 422);
    if (pg === '23514') return c.json({ error: 'validation', message: 'Value violates a constraint' }, 422);
    console.error(e);
    return c.json({ error: 'server_error', message: 'Internal server error' }, 500);
  });

  const bad = (r: any, c: Context) => { if (!r.success) return c.json({ error: 'validation', message: 'Invalid request', detail: r.error.issues.map((i: any) => `${i.path.join('.')}: ${i.message}`) }, 422); };
  const v = <S extends z.ZodType>(t: 'json' | 'query', s: S) => zValidator(t, s as any, bad as any) as any;

  const body = <T,>(c: Context): T => (c.req.valid as any)('json') as T;

  /* ---------- public ---------- */
  app.get('/health', async c => { await db.execute(sql`select 1`); return c.json({ ok: true }); });
  app.get('/api/health', c => c.redirect('/health'));

  /* ---------- auth ---------- */
  app.post('/api/auth/login', v('json', z.object({ username: text, password: z.string().min(1).max(200) })), async c => {
    const b = c.req.valid('json' as never) as { username: string; password: string };
    const rk = (c.req.header('x-forwarded-for')?.split(',')[0] ?? 'local').trim() + '|' + b.username.toLowerCase();
    const now = Date.now(), hits = (tries.get(rk) ?? []).filter(t => now - t < 60_000);
    if (hits.length >= 8) return c.json({ error: 'rate_limited', message: 'Too many login attempts; wait a minute' }, 429);
    tries.set(rk, [...hits, now]);
    if (tries.size > 5000) tries.clear();
    const r = await login(db, o.jwtSecret, b.username, b.password);
    setCookie(c, 'qt_token', r.token, { httpOnly: true, sameSite: 'Lax', secure: !!o.secureCookies, path: '/', maxAge: 43200 });
    return c.json(r);
  });
  app.post('/api/auth/logout', c => { deleteCookie(c, 'qt_token', { path: '/' }); return c.json({ ok: true }); });

  const bearer = (c: Context) => c.req.header('authorization')?.match(/^Bearer (.+)$/)?.[1] ?? getCookie(c, 'qt_token');
  const basicOk = (c: Context) => {
    const h = c.req.header('authorization') ?? '';
    if (!o.demoPassword || !h.startsWith('Basic ')) return false;
    const d = Buffer.from(h.slice(6), 'base64').toString();
    return safeEq(d.slice(d.indexOf(':') + 1), o.demoPassword);
  };

  /* ---------- gate: site-wide demo password (the browser sends it automatically) ---------- */
  const gate = async (c: Context, next: () => Promise<void>) => {
    if (!o.demoPassword) return next();
    const t = bearer(c);
    if (basicOk(c) || (t && await actorFromToken(db, o.jwtSecret, t))) return next();
    return c.text('Authentication required', 401, { 'WWW-Authenticate': 'Basic realm="Euro Desiigns", charset="UTF-8"' });
  };

  /* ---------- beta quick-login: one click per role, only when enabled AND the demo-password gate is on ---------- */
  const quick = o.demoPassword ? (o.quickLogin ?? []) : [];
  app.get('/api/auth/config', gate as any, c => c.json({ quick }));
  app.post('/api/auth/quick', gate as any, v('json', z.object({ username: text })), async c => {
    const u = body<{ username: string }>(c).username.toLowerCase();
    if (!quick.includes(u)) return c.json({ error: 'forbidden', message: 'Quick sign-in is not enabled for this account' }, 403);
    const r = await loginWithoutPassword(db, o.jwtSecret, u);
    setCookie(c, 'qt_token', r.token, { httpOnly: true, sameSite: 'Lax', secure: !!o.secureCookies, path: '/', maxAge: 43200 });
    return c.json(r);
  });

  const getSettings = async () => {
    const [r] = await db.select().from(S.stores).where(eq(S.stores.key, 'settings'));
    return { company: 'Euro Desiigns', lowStock: 50, ...((r?.data as object) ?? {}) } as { company: string; lowStock: number };
  };
  const currentRev = async () => {
    const [a] = await db.select({ v: sql<number>`coalesce(max(${S.auditLog.id}),0)::int` }).from(S.auditLog);
    const [m] = await db.select({ v: sql<number>`coalesce(max(${S.movements.id}),0)::int` }).from(S.movements);
    const [s] = await db.select({ v: sql<number>`coalesce(extract(epoch from max(${S.stores.updatedAt})),0)::bigint::text` }).from(S.stores);
    return `${a!.v}.${m!.v}.${s!.v}`;
  };

  /* ---------- authenticated API ---------- */
  const api = new Hono<Env>();
  api.use('*', async (c, next) => {
    const t = bearer(c);
    const actor = t ? await actorFromToken(db, o.jwtSecret, t) : null;
    if (!actor) return c.json({ error: 'unauthorized', message: 'Login required' }, 401);
    c.set('actor', actor);
    await next();
  });
  const A = (c: Context<Env>) => c.get('actor');
  const idem = (c: Context) => c.req.header('idempotency-key')?.slice(0, 200);

  api.get('/auth/me', async c => { const [u] = await db.select().from(S.users).where(eq(S.users.id, A(c).id)); return c.json(publicUser(u!)); });

  api.get('/users', async c => { if (!['admin', 'purchase'].includes(A(c).role)) throw new DomainError('forbidden', 'Not allowed'); return c.json((await db.select().from(S.users)).map(publicUser)); });
  api.post('/users', v('json', z.object({ username: text, name: text, password: z.string().min(8).max(200), role: z.enum(['admin', 'purchase', 'store', 'site']), locationId: z.string().nullable().optional() })),
    async c => c.json(await run(tx => createUser(tx, A(c), body(c))), 201));
  api.patch('/users/:id', v('json', z.object({ name: text.optional(), password: z.string().min(8).max(200).optional(), role: z.enum(['admin', 'purchase', 'store', 'site']).optional(), locationId: z.string().nullable().optional(), active: z.boolean().optional() })),
    async c => c.json(await run(tx => updateUser(tx, A(c), c.req.param('id'), body(c)))));

  /* master data */
  const matShape = { code: text, name: text, category: text.optional(), unit: text, description: opt, active: z.boolean().optional() };
  api.get('/materials', async c => c.json(await db.select().from(S.materials).orderBy(S.materials.code)));
  api.post('/materials', v('json', z.object(matShape)), async c => c.json(await run(tx => M.createMaterial(tx, A(c), body(c))), 201));
  api.post('/materials/import', v('json', z.object({ rows: z.array(z.object({ code: z.string().optional(), name: z.string().optional(), category: z.string().optional(), unit: z.string().optional(), description: z.string().optional() })).min(1).max(5000) })),
    async c => c.json(await run(tx => M.importMaterials(tx, A(c), body<{ rows: any[] }>(c).rows))));
  api.patch('/materials/:code', v('json', z.object({ name: text.optional(), category: text.optional(), unit: text.optional(), description: opt, active: z.boolean().optional() })),
    async c => c.json(await run(tx => M.updateMaterial(tx, A(c), c.req.param('code'), body(c)))));

  const locShape = { code: text, name: text, type: z.enum(['store', 'site']), person: opt, contact: opt, address: opt, active: z.boolean().optional() };
  api.get('/locations', async c => c.json(await db.select().from(S.locations).orderBy(S.locations.code)));
  api.post('/locations', v('json', z.object({ id: text, ...locShape })), async c => c.json(await run(tx => M.createLocation(tx, A(c), body(c))), 201));
  api.patch('/locations/:id', v('json', z.object({ name: text.optional(), person: opt, contact: opt, address: opt, active: z.boolean().optional() })),
    async c => c.json(await run(tx => M.updateLocation(tx, A(c), c.req.param('id'), body(c)))));

  /* stock & ledger */
  api.get('/stock', async c => c.json(await stockView(db)));
  api.get('/movements', v('query', z.object({ code: z.string().optional(), loc: z.string().optional(), ref: z.string().optional(), limit: z.coerce.number().int().min(1).max(1000).default(200) })), async c => {
    const q = (c.req.valid as any)('query') as { code?: string; loc?: string; ref?: string; limit: number };
    const rows = await db.select().from(S.movements).where(and(q.code ? eq(S.movements.code, q.code) : undefined, q.ref ? eq(S.movements.ref, q.ref) : undefined,
      q.loc ? sql`(${S.movements.fromLoc} = ${q.loc} or ${S.movements.toLoc} = ${q.loc})` : undefined)).orderBy(desc(S.movements.id)).limit(q.limit);
    return c.json(rows);
  });
  api.post('/stock/adjust', v('json', z.object({ code: text, locationId: text, delta: z.number().finite().refine(n => n !== 0, 'must be non-zero'), reason: text })),
    async c => c.json(await run(tx => idempotent(tx, idem(c), 'adjust', body(c), () => T.adjustStock(tx, A(c), body(c))))));
  api.post('/stock/opening', v('json', z.object({ code: text, locationId: text, qty: z.number().min(0).finite() })),
    async c => c.json(await run(tx => T.setOpening(tx, A(c), body(c)))));

  /* requests */
  const reqItems = items({ code: text, qty });
  const visible = (a: Actor, col: any) => (a.role === 'site' && a.locationId ? eq(col, a.locationId) : undefined);
  api.get('/requests', async c => {
    const rows = await db.select().from(S.requests).where(visible(A(c), S.requests.siteId)).orderBy(desc(S.requests.createdAt));
    const its = rows.length ? await db.select().from(S.requestItems).where(inArray(S.requestItems.requestId, rows.map(r => r.id))) : [];
    return c.json(rows.map(r => ({ ...r, items: its.filter(i => i.requestId === r.id) })));
  });
  api.post('/requests', v('json', z.object({ siteId: text, txnDate: date.optional(), remarks: opt, items: reqItems })),
    async c => c.json(await run(tx => idempotent(tx, idem(c), 'request', body(c), () => R.createRequest(tx, A(c), body(c)))), 201));
  api.post('/requests/:id/approve', v('json', z.object({ approved: z.record(z.string(), z.number().min(0).finite()).optional(), fromLocationId: z.string().optional(), note: opt })),
    async c => c.json(await run(tx => idempotent(tx, idem(c), 'approve:' + c.req.param('id'), body(c), () => R.approveRequest(tx, A(c), c.req.param('id'), body(c))))));
  api.post('/requests/:id/reject', v('json', z.object({ note: opt })), async c => c.json(await run(tx => R.rejectRequest(tx, A(c), c.req.param('id'), body<{ note?: string }>(c).note))));

  /* transfers */
  const full = async (rows: (typeof S.transfers.$inferSelect)[]) => {
    if (!rows.length) return [];
    const ids = rows.map(r => r.id);
    const [its, rcs] = await Promise.all([db.select().from(S.transferItems).where(inArray(S.transferItems.transferId, ids)), db.select().from(S.receipts).where(inArray(S.receipts.transferId, ids))]);
    const ris = rcs.length ? await db.select().from(S.receiptItems).where(inArray(S.receiptItems.receiptId, rcs.map(r => r.id))) : [];
    return rows.map(t => ({ ...t, items: its.filter(i => i.transferId === t.id), receipts: rcs.filter(r => r.transferId === t.id).map(r => ({ ...r, items: ris.filter(i => i.receiptId === r.id) })) }));
  };
  const transferScope = (a: Actor) => (a.role === 'site' && a.locationId ? eq(S.transfers.toLoc, a.locationId) : undefined);
  api.get('/transfers', async c => c.json(await full(await db.select().from(S.transfers).where(transferScope(A(c))).orderBy(desc(S.transfers.createdAt)))));
  api.get('/transfers/:id', async c => {
    const [t] = await db.select().from(S.transfers).where(and(eq(S.transfers.id, c.req.param('id')), transferScope(A(c))));
    if (!t) throw new DomainError('not_found', 'Transfer not found');
    const [f] = await full([t]);
    return c.json({ ...f, outstanding: await T.outstanding(db, t.id) });
  });
  api.post('/transfers', v('json', z.object({ docType: z.enum(['DC', 'MTN']), docNo: text, txnDate: date.optional(), from: text, to: text, remarks: opt, items: items({ code: text, qty, remarks: opt }) })),
    async c => c.json(await run(tx => T.createTransfer(tx, A(c), body(c))), 201));
  api.post('/transfers/:id/dispatch', async c => c.json(await run(tx => idempotent(tx, idem(c), 'dispatch:' + c.req.param('id'), {}, () => T.dispatchTransfer(tx, A(c), c.req.param('id'))))));
  api.post('/transfers/:id/cancel', async c => c.json(await run(tx => T.cancelTransfer(tx, A(c), c.req.param('id')))));
  api.post('/transfers/:id/receipts', v('json', z.object({ receiptNo: text.optional(), txnDate: date.optional(), remarks: opt,
    items: z.array(z.object({ code: text, accepted: z.number().min(0).finite(), damaged: z.number().min(0).finite().optional(), short: z.number().min(0).finite().optional(), remarks: opt })).max(500),
    needMore: z.array(z.object({ code: text, qty })).max(100).optional() })),
    async c => c.json(await run(tx => idempotent(tx, idem(c), 'receipt:' + c.req.param('id'), body(c), () => T.confirmReceipt(tx, A(c), c.req.param('id'), body(c)))), 201));
  api.post('/transfers/:id/resolve-short', v('json', z.object({ code: text, qty, action: z.enum(['WRITEOFF', 'RETURN']), note: opt })),
    async c => c.json(await run(tx => idempotent(tx, idem(c), 'resolve:' + c.req.param('id'), body(c), () => T.resolveShort(tx, A(c), c.req.param('id'), body(c))))));

  /* dashboard & audit */
  api.get('/dashboard', async c => {
    const stock = await stockView(db), a = A(c);
    const [pendingReceipts] = await db.select({ n: sql<number>`count(*)::int` }).from(S.transfers).where(and(inArray(S.transfers.status, ['PENDING', 'PARTIAL']), transferScope(a)));
    const [pendingRequests] = await db.select({ n: sql<number>`count(*)::int` }).from(S.requests).where(and(eq(S.requests.status, 'PENDING'), visible(a, S.requests.siteId)));
    const locs = await db.select().from(S.locations);
    const sum = (type: string) => stock.reduce((s, m) => s + locs.filter(l => l.type === type).reduce((t, l) => t + (m.perLocation[l.id]?.current ?? 0), 0), 0);
    return c.json({ materials: stock.length, storeStock: sum('store'), siteStock: sum('site'), inTransit: stock.reduce((s, m) => s + m.inTransit, 0), pendingReceipts: pendingReceipts!.n, pendingRequests: pendingRequests!.n });
  });
  api.get('/settings', async c => c.json(await getSettings()));
  api.put('/settings', v('json', z.object({ company: text.optional(), lowStock: z.number().min(0).finite().optional() })), async c => {
    if (!['admin', 'purchase', 'store'].includes(A(c).role)) throw new DomainError('forbidden', 'Not allowed');
    const next = { ...(await getSettings()), ...body<object>(c) };
    await db.insert(S.stores).values({ key: 'settings', version: 1, data: next }).onConflictDoUpdate({ target: S.stores.key, set: { data: next, updatedAt: new Date() } });
    return c.json(next);
  });
  api.get('/state', async c => {
    const rev = await currentRev();
    if (c.req.query('since') === String(rev)) return c.json({ unchanged: true, rev });
    return c.json({ rev, ...(await buildState(db, A(c), await getSettings())) });
  });
  api.get('/audit', async c => { if (!['admin', 'purchase'].includes(A(c).role)) throw new DomainError('forbidden', 'Not allowed'); return c.json(await db.select().from(S.auditLog).orderBy(desc(S.auditLog.id)).limit(500)); });
  api.get('/balances', async c => c.json(await balances(db)));
  api.notFound(c => c.json({ error: 'not_found', message: 'No such endpoint' }, 404));
  app.route('/api', api);

  /* ---------- static frontend (gated) ---------- */
  if (o.staticDir) {
    app.use('/*', gate as any);
    app.use('/*', async (c, next) => {
      const p = c.req.path;
      if (/^\/(backend|server|api|src|migrations|node_modules|\.|data)/.test(p) || /\.(ts|md|json|sql)$/.test(p) && !p.endsWith('/manifest.json')) return c.notFound();
      await next();
    });
    app.use('/*', serveStatic({ root: o.staticDir }));
    app.get('/', serveStatic({ root: o.staticDir, path: 'index.html' }));
  }
  return app;
}
