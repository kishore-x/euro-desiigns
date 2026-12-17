import { asc } from 'drizzle-orm';
import type { Db } from './db/client.js';
import * as S from './db/schema.js';
import type { Actor } from './domain/common.js';

const IST = 'Asia/Kolkata';
const parts = (d: Date) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(d).reduce<Record<string, string>>((a, p) => (a[p.type] = p.value, a), {});
  return { date: `${f.year}-${f.month}-${f.day}`, time: `${f.hour}:${f.minute}` };
};
const stamp = (d: Date | null | undefined) => { if (!d) return undefined; const p = parts(d); return `${p.date} ${p.time}`; };
const nz = <T,>(v: T | null | undefined) => v ?? undefined;

/** The whole dataset in the shape the UI renders (MTState). Site users only see their own site's documents. */
export async function buildState(db: Db, actor: Actor, settings: { company: string; lowStock: number }) {
  const [mats, locs, reqs, reqItems, trs, trItems, rcs, rcItems, mvs] = await Promise.all([
    db.select().from(S.materials).orderBy(asc(S.materials.code)), db.select().from(S.locations).orderBy(asc(S.locations.code)),
    db.select().from(S.requests).orderBy(asc(S.requests.createdAt)), db.select().from(S.requestItems),
    db.select().from(S.transfers).orderBy(asc(S.transfers.createdAt)), db.select().from(S.transferItems),
    db.select().from(S.receipts).orderBy(asc(S.receipts.confirmedAt)), db.select().from(S.receiptItems),
    db.select().from(S.movements).orderBy(asc(S.movements.id)),
  ]);
  const scoped = actor.role === 'site' && actor.locationId ? actor.locationId : null;
  const myReqs = scoped ? reqs.filter(r => r.siteId === scoped) : reqs;
  const myTrs = scoped ? trs.filter(t => t.toLoc === scoped) : trs;
  const trIds = new Set(myTrs.map(t => t.id));
  return {
    materials: mats.map(m => ({ code: m.code, name: m.name, category: m.category, unit: m.unit, description: nz(m.description), active: m.active })),
    locations: locs.map(l => ({ id: l.id, code: l.code, name: l.name, type: l.type, person: nz(l.person), contact: nz(l.contact), address: nz(l.address), active: l.active })),
    requests: myReqs.map(r => ({
      id: r.id, requestedBy: r.requestedBy, txnDate: r.txnDate, remarks: nz(r.remarks), status: r.status, createdAt: stamp(r.createdAt)!,
      reviewedBy: nz(r.reviewedBy), reviewedAt: stamp(r.reviewedAt), reviewNote: nz(r.reviewNote), transferId: nz(r.transferId), fromReceipt: nz(r.fromReceipt), fromTransfer: nz(r.fromTransfer),
      items: reqItems.filter(i => i.requestId === r.id).map(i => ({ code: i.code, qty: i.qty, approvedQty: nz(i.approvedQty) })),
    })),
    transfers: myTrs.map(t => ({
      id: t.id, docType: t.docType, docNo: t.docNo, txnDate: t.txnDate, from: t.fromLoc, to: t.toLoc, remarks: nz(t.remarks), status: t.status,
      createdBy: t.createdBy, createdAt: stamp(t.createdAt)!, dispatchedBy: nz(t.dispatchedBy), dispatchedAt: stamp(t.dispatchedAt),
      items: trItems.filter(i => i.transferId === t.id).map(i => ({ code: i.code, qty: i.qty, remarks: nz(i.remarks) })),
    })),
    receipts: rcs.filter(r => trIds.has(r.transferId)).map(r => ({
      id: r.id, transferId: r.transferId, receiptNo: r.receiptNo, receivedBy: r.receivedBy, txnDate: r.txnDate, confirmedAt: stamp(r.confirmedAt)!, remarks: nz(r.remarks),
      items: rcItems.filter(i => i.receiptId === r.id).map(i => ({ code: i.code, accepted: i.accepted, damaged: i.damaged, short: i.short, remarks: nz(i.remarks) })),
    })),
    movements: mvs.map(m => ({
      id: 'MV-' + (1000 + m.id), code: m.code, qty: m.qty, from: m.fromLoc, to: m.toLoc, type: m.type === 'RETURN' ? 'SHORT' : m.type,
      ref: m.ref, person: m.person, txnDate: m.txnDate, date: parts(m.createdAt).date, time: parts(m.createdAt).time,
    })),
    settings: { company: settings.company, user: actor.name, role: actor.role === 'admin' ? 'purchase' : actor.role, lowStock: settings.lowStock, readNotes: [] as string[] },
  };
}
