import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { locations, materials } from '../db/schema.js';
import { DomainError } from './errors.js';
import { type Actor, audit, requireRole } from './common.js';

type Mat = typeof materials.$inferInsert;
type Loc = typeof locations.$inferInsert;

export async function createMaterial(tx: Db, actor: Actor, m: Mat) {
  requireRole(actor, 'store', 'purchase');
  const [dup] = await tx.select().from(materials).where(eq(materials.code, m.code));
  if (dup) throw new DomainError('conflict', `Material ${m.code} already exists`);
  await tx.insert(materials).values(m);
  await audit(tx, actor, 'create', 'material', m.code);
  return { code: m.code };
}

export async function updateMaterial(tx: Db, actor: Actor, code: string, p: Partial<Omit<Mat, 'code'>>) {
  requireRole(actor, 'store', 'purchase');
  const r = await tx.update(materials).set(p).where(eq(materials.code, code)).returning({ code: materials.code });
  if (!r.length) throw new DomainError('not_found', `Material ${code} not found`);
  await audit(tx, actor, 'update', 'material', code, p);
  return { code };
}

/** Bulk import: valid rows are inserted, duplicates/invalid rows are reported and skipped. */
export async function importMaterials(tx: Db, actor: Actor, rows: Partial<Mat>[]) {
  requireRole(actor, 'store', 'purchase');
  const have = new Set((await tx.select({ c: materials.code }).from(materials)).map(r => r.c));
  const ok: Mat[] = [], errors: { row: number; error: string }[] = [];
  rows.forEach((r, n) => {
    const code = r.code?.trim(), name = r.name?.trim(), unit = r.unit?.trim();
    if (!code || !name || !unit) return void errors.push({ row: n + 1, error: 'Code, Name and Unit are required' });
    if (have.has(code)) return void errors.push({ row: n + 1, error: `Duplicate code ${code}` });
    have.add(code);
    ok.push({ code, name, unit, category: r.category?.trim() || 'Other', description: r.description?.trim() || null });
  });
  if (ok.length) await tx.insert(materials).values(ok);
  await audit(tx, actor, 'import', 'material', null, { imported: ok.length, skipped: errors.length });
  return { imported: ok.length, errors };
}

export async function createLocation(tx: Db, actor: Actor, l: Loc) {
  requireRole(actor, 'store', 'purchase');
  const [dup] = await tx.select().from(locations).where(eq(locations.id, l.id));
  if (dup) throw new DomainError('conflict', `Location ${l.id} already exists`);
  await tx.insert(locations).values(l);
  await audit(tx, actor, 'create', 'location', l.id);
  return { id: l.id };
}

export async function updateLocation(tx: Db, actor: Actor, id: string, p: Partial<Omit<Loc, 'id'>>) {
  requireRole(actor, 'store', 'purchase');
  const r = await tx.update(locations).set(p).where(eq(locations.id, id)).returning({ id: locations.id });
  if (!r.length) throw new DomainError('not_found', `Location ${id} not found`);
  await audit(tx, actor, 'update', 'location', id, p);
  return { id };
}
