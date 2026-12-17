import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { MIGRATIONS, schema, type Db } from '../src/db/client.js';
import { seed, CENTRAL, SITE } from '../src/seed.js';
import type { Actor } from '../src/domain/common.js';

export async function testDb(): Promise<Db> {
  const db = drizzle(new PGlite(), { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS });
  await seed(db as unknown as Db, { password: 'test-password-1', demoData: true });
  return db as unknown as Db;
}
export const store: Actor = { id: 'U-store', name: 'R. Suresh', role: 'store', locationId: CENTRAL };
export const site: Actor = { id: 'U-site', name: 'Site Engineer', role: 'site', locationId: SITE };
export const purchase: Actor = { id: 'U-purchase', name: 'PM', role: 'purchase', locationId: null };
export { CENTRAL, SITE };
