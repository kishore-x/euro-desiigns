import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { locations, materials, requests, requestItems } from '../db/schema.js';
import { DomainError } from './errors.js';
import { type Actor, audit, nextId, requireRole, today } from './common.js';
import { createTransfer, dispatchTransfer } from './transfers.js';
import { balance, postMovement } from './ledger.js';

export interface RequestInput { siteId: string; txnDate?: string; remarks?: string; items: { code: string; qty: number }[]; fromReceipt?: string; fromTransfer?: string }

export async function createRequest(tx: Db, actor: Actor, i: RequestInput) {
  requireRole(actor, 'site', 'store');
  if (actor.role === 'site' && actor.locationId && actor.locationId !== i.siteId) throw new DomainError('forbidden', 'You can only raise requests for your own site');
  const [site] = await tx.select().from(locations).where(eq(locations.id, i.siteId));
  if (!site || site.type !== 'site') throw new DomainError('validation', 'Requests must name a site location');
  const codes = i.items.map(x => x.code);
  if (new Set(codes).size !== codes.length) throw new DomainError('validation', 'Duplicate material in request');
  const mats = await tx.select().from(materials).where(inArray(materials.code, codes));
  if (mats.length !== codes.length) throw new DomainError('validation', 'Unknown material');
  const id = await nextId(tx, 'REQ');
  await tx.insert(requests).values({ id, siteId: i.siteId, requestedBy: actor.name, txnDate: i.txnDate ?? today(), remarks: i.remarks, fromReceipt: i.fromReceipt, fromTransfer: i.fromTransfer });
  await tx.insert(requestItems).values(i.items.map(x => ({ requestId: id, code: x.code, qty: x.qty })));
  await audit(tx, actor, 'create', 'request', id);
  return { id };
}

async function lockRequest(tx: Db, id: string) {
  const [r] = await tx.select().from(requests).where(eq(requests.id, id)).for('update');
  if (!r) throw new DomainError('not_found', `Request ${id} not found`);
  if (r.status !== 'PENDING') throw new DomainError('invalid_state', `Request ${id} is already ${r.status}`);
  return r;
}

/** Approve (optionally modifying quantities): creates a linked MTN transfer and dispatches it in the same transaction. */
export async function approveRequest(tx: Db, actor: Actor, id: string, i: { approved?: Record<string, number>; fromLocationId?: string; note?: string }) {
  requireRole(actor, 'purchase');
  const r = await lockRequest(tx, id);
  const items = await tx.select().from(requestItems).where(eq(requestItems.requestId, id));
  const lines = items.map(it => ({ code: it.code, qty: i.approved?.[it.code] ?? it.qty })).filter(l => l.qty > 0);
  if (!lines.length) throw new DomainError('validation', 'Nothing approved; reject the request instead');
  let from = i.fromLocationId;
  if (!from) {
    const stores = await tx.select().from(locations).where(eq(locations.type, 'store'));
    const active = stores.filter(s => s.active);
    if (active.length !== 1) throw new DomainError('validation', 'fromLocationId is required when there is not exactly one active store');
    from = active[0]!.id;
  }
  // Head Office procures any shortfall so the approved quantity can always be sent.
  for (const l of lines) {
    const have = await balance(tx, from, l.code);
    if (l.qty > have) await postMovement(tx, { code: l.code, qty: l.qty - have, from: 'PURCHASE', to: from, type: 'PURCHASE', ref: `HO procure ${id}`, person: actor.name, txnDate: today() });
  }
  const t = await createTransfer(tx, actor, { docType: 'DC', docNo: id.replace('REQ-', 'REQ'), from, to: r.siteId, remarks: `Approved from request ${id}`, items: lines });
  await dispatchTransfer(tx, actor, t.id);
  for (const it of items) await tx.update(requestItems).set({ approvedQty: lines.find(l => l.code === it.code)?.qty ?? 0 }).where(and(eq(requestItems.requestId, id), eq(requestItems.code, it.code)));
  await tx.update(requests).set({ status: 'APPROVED', reviewedBy: actor.name, reviewedAt: new Date(), reviewNote: i.note, transferId: t.id }).where(eq(requests.id, id));
  await audit(tx, actor, 'approve', 'request', id, { transfer: t.id });
  return { id, status: 'APPROVED' as const, transferId: t.id };
}

export async function rejectRequest(tx: Db, actor: Actor, id: string, note?: string) {
  requireRole(actor, 'purchase');
  await lockRequest(tx, id);
  await tx.update(requests).set({ status: 'REJECTED', reviewedBy: actor.name, reviewedAt: new Date(), reviewNote: note }).where(eq(requests.id, id));
  await audit(tx, actor, 'reject', 'request', id);
  return { id, status: 'REJECTED' as const };
}
