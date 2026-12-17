import { and, eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { movements, locations, materials } from '../db/schema.js';
import { DomainError } from './errors.js';

export const VIRTUAL = ['OPENING', 'PURCHASE', 'TRANSIT', 'DAMAGED', 'LOSS'] as const;
const UNLIMITED = ['OPENING', 'PURCHASE'];
export const isVirtual = (id: string) => (VIRTUAL as readonly string[]).includes(id);
export const round3 = (n: number) => Math.round(n * 1000) / 1000;

export type MoveType = typeof movements.$inferInsert['type'];
export interface MoveInput { code: string; qty: number; from: string; to: string; type: MoveType; ref: string; person: string; txnDate: string }

async function lock(tx: Db, loc: string, code: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${loc + '|' + code}))`);
}

/** Net balance of one account for one material, computed only from the ledger. */
export async function balance(tx: Db, loc: string, code: string): Promise<number> {
  const [r] = await tx.select({
    v: sql<string>`coalesce(sum(case when ${movements.toLoc} = ${loc} then ${movements.qty} else 0 end) - sum(case when ${movements.fromLoc} = ${loc} then ${movements.qty} else 0 end), 0)::text`,
  }).from(movements).where(and(eq(movements.code, code), sql`(${movements.toLoc} = ${loc} or ${movements.fromLoc} = ${loc})`));
  return round3(Number(r?.v ?? 0));
}

/** Append one ledger entry. Every account except OPENING/PURCHASE must stay >= 0. */
export async function postMovement(tx: Db, m: MoveInput): Promise<void> {
  if (!(m.qty > 0) || !Number.isFinite(m.qty)) throw new DomainError('validation', `Quantity must be positive (${m.code})`);
  if (m.from === m.to) throw new DomainError('validation', 'Movement source and destination are the same');
  if (!UNLIMITED.includes(m.from)) {
    await lock(tx, m.from, m.code);
    const have = await balance(tx, m.from, m.code);
    if (have < m.qty) throw new DomainError('insufficient_stock', `Insufficient stock of ${m.code} at ${m.from}: have ${have}, need ${m.qty}`, { code: m.code, location: m.from, have, need: m.qty });
  }
  await tx.insert(movements).values({ ...m, fromLoc: m.from, toLoc: m.to });
}

/** Per-material, per-account balances. Filters are optional. */
export async function balances(db: Db, f: { loc?: string; code?: string } = {}) {
  const side = (locCol: any, sign: 1 | -1) => db.select({
    loc: sql<string>`${locCol}`.as('loc'), code: movements.code,
    net: sql<string>`(${sign === 1 ? sql`sum(${movements.qty})` : sql`-sum(${movements.qty})`})::text`.as("net"),
  }).from(movements).where(and(f.loc ? eq(locCol, f.loc) : undefined, f.code ? eq(movements.code, f.code) : undefined)).groupBy(locCol, movements.code);
  const [a, b] = await Promise.all([side(movements.toLoc, 1), side(movements.fromLoc, -1)]);
  const out = new Map<string, number>();
  for (const r of [...a, ...b]) out.set(r.loc + '|' + r.code, round3((out.get(r.loc + '|' + r.code) ?? 0) + Number(r.net)));
  return [...out].map(([k, qty]) => { const [loc, code] = k.split('|') as [string, string]; return { loc, code, qty }; });
}

/** Stock view: per material and real location — opening, current, plus company-wide transit/damaged/loss. */
export async function stockView(db: Db) {
  const [mats, locs, bal, openRows] = await Promise.all([
    db.select().from(materials), db.select().from(locations), balances(db),
    db.select({ loc: movements.toLoc, code: movements.code, v: sql<string>`sum(${movements.qty})::text` })
      .from(movements).where(and(eq(movements.type, 'OPEN'), eq(movements.fromLoc, 'OPENING'))).groupBy(movements.toLoc, movements.code),
  ]);
  const cur = new Map(bal.map(b => [b.loc + '|' + b.code, b.qty]));
  const opening = new Map(openRows.map(r => [r.loc + '|' + r.code, Number(r.v)]));
  return mats.map(m => {
    const perLocation = Object.fromEntries(locs.map(l => {
      const k = l.id + '|' + m.code, o = opening.get(k) ?? 0, c = cur.get(k) ?? 0;
      return [l.id, { opening: o, movement: round3(c - o), current: c }];
    }));
    const transit = cur.get('TRANSIT|' + m.code) ?? 0;
    const total = round3(Object.values(perLocation).reduce((s, v) => s + v.current, 0) + transit);
    return { code: m.code, name: m.name, category: m.category, unit: m.unit, active: m.active, perLocation, inTransit: transit, damaged: cur.get('DAMAGED|' + m.code) ?? 0, loss: cur.get('LOSS|' + m.code) ?? 0, total };
  });
}
