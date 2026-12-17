import { beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testDb } from './helpers.js';
import { createApp } from '../src/app.js';

const dir = mkdtempSync(join(tmpdir(), 'fe-'));
writeFileSync(join(dir, 'index.html'), '<html>app</html>'); writeFileSync(join(dir, 'secret.ts'), 'x');
let app: ReturnType<typeof createApp>;
const tokens: Record<string, string> = {};
const call = (method: string, path: string, who?: string, body?: unknown, headers: Record<string, string> = {}) =>
  app.request(path, { method, headers: { 'content-type': 'application/json', ...(who ? { authorization: 'Bearer ' + tokens[who] } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

beforeAll(async () => {
  app = createApp({ db: await testDb(), jwtSecret: 'x'.repeat(40), demoPassword: 'demo-pass', staticDir: dir, quickLogin: ['purchase', 'store', 'site'] });
  for (const u of ['admin', 'store', 'purchase', 'site']) {
    const r = await call('POST', '/api/auth/login', undefined, { username: u, password: 'test-password-1' });
    expect(r.status).toBe(200);
    tokens[u] = (await r.json() as any).token;
  }
});

describe('auth', () => {
  it('rejects bad logins and unauthenticated calls; me works', async () => {
    expect((await call('POST', '/api/auth/login', undefined, { username: 'store', password: 'nope' })).status).toBe(401);
    expect((await call('POST', '/api/auth/login', undefined, { username: 'ghost', password: 'nope' })).status).toBe(401);
    expect((await call('GET', '/api/stock')).status).toBe(401);
    expect((await call('GET', '/api/stock', undefined, undefined, { authorization: 'Bearer junk' })).status).toBe(401);
    expect(((await (await call('GET', '/api/auth/me', 'site')).json()) as any).role).toBe('site');
  });
  it('only admin manages users; weak passwords refused; deactivated users are locked out', async () => {
    expect((await call('GET', '/api/users', 'store')).status).toBe(403);
    expect((await call('POST', '/api/users', 'admin', { username: 'x1', name: 'X', password: 'short', role: 'site' })).status).toBe(422);
    const c = await call('POST', '/api/users', 'admin', { username: 'tmp', name: 'Tmp', password: 'longenough1', role: 'site', locationId: 'SITE-01' });
    expect(c.status).toBe(201);
    const id = ((await c.json()) as any).id;
    const l = await call('POST', '/api/auth/login', undefined, { username: 'tmp', password: 'longenough1' });
    const tok = ((await l.json()) as any).token;
    await call('PATCH', '/api/users/' + id, 'admin', { active: false });
    expect((await app.request('/api/stock', { headers: { authorization: 'Bearer ' + tok } })).status).toBe(401);
  });
});

describe('end-to-end flow over HTTP', () => {
  it('request -> approve -> receipt (with idempotency) -> stock and dashboard reflect it', async () => {
    const rq = await call('POST', '/api/requests', 'site', { siteId: 'SITE-01', items: [{ code: 'MAT-001', qty: 100 }] });
    expect(rq.status).toBe(201);
    const reqId = ((await rq.json()) as any).id;
    expect((await call('POST', `/api/requests/${reqId}/approve`, 'site', {})).status).toBe(403);
    const ap = await call('POST', `/api/requests/${reqId}/approve`, 'purchase', { approved: { 'MAT-001': 80 } }, { 'idempotency-key': 'ap-1' });
    expect(ap.status).toBe(200);
    const apBody = (await ap.json()) as any;
    expect(await (await call('POST', `/api/requests/${reqId}/approve`, 'purchase', { approved: { 'MAT-001': 80 } }, { 'idempotency-key': 'ap-1' })).json()).toEqual(apBody);
    const tid = apBody.transferId;
    const rc = { receiptNo: 'GRN-9', items: [{ code: 'MAT-001', accepted: 70, damaged: 10 }] };
    const r1 = await call('POST', `/api/transfers/${tid}/receipts`, 'site', rc, { 'idempotency-key': 'rc-1' });
    expect(r1.status).toBe(201);
    const r2 = await call('POST', `/api/transfers/${tid}/receipts`, 'site', rc, { 'idempotency-key': 'rc-1' });
    expect(await r2.json()).toEqual(await r1.json());
    expect((await call('POST', `/api/transfers/${tid}/receipts`, 'site', rc)).status).toBe(409);
    const t = (await (await call('GET', '/api/transfers/' + tid, 'site')).json()) as any;
    expect(t.status).toBe('RECEIVED');
    expect(t.receipts).toHaveLength(1);
    const stock = (await (await call('GET', '/api/stock', 'store')).json()) as any[];
    const m = stock.find(s => s.code === 'MAT-001');
    expect(m.perLocation['SITE-01'].current).toBe(470);
    expect(m.perLocation['CST-01'].current).toBe(4920);
    expect(m.damaged).toBe(10);
    const d = (await (await call('GET', '/api/dashboard', 'site')).json()) as any;
    expect(d.materials).toBe(12);
  });
  it('state endpoint returns the UI shape and supports cheap change polling', async () => {
    const st = (await (await call('GET', '/api/state', 'purchase')).json()) as any;
    expect(st.materials.length).toBe(12); expect(st.settings.role).toBe('purchase');
    expect(st.movements[0]).toMatchObject({ id: expect.stringMatching(/^MV-/), from: 'OPENING', type: 'OPEN' });
    expect(st.requests.length).toBeGreaterThan(0); expect(st.requests[0].items[0]).toHaveProperty('qty');
    expect(((await (await call('GET', '/api/state?since=' + st.rev, 'purchase')).json()) as any).unchanged).toBe(true);
    const adm = (await (await call('GET', '/api/state', 'admin')).json()) as any;
    expect(adm.settings.role).toBe('purchase');
    expect((await call('PUT', '/api/settings', 'purchase', { company: 'Euro X', lowStock: 10 })).status).toBe(200);
    expect(((await (await call('GET', '/api/state', 'site')).json()) as any).settings.company).toBe('Euro X');
  });
  it('validation and error mapping', async () => {
    expect((await call('POST', '/api/transfers', 'purchase', { docType: 'DC', docNo: 'D1', from: 'CST-01', to: 'SITE-01', items: [{ code: 'MAT-001', qty: -5 }] })).status).toBe(422);
    expect((await call('POST', '/api/transfers', 'purchase', { docType: 'DC', docNo: 'D1', from: 'CST-01', to: 'SITE-01', items: [{ code: 'NOPE', qty: 5 }] })).status).toBe(422);
    const ok = await call('POST', '/api/transfers', 'purchase', { docType: 'DC', docNo: 'D2', from: 'CST-01', to: 'SITE-01', items: [{ code: 'MAT-001', qty: 5 }] });
    expect(ok.status).toBe(201);
    expect((await call('POST', '/api/transfers', 'purchase', { docType: 'DC', docNo: 'D2', from: 'CST-01', to: 'SITE-01', items: [{ code: 'MAT-001', qty: 5 }] })).status).toBe(409);
    expect((await call('GET', '/api/transfers/TR-0', 'store')).status).toBe(404);
    expect((await call('GET', '/api/nothing', 'store')).status).toBe(404);
    expect((await call('GET', '/api/movements?limit=abc', 'store')).status).toBe(422);
    const imp = (await (await call('POST', '/api/materials/import', 'store', { rows: [{ code: 'N-1', name: 'New', unit: 'kg' }, { code: 'MAT-001', name: 'Dup', unit: 'kg' }, { name: 'bad' }] })).json()) as any;
    expect(imp.imported).toBe(1); expect(imp.errors).toHaveLength(2);
  });
});

describe('static gate + quick login', () => {
  const basic = { authorization: 'Basic ' + Buffer.from(':demo-pass').toString('base64') };
  it('gates the site and the blob with the demo password', async () => {
    expect((await app.request('/')).status).toBe(401);
    expect((await app.request('/api/stores')).status).toBe(401);
    expect((await app.request('/', { headers: { authorization: 'Basic ' + Buffer.from(':wrong').toString('base64') } })).status).toBe(401);
    const r = await app.request('/', { headers: basic });
    expect(r.status).toBe(200); expect(await r.text()).toContain('app');
    expect((await app.request('/secret.ts', { headers: basic })).status).toBe(404);
    expect((await app.request('/health')).status).toBe(200);
  });
  it('beta quick-login: needs the demo gate, only for listed roles', async () => {
    const q = (path: string, init: RequestInit = {}) => app.request(path, init);
    expect((await q('/api/auth/config')).status).toBe(401);
    expect((await q('/api/auth/quick', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"username":"store"}' })).status).toBe(401);
    expect(((await (await q('/api/auth/config', { headers: basic })).json()) as any).quick).toEqual(['purchase', 'store', 'site']);
    const ok = await q('/api/auth/quick', { method: 'POST', headers: { ...basic, 'content-type': 'application/json' }, body: '{"username":"store"}' });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).user.role).toBe('store');
    expect((await q('/api/auth/quick', { method: 'POST', headers: { ...basic, 'content-type': 'application/json' }, body: '{"username":"admin"}' })).status).toBe(403);
  });
});
