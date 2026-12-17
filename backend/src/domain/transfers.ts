import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { locations, materials, movements, transfers, transferItems, receipts, receiptItems, shortResolutions } from '../db/schema.js';
import { DomainError } from './errors.js';
import { postMovement, round3 } from './ledger.js';
import { type Actor, audit, nextId, requireRole, today } from './common.js';
import { createRequest } from './requests.js';

export interface TransferInput { docType: 'DC' | 'MTN'; docNo: string; txnDate?: string; from: string; to: string; remarks?: string; items: { code: string; qty: number; remarks?: string }[] }

export async function createTransfer(tx: Db, actor: Actor, i: TransferInput) {
  requireRole(actor, 'purchase');
  if (i.from === i.to) throw new DomainError('validation', 'Source and destination must differ');
  const locs = await tx.select().from(locations).where(inArray(locations.id, [i.from, i.to]));
  if (locs.length !== 2 || locs.some(l => !l.active)) throw new DomainError('validation', 'Unknown or inactive location');
  const codes = [...new Set(i.items.map(x => x.code))];
  if (codes.length !== i.items.length) throw new DomainError('validation', 'Duplicate material in transfer');
  const mats = await tx.select().from(materials).where(inArray(materials.code, codes));
  if (mats.length !== codes.length || mats.some(m => !m.active)) throw new DomainError('validation', 'Unknown or inactive material');
  const dup = await tx.select({ id: transfers.id }).from(transfers).where(and(eq(transfers.docType, i.docType), eq(transfers.docNo, i.docNo)));
  if (dup.length) throw new DomainError('conflict', `${i.docType} ${i.docNo} already exists (${dup[0]!.id})`);
  const id = await nextId(tx, 'TR');
  await tx.insert(transfers).values({ id, docType: i.docType, docNo: i.docNo, txnDate: i.txnDate ?? today(), fromLoc: i.from, toLoc: i.to, remarks: i.remarks, createdBy: actor.name });
  await tx.insert(transferItems).values(i.items.map(x => ({ transferId: id, code: x.code, qty: x.qty, remarks: x.remarks })));
  await audit(tx, actor, 'create', 'transfer', id);
  return { id };
}

async function lockTransfer(tx: Db, id: string) {
  const [t] = await tx.select().from(transfers).where(eq(transfers.id, id)).for('update');
  if (!t) throw new DomainError('not_found', `Transfer ${id} not found`);
  return t;
}

export async function dispatchTransfer(tx: Db, actor: Actor, id: string) {
  requireRole(actor, 'purchase');
  const t = await lockTransfer(tx, id);
  if (t.status !== 'DRAFT') throw new DomainError('invalid_state', `Transfer ${id} is ${t.status}, not DRAFT`);
  const items = await tx.select().from(transferItems).where(eq(transferItems.transferId, id));
  for (const it of items) await postMovement(tx, { code: it.code, qty: it.qty, from: t.fromLoc, to: 'TRANSIT', type: 'DISPATCH', ref: id, person: actor.name, txnDate: t.txnDate });
  await tx.update(transfers).set({ status: 'PENDING', dispatchedBy: actor.name, dispatchedAt: new Date() }).where(eq(transfers.id, id));
  await audit(tx, actor, 'dispatch', 'transfer', id);
  return { id, status: 'PENDING' as const };
}

export async function cancelTransfer(tx: Db, actor: Actor, id: string) {
  requireRole(actor, 'purchase');
  const t = await lockTransfer(tx, id);
  if (t.status !== 'DRAFT') throw new DomainError('invalid_state', 'Only a DRAFT transfer can be cancelled');
  await tx.update(transfers).set({ status: 'CANCELLED' }).where(eq(transfers.id, id));
  await audit(tx, actor, 'cancel', 'transfer', id);
  return { id, status: 'CANCELLED' as const };
}

export interface Outstanding { code: string; dispatched: number; accepted: number; damaged: number; shortReported: number; resolved: number; outstanding: number }

/** Per-item reconciliation of one transfer. outstanding = still in TRANSIT for this transfer. */
export async function outstanding(tx: Db, transferId: string): Promise<Outstanding[]> {
  const [items, rc, rs] = await Promise.all([
    tx.select().from(transferItems).where(eq(transferItems.transferId, transferId)),
    tx.select({ code: receiptItems.code, a: sql<string>`sum(${receiptItems.accepted})::text`, d: sql<string>`sum(${receiptItems.damaged})::text`, s: sql<string>`sum(${receiptItems.short})::text` })
      .from(receiptItems).innerJoin(receipts, eq(receipts.id, receiptItems.receiptId)).where(eq(receipts.transferId, transferId)).groupBy(receiptItems.code),
    tx.select({ code: shortResolutions.code, q: sql<string>`sum(${shortResolutions.qty})::text` }).from(shortResolutions).where(eq(shortResolutions.transferId, transferId)).groupBy(shortResolutions.code),
  ]);
  const rcm = new Map(rc.map(r => [r.code, r])), rsm = new Map(rs.map(r => [r.code, Number(r.q)]));
  return items.map(it => {
    const r = rcm.get(it.code), accepted = Number(r?.a ?? 0), damaged = Number(r?.d ?? 0), resolved = rsm.get(it.code) ?? 0;
    return { code: it.code, dispatched: it.qty, accepted, damaged, shortReported: Number(r?.s ?? 0), resolved, outstanding: round3(it.qty - accepted - damaged - resolved) };
  });
}

async function reconcileStatus(tx: Db, id: string) {
  const o = await outstanding(tx, id);
  const anyIn = o.some(x => x.accepted + x.damaged + x.shortReported + x.resolved > 0);
  const open = o.some(x => x.outstanding > 0);
  const anyResolved = o.some(x => x.resolved > 0);
  const status = open ? (anyIn ? 'PARTIAL' : 'PENDING') : anyResolved ? 'CLOSED' : 'RECEIVED';
  await tx.update(transfers).set({ status }).where(eq(transfers.id, id));
  return status;
}

export interface ReceiptInput {
  receiptNo?: string; txnDate?: string; remarks?: string;
  items: { code: string; accepted: number; damaged?: number; short?: number; remarks?: string }[];
  needMore?: { code: string; qty: number }[];
}

export async function confirmReceipt(tx: Db, actor: Actor, transferId: string, i: ReceiptInput) {
  requireRole(actor, 'store', 'site');
  const t = await lockTransfer(tx, transferId);
  if (actor.role === 'site' && actor.locationId && actor.locationId !== t.toLoc) throw new DomainError('forbidden', 'This transfer is not addressed to your site');
  if (t.status !== 'PENDING' && t.status !== 'PARTIAL') throw new DomainError('invalid_state', `Transfer ${transferId} is ${t.status}; it cannot receive goods`);
  const out = new Map((await outstanding(tx, transferId)).map(o => [o.code, o]));
  const lines = i.items.map(x => ({ code: x.code, accepted: x.accepted, damaged: x.damaged ?? 0, short: x.short ?? 0, remarks: x.remarks }));
  if (new Set(lines.map(l => l.code)).size !== lines.length) throw new DomainError('validation', 'Duplicate material in receipt');
  const live = lines.filter(l => l.accepted + l.damaged + l.short > 0);
  if (!live.length && !i.needMore?.length) throw new DomainError('validation', 'Receipt has no quantities');
  for (const l of live) {
    const o = out.get(l.code);
    if (!o) throw new DomainError('validation', `${l.code} is not on transfer ${transferId}`);
    if (round3(l.accepted + l.damaged + l.short) > o.outstanding) throw new DomainError('over_receipt', `${l.code}: received ${round3(l.accepted + l.damaged + l.short)} exceeds outstanding ${o.outstanding}`, { code: l.code, outstanding: o.outstanding });
  }
  const txnDate = i.txnDate ?? today();
  let id: string | undefined;
  if (live.length) {
    id = await nextId(tx, 'RC');
    const receiptNo = i.receiptNo || 'GRN-' + id.slice(3);
    await tx.insert(receipts).values({ id, transferId, receiptNo, receivedBy: actor.name, txnDate, remarks: i.remarks });
    await tx.insert(receiptItems).values(live.map(l => ({ receiptId: id!, ...l })));
    for (const l of live) {
      if (l.accepted > 0) await postMovement(tx, { code: l.code, qty: l.accepted, from: 'TRANSIT', to: t.toLoc, type: 'RECEIPT', ref: transferId, person: actor.name, txnDate });
      if (l.damaged > 0) await postMovement(tx, { code: l.code, qty: l.damaged, from: 'TRANSIT', to: 'DAMAGED', type: 'DAMAGE', ref: transferId, person: actor.name, txnDate });
    }
  }
  // Damaged units plus any "need more" quantity become one replacement order to Head Office.
  const reorder = new Map<string, number>();
  for (const l of live) if (l.damaged > 0) reorder.set(l.code, (reorder.get(l.code) ?? 0) + l.damaged);
  for (const n of i.needMore ?? []) reorder.set(n.code, (reorder.get(n.code) ?? 0) + n.qty);
  let requestId: string | undefined;
  if (reorder.size) {
    requestId = (await createRequest(tx, actor, { siteId: t.toLoc, items: [...reorder].map(([code, qty]) => ({ code, qty })),
      remarks: `Replacement for damage / shortfall on ${transferId}` + (i.remarks ? ` — ${i.remarks}` : ''), fromReceipt: id, fromTransfer: transferId })).id;
  }
  const status = await reconcileStatus(tx, transferId);
  await audit(tx, actor, 'receipt', 'transfer', transferId, { receipt: id });
  return { receiptId: id ?? null, status, requestId: requestId ?? null };
}

export async function resolveShort(tx: Db, actor: Actor, transferId: string, i: { code: string; qty: number; action: 'WRITEOFF' | 'RETURN'; note?: string }) {
  requireRole(actor, 'store', 'purchase');
  const t = await lockTransfer(tx, transferId);
  if (t.status !== 'PARTIAL') throw new DomainError('invalid_state', 'Only a PARTIAL transfer has unresolved shortages');
  const o = (await outstanding(tx, transferId)).find(x => x.code === i.code);
  if (!o) throw new DomainError('validation', `${i.code} is not on transfer ${transferId}`);
  if (i.qty > o.outstanding) throw new DomainError('over_receipt', `Cannot resolve ${i.qty}; only ${o.outstanding} outstanding`);
  await tx.insert(shortResolutions).values({ transferId, code: i.code, qty: i.qty, action: i.action, note: i.note, resolvedBy: actor.name });
  await postMovement(tx, i.action === 'WRITEOFF'
    ? { code: i.code, qty: i.qty, from: 'TRANSIT', to: 'LOSS', type: 'SHORT', ref: transferId, person: actor.name, txnDate: today() }
    : { code: i.code, qty: i.qty, from: 'TRANSIT', to: t.fromLoc, type: 'RETURN', ref: transferId, person: actor.name, txnDate: today() });
  const status = await reconcileStatus(tx, transferId);
  await audit(tx, actor, 'resolve-short', 'transfer', transferId, i);
  return { status };
}

export async function adjustStock(tx: Db, actor: Actor, i: { code: string; locationId: string; delta: number; reason: string }) {
  requireRole(actor, 'store', 'purchase');
  if (!i.delta) throw new DomainError('validation', 'Adjustment is zero');
  const base = { code: i.code, qty: Math.abs(i.delta), type: 'ADJUST' as const, ref: `Adjustment: ${i.reason}`, person: actor.name, txnDate: today() };
  await postMovement(tx, i.delta > 0 ? { ...base, from: 'OPENING', to: i.locationId } : { ...base, from: i.locationId, to: 'LOSS' });
  await audit(tx, actor, 'adjust', 'stock', i.code, i);
  return { ok: true };
}

/** Set the fixed opening quantity of a material at a location (posts the difference as an OPEN entry). */
export async function setOpening(tx: Db, actor: Actor, i: { code: string; locationId: string; qty: number }) {
  requireRole(actor, 'store', 'purchase');
  const opened = (loc: 'toLoc' | 'fromLoc', other: 'OPENING' | string) => tx.select({ v: sql<string>`coalesce(sum(${movements.qty}),0)::text` }).from(movements)
    .where(and(eq(movements.type, 'OPEN'), eq(movements.code, i.code), eq(movements[loc], i.locationId), eq(movements[loc === 'toLoc' ? 'fromLoc' : 'toLoc'], other)));
  const [[inn], [outn]] = await Promise.all([opened('toLoc', 'OPENING'), opened('fromLoc', 'OPENING')]);
  const r = { v: Number(inn!.v) - Number(outn!.v) };
  const delta = round3(i.qty - r.v);
  if (delta === 0) return { delta: 0 };
  const base = { code: i.code, qty: Math.abs(delta), type: 'OPEN' as const, ref: 'Opening balance', person: actor.name, txnDate: today() };
  await postMovement(tx, delta > 0 ? { ...base, from: 'OPENING', to: i.locationId } : { ...base, from: i.locationId, to: 'OPENING' });
  await audit(tx, actor, 'opening', 'stock', i.code, i);
  return { delta };
}
