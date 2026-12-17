import { sql } from 'drizzle-orm';
import { createHash } from 'node:crypto';
import type { Db } from '../db/client.js';
import { auditLog, idempotencyKeys, counters } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { DomainError } from './errors.js';

export type Role = 'admin' | 'purchase' | 'store' | 'site';
export interface Actor { id: string; name: string; role: Role; locationId: string | null }

export const today = () => new Date().toISOString().slice(0, 10);

export async function nextId(tx: Db, prefix: string): Promise<string> {
  const [r] = await tx.insert(counters).values({ name: prefix, value: 1001 })
    .onConflictDoUpdate({ target: counters.name, set: { value: sql`${counters.value} + 1` } }).returning({ v: counters.value });
  return `${prefix}-${r!.v}`;
}

export const audit = (tx: Db, actor: Actor, action: string, entity: string, entityId: string | null, detail?: unknown) =>
  tx.insert(auditLog).values({ actor: actor.name, action, entity, entityId, detail: detail as any });

export function requireRole(actor: Actor, ...roles: Role[]) {
  if (actor.role !== 'admin' && !roles.includes(actor.role)) throw new DomainError('forbidden', `Role '${actor.role}' cannot perform this action`);
}

/**
 * Run fn at most once per (key, payload). Replay with the same payload returns the stored result;
 * the same key with a different payload is a conflict. Must be called inside a transaction.
 */
export async function idempotent<T>(tx: Db, key: string | undefined, scope: string, payload: unknown, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  const hash = createHash('sha256').update(scope + JSON.stringify(payload)).digest('hex');
  const ins = await tx.insert(idempotencyKeys).values({ key, scope, requestHash: hash }).onConflictDoNothing().returning({ key: idempotencyKeys.key });
  if (!ins.length) {
    const [row] = await tx.select().from(idempotencyKeys).where(eq(idempotencyKeys.key, key));
    if (!row || row.requestHash !== hash) throw new DomainError('conflict', 'Idempotency-Key was already used with a different request');
    return row.response as T;
  }
  const result = await fn();
  await tx.update(idempotencyKeys).set({ response: result as any }).where(eq(idempotencyKeys.key, key));
  return result;
}
