import { beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { testDb, store, site, purchase, CENTRAL, SITE } from './helpers.js';
import type { Db } from '../src/db/client.js';
import { balance, balances } from '../src/domain/ledger.js';
import * as T from '../src/domain/transfers.js';
import * as R from '../src/domain/requests.js';
import { movements } from '../src/db/schema.js';

let db: Db;
beforeEach(async () => { db = await testDb(); });
const tx = <X>(f: (t: Db) => Promise<X>) => db.transaction(f as any) as Promise<X>;
let n = 0;
const mk = (qty = 100, code = 'MAT-003') => tx(async t => {
  const { id } = await T.createTransfer(t, purchase, { docType: 'DC', docNo: 'DC-' + ++n, from: CENTRAL, to: SITE, items: [{ code, qty }] });
  return id;
});
const count = async () => Number((await db.select({ n: sql<number>`count(*)::int` }).from(movements))[0]!.n);

describe('dispatch', () => {
  it('reduces store only; site unchanged; stock moves to TRANSIT', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(700);
    expect(await balance(db, SITE, 'MAT-003')).toBe(60);
    expect(await balance(db, 'TRANSIT', 'MAT-003')).toBe(100);
  });
  it('rejects insufficient stock and rolls everything back', async () => {
    const id = await mk(801);
    await expect(tx(t => T.dispatchTransfer(t, purchase, id))).rejects.toMatchObject({ code: 'insufficient_stock' });
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(800);
    expect((await db.execute(sql`select status from transfers where id=${id}`) as any).rows?.[0]?.status ?? 'DRAFT').toBe('DRAFT');
  });
  it('cannot dispatch twice', async () => {
    const id = await mk(10);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    await expect(tx(t => T.dispatchTransfer(t, purchase, id))).rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('two concurrent dispatches cannot oversell', async () => {
    const a = await mk(500), b = await mk(500);
    const r = await Promise.allSettled([tx(t => T.dispatchTransfer(t, purchase, a)), tx(t => T.dispatchTransfer(t, purchase, b))]);
    expect(r.filter(x => x.status === 'fulfilled')).toHaveLength(1);
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(300);
  });
});

describe('receipt', () => {
  it('site stock never rises before receipt; only accepted qty lands', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    expect(await balance(db, SITE, 'MAT-003')).toBe(60);
    const r = await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'GRN-1', items: [{ code: 'MAT-003', accepted: 80, damaged: 5, short: 15 }] }));
    expect(r.status).toBe('PARTIAL');
    expect(await balance(db, SITE, 'MAT-003')).toBe(140);
    expect(await balance(db, 'DAMAGED', 'MAT-003')).toBe(5);
    expect(await balance(db, 'TRANSIT', 'MAT-003')).toBe(15);
  });
  it('accepted+damaged+short reconcile with dispatched across partial receipts', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'G1', items: [{ code: 'MAT-003', accepted: 60 }] }));
    expect((await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'G2', items: [{ code: 'MAT-003', accepted: 40 }] }))).status).toBe('RECEIVED');
    const o = (await T.outstanding(db, id))[0]!;
    expect(o.accepted + o.damaged + o.resolved + o.outstanding).toBe(o.dispatched);
    expect(await balance(db, 'TRANSIT', 'MAT-003')).toBe(0);
  });
  it('rejects over-receipt, wrong site, unknown item, empty receipt', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    await expect(tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 101 }] }))).rejects.toMatchObject({ code: 'over_receipt' });
    await expect(tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 90, short: 20 }] }))).rejects.toMatchObject({ code: 'over_receipt' });
    await expect(tx(t => T.confirmReceipt(t, { ...site, locationId: 'OTHER' }, id, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 1 }] }))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'X', items: [{ code: 'MAT-001', accepted: 1 }] }))).rejects.toMatchObject({ code: 'validation' });
    await expect(tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 0 }] }))).rejects.toMatchObject({ code: 'validation' });
    await expect(tx(t => T.confirmReceipt(t, purchase, id, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 1 }] }))).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('cannot receive a draft; short can be written off or returned', async () => {
    const d = await mk(10);
    await expect(tx(t => T.confirmReceipt(t, site, d, { receiptNo: 'X', items: [{ code: 'MAT-003', accepted: 1 }] }))).rejects.toMatchObject({ code: 'invalid_state' });
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'G', items: [{ code: 'MAT-003', accepted: 70, short: 30 }] }));
    await tx(t => T.resolveShort(t, store, id, { code: 'MAT-003', qty: 10, action: 'WRITEOFF' }));
    expect(await balance(db, 'LOSS', 'MAT-003')).toBe(10);
    const r = await tx(t => T.resolveShort(t, store, id, { code: 'MAT-003', qty: 20, action: 'RETURN' }));
    expect(r.status).toBe('CLOSED');
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(800 - 100 + 20);
    await expect(tx(t => T.resolveShort(t, store, id, { code: 'MAT-003', qty: 1, action: 'WRITEOFF' }))).rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('needMore auto-raises a linked request', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    const r = await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'G', items: [{ code: 'MAT-003', accepted: 100 }], needMore: [{ code: 'MAT-003', qty: 25 }] }));
    expect(r.requestId).toMatch(/^REQ-/);
  });
});

describe('requests', () => {
  it('approval auto-creates and dispatches a linked transfer, with modified quantities', async () => {
    const { id } = await tx(t => R.createRequest(t, site, { siteId: SITE, items: [{ code: 'MAT-003', qty: 50 }, { code: 'MAT-001', qty: 10 }] }));
    const a = await tx(t => R.approveRequest(t, purchase, id, { approved: { 'MAT-003': 40 } }));
    expect(a.transferId).toMatch(/^TR-/);
    expect(await balance(db, 'TRANSIT', 'MAT-003')).toBe(40);
    expect(await balance(db, 'TRANSIT', 'MAT-001')).toBe(10);
    await expect(tx(t => R.approveRequest(t, purchase, id, {}))).rejects.toMatchObject({ code: 'invalid_state' });
  });
  it('approval procures any shortfall at Head Office so the full quantity ships', async () => {
    const { id } = await tx(t => R.createRequest(t, site, { siteId: SITE, items: [{ code: 'MAT-003', qty: 1000 }] }));
    await tx(t => R.approveRequest(t, purchase, id, {}));
    expect(await balance(db, 'TRANSIT', 'MAT-003')).toBe(1000);
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(0);
  });
  it('a storekeeper can receive; damage auto-raises a replacement order', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    const r = await tx(t => T.confirmReceipt(t, store, id, { items: [{ code: 'MAT-003', accepted: 90, damaged: 10 }] }));
    expect(r.requestId).toMatch(/^REQ-/);
    expect(await balance(db, SITE, 'MAT-003')).toBe(150);
    const only = await tx(t => T.confirmReceipt(t, store, id, { items: [], needMore: [{ code: 'MAT-003', qty: 5 }] }).catch(e => e));
    expect(only).toBeInstanceOf(Error);
  });
  it('roles are enforced', async () => {
    await expect(tx(t => R.createRequest(t, purchase, { siteId: SITE, items: [{ code: 'MAT-003', qty: 1 }] }))).rejects.toMatchObject({ code: 'forbidden' });
    const { id } = await tx(t => R.createRequest(t, site, { siteId: SITE, items: [{ code: 'MAT-003', qty: 1 }] }));
    await expect(tx(t => R.approveRequest(t, site, id, {}))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(tx(t => T.createTransfer(t, site, { docType: 'DC', docNo: 'Z', from: CENTRAL, to: SITE, items: [{ code: 'MAT-003', qty: 1 }] }))).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('ledger integrity', () => {
  it('UPDATE, DELETE and TRUNCATE on movements fail', async () => {
    await expect(db.execute(sql`update movements set qty = 1`)).rejects.toThrow();
    await expect(db.execute(sql`delete from movements`)).rejects.toThrow();
    await expect(db.execute(sql`truncate movements`)).rejects.toThrow();
  });
  it('adjustments and opening: negative stock is rejected; opening sets the difference', async () => {
    await expect(tx(t => T.adjustStock(t, store, { code: 'MAT-004', locationId: SITE, delta: -1, reason: 'x' }))).rejects.toMatchObject({ code: 'insufficient_stock' });
    await tx(t => T.adjustStock(t, store, { code: 'MAT-004', locationId: SITE, delta: 5, reason: 'found' }));
    expect(await balance(db, SITE, 'MAT-004')).toBe(5);
    await tx(t => T.setOpening(t, store, { code: 'MAT-003', locationId: CENTRAL, qty: 900 }));
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(900);
    await tx(t => T.setOpening(t, store, { code: 'MAT-003', locationId: CENTRAL, qty: 850 }));
    expect(await balance(db, CENTRAL, 'MAT-003')).toBe(850);
  });
  it('idempotent replay returns the same result with no extra movements; different payload conflicts', async () => {
    const { idempotent } = await import('../src/domain/common.js');
    const id = await mk(10);
    const run = (key: string, p: unknown) => tx(t => idempotent(t, key, 'dispatch', p, () => T.dispatchTransfer(t, purchase, id)));
    const a = await run('k1', {});
    const before = await count();
    expect(await run('k1', {})).toEqual(a);
    expect(await count()).toBe(before);
    await expect(run('k1', { other: 1 })).rejects.toMatchObject({ code: 'conflict' });
  });
  it('global conservation: total of all accounts except OPENING equals what was opened', async () => {
    const id = await mk(100);
    await tx(t => T.dispatchTransfer(t, purchase, id));
    await tx(t => T.confirmReceipt(t, site, id, { receiptNo: 'G', items: [{ code: 'MAT-003', accepted: 50, damaged: 10, short: 40 }] }));
    const b = (await balances(db, { code: 'MAT-003' })).filter(x => x.loc !== 'OPENING');
    expect(b.reduce((s, x) => s + x.qty, 0)).toBe(860);
  });
});
