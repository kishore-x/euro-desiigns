import { randomBytes, scrypt as _scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { sign, verify } from 'hono/jwt';
import type { Db } from '../db/client.js';
import { users } from '../db/schema.js';
import { DomainError } from './errors.js';
import { type Actor, type Role, audit, requireRole } from './common.js';

const scrypt = promisify(_scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;

export async function hashPassword(pw: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}`;
}
async function checkPassword(pw: string, stored: string): Promise<boolean> {
  const [s, h] = stored.split(':');
  if (!s || !h) return false;
  const got = await scrypt(pw, Buffer.from(s, 'hex'), 64), want = Buffer.from(h, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

const TTL = 60 * 60 * 12;
export const issueToken = (secret: string, u: { id: string }) => sign({ sub: u.id, exp: Math.floor(Date.now() / 1000) + TTL }, secret, 'HS256');

export async function login(db: Db, secret: string, username: string, password: string) {
  const [u] = await db.select().from(users).where(eq(users.username, username.toLowerCase()));
  // always run a hash so unknown users and wrong passwords take the same time
  const ok = await checkPassword(password, u?.passwordHash ?? '00:00');
  if (!u || !u.active || !ok) throw new DomainError('unauthorized', 'Invalid username or password');
  return { token: await issueToken(secret, u), user: publicUser(u) };
}

/** Beta only: sign in as an existing active user with no password. Callers must gate this. */
export async function loginWithoutPassword(db: Db, secret: string, username: string) {
  const [u] = await db.select().from(users).where(eq(users.username, username.toLowerCase()));
  if (!u || !u.active) throw new DomainError('unauthorized', 'Unknown or inactive user');
  return { token: await issueToken(secret, u), user: publicUser(u) };
}

export async function actorFromToken(db: Db, secret: string, token: string): Promise<Actor | null> {
  try {
    const p = await verify(token, secret, 'HS256');
    const [u] = await db.select().from(users).where(eq(users.id, String(p.sub)));
    return u && u.active ? { id: u.id, name: u.name, role: u.role, locationId: u.locationId } : null;
  } catch { return null; }
}

export const publicUser = (u: typeof users.$inferSelect) => ({ id: u.id, username: u.username, name: u.name, role: u.role, locationId: u.locationId, active: u.active });

export async function createUser(tx: Db, actor: Actor, i: { username: string; name: string; password: string; role: Role; locationId?: string | null }) {
  requireRole(actor);
  const username = i.username.toLowerCase();
  const [dup] = await tx.select().from(users).where(eq(users.username, username));
  if (dup) throw new DomainError('conflict', `Username ${username} is taken`);
  const id = 'U-' + randomBytes(5).toString('hex');
  await tx.insert(users).values({ id, username, name: i.name, role: i.role, locationId: i.locationId ?? null, passwordHash: await hashPassword(i.password) });
  await audit(tx, actor, 'create', 'user', id);
  return { id };
}

export async function updateUser(tx: Db, actor: Actor, id: string, p: { name?: string; password?: string; role?: Role; locationId?: string | null; active?: boolean }) {
  requireRole(actor);
  const { password, ...rest } = p;
  const set = { ...rest, ...(password ? { passwordHash: await hashPassword(password) } : {}) };
  if (!Object.keys(set).length) throw new DomainError('validation', 'Nothing to update');
  const r = await tx.update(users).set(set).where(eq(users.id, id)).returning({ id: users.id });
  if (!r.length) throw new DomainError('not_found', 'User not found');
  await audit(tx, actor, 'update', 'user', id, { ...rest, password: password ? '***' : undefined });
  return { id };
}
