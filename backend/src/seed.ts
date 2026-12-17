import { sql } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { locations, materials, movements, users } from './db/schema.js';
import { hashPassword } from './domain/auth.js';

const MATS: [string, string, string, string][] = [
  ['MAT-001', 'TMT Steel Bar 12mm', 'Steel', 'kg'], ['MAT-002', 'TMT Steel Bar 16mm', 'Steel', 'kg'],
  ['MAT-003', 'OPC Cement 53 Grade', 'Cement', 'bag'], ['MAT-004', 'PPC Cement', 'Cement', 'bag'],
  ['MAT-005', 'River Sand', 'Aggregate', 'm³'], ['MAT-006', '20mm Blue Metal', 'Aggregate', 'm³'],
  ['MAT-007', 'AAC Block 600x200x100', 'Block', 'nos'], ['MAT-008', 'Copper Wire 2.5sqmm', 'Electrical', 'm'],
  ['MAT-009', 'PVC Pipe 4 inch', 'Plumbing', 'm'], ['MAT-010', 'Binding Wire 18 SWG', 'Steel', 'kg'],
  ['MAT-011', 'Shuttering Ply 12mm', 'Shuttering', 'nos'], ['MAT-012', 'Safety Helmet', 'Safety', 'nos'],
];
const OPENING: Record<string, [number, number]> = {
  'MAT-001': [5000, 400], 'MAT-002': [4200, 250], 'MAT-003': [800, 60], 'MAT-004': [500, 0], 'MAT-005': [120, 8], 'MAT-006': [90, 6],
  'MAT-007': [3200, 150], 'MAT-008': [6000, 300], 'MAT-009': [900, 40], 'MAT-010': [600, 30], 'MAT-011': [240, 12], 'MAT-012': [150, 20],
};
export const CENTRAL = 'CST-01', SITE = 'SITE-01';

/** Idempotent first-boot seed. Users get the given password (admin one only if the table is empty). */
export async function seed(db: Db, opts: { password: string; demoData: boolean }) {
  await db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(42)`);
    const have = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if (have[0]!.n === 0) {
      const hash = await hashPassword(opts.password);
      await tx.insert(users).values([
        { id: 'U-admin', username: 'admin', name: 'Administrator', role: 'admin', passwordHash: hash },
        { id: 'U-purchase', username: 'purchase', name: 'Head Office', role: 'purchase', passwordHash: hash },
        { id: 'U-store', username: 'store', name: 'R. Suresh', role: 'store', passwordHash: hash },
        { id: 'U-site', username: 'site', name: 'Site Manager', role: 'site', locationId: SITE, passwordHash: hash },
      ]);
    }
    const hasMats = await tx.select({ n: sql<number>`count(*)::int` }).from(materials);
    if (!opts.demoData || hasMats[0]!.n > 0) return;
    await tx.insert(locations).values([
      { id: CENTRAL, code: 'LOC-001', name: 'Central Store', type: 'store', person: 'R. Suresh', contact: '+91 98400 10001', address: 'Euro Desiigns HO Yard, Salem' },
      { id: SITE, code: 'LOC-002', name: 'Lloyds Metals Site', type: 'site', person: 'Site Engineer', contact: '+91 98400 10002', address: 'Gadchiroli, Maharashtra' },
    ]);
    await tx.insert(materials).values(MATS.map(([code, name, category, unit]) => ({ code, name, category, unit })));
    const d = '2026-11-01', mv: (typeof movements.$inferInsert)[] = [];
    for (const [code, [c, s]] of Object.entries(OPENING)) {
      if (c > 0) mv.push({ code, qty: c, fromLoc: 'OPENING', toLoc: CENTRAL, type: 'OPEN', ref: 'Opening balance', person: 'R. Suresh', txnDate: d });
      if (s > 0) mv.push({ code, qty: s, fromLoc: 'OPENING', toLoc: SITE, type: 'OPEN', ref: 'Opening balance', person: 'R. Suresh', txnDate: d });
    }
    await tx.insert(movements).values(mv);
  });
}
