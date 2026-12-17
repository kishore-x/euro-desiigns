import { drizzle as drizzlePg } from 'drizzle-orm/postgres-js';
import { migrate as migratePg } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import type { PgDatabase } from 'drizzle-orm/pg-core';
import * as schema from './schema.js';

export type Db = PgDatabase<any, typeof schema>;
export const MIGRATIONS = new URL('../../migrations', import.meta.url).pathname;

export async function connect(url: string): Promise<{ db: Db; close: () => Promise<void> }> {
  const sql = postgres(url, { max: 10, idle_timeout: 20, onnotice: () => {} });
  const db = drizzlePg(sql, { schema }) as unknown as Db;
  await migratePg(db as any, { migrationsFolder: MIGRATIONS });
  return { db, close: () => sql.end({ timeout: 5 }) };
}

export { schema };
