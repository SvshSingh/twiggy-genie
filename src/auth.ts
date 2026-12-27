import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import type { Queryable, Db } from './db.js';
import { CITIES, distanceKm, normalizeAllergens, normalizeCity, normalizeDiet, type User } from './domain.js';
import { AppError } from './errors.js';

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
export const newId = (prefix: string, bytes = 9) => `${prefix}_${randomBytes(bytes).toString('base64url')}`;
export const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const USER_COLS = 'u.id,u.name,u.email,u.city,u.address,u.lat,u.lng,u.diet,u.allergens,u.budget';

async function hashPassword(pw: string) { const salt = randomBytes(16); return `${salt.toString('hex')}:${(await scrypt(pw, salt, 64)).toString('hex')}`; }
async function checkPassword(pw: string, stored: string) {
  const [salt, hash] = stored.split(':') as [string, string];
  return timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
}
const DUMMY_HASH = `${'00'.repeat(16)}:${'00'.repeat(64)}`;

export interface ProfileInput { name?: string; city: string; address?: string; lat?: number; lng?: number; diet: string; allergens: string[]; budget?: number }

function profile(p: ProfileInput) {
  const city = normalizeCity(p.city);
  const centre = CITIES[city]!;
  const at = p.lat !== undefined && p.lng !== undefined ? { lat: p.lat, lng: p.lng } : centre;
  if (distanceKm(at, centre) > 60) throw new AppError('INVALID_LOCATION', `That location is not in ${city}`);
  return { name: p.name?.trim() || 'Guest', city, address: p.address?.trim() || `City centre, ${city}`, ...at,
    diet: normalizeDiet(p.diet), allergens: normalizeAllergens(p.allergens), budget: p.budget ?? 500 };
}

export async function createUser(db: Queryable, input: ProfileInput, login?: { email: string; password: string }): Promise<string> {
  const p = profile(input);
  const id = newId('usr');
  const rows = await db.query(`INSERT INTO users(id,email,password_hash,name,city,address,lat,lng,diet,allergens,budget)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [id, login?.email.toLowerCase() ?? null, login ? await hashPassword(login.password) : null, p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.budget]);
  if (!rows.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists', 409);
  await db.query('INSERT INTO carts(user_id) VALUES($1)', [id]);
  return id;
}

export async function updateProfile(db: Queryable, userId: string, input: ProfileInput) {
  const p = profile(input);
  await db.query('UPDATE users SET name=$2,city=$3,address=$4,lat=$5,lng=$6,diet=$7,allergens=$8,budget=$9 WHERE id=$1',
    [userId, p.name, p.city, p.address, p.lat, p.lng, p.diet, p.allergens, p.budget]);
}

export async function login(db: Queryable, email: string, password: string): Promise<string> {
  const [u] = await db.query<{ id: string; password_hash: string | null }>('SELECT id,password_hash FROM users WHERE email=$1', [email.toLowerCase()]);
  const ok = await checkPassword(password, u?.password_hash ?? DUMMY_HASH); // same work whether or not the user exists
  if (!u?.password_hash || !ok) throw new AppError('BAD_CREDENTIALS', 'Wrong email or password', 401);
  return u.id;
}

/** Tokens are random and only their hash is stored, so a database leak does not leak sessions. */
export async function issueToken(db: Queryable, userId: string, kind: 'web' | 'mcp', days: number) {
  const token = `twg_${randomBytes(32).toString('base64url')}`;
  await db.query(`DELETE FROM tokens WHERE expires_at < now()`);
  await db.query(`INSERT INTO tokens VALUES($1,$2,$3, now() + $4 * interval '1 day')`, [sha(token), userId, kind, days]);
  return token;
}
export const revokeToken = (db: Queryable, token: string) => db.query('DELETE FROM tokens WHERE token_hash=$1', [sha(token)]);
export const revokeMcpTokens = (db: Queryable, userId: string) => db.query(`DELETE FROM tokens WHERE user_id=$1 AND kind='mcp'`, [userId]);

export async function userForToken(db: Db, token: string): Promise<User | null> {
  const [u] = await db.query<User>(`SELECT ${USER_COLS} FROM tokens t JOIN users u ON u.id=t.user_id WHERE t.token_hash=$1 AND t.expires_at > now()`, [sha(token)]);
  return u ?? null;
}
export async function getUser(db: Queryable, id: string): Promise<User> {
  const [u] = await db.query<User>(`SELECT ${USER_COLS} FROM users u WHERE id=$1`, [id]);
  if (!u) throw new AppError('NOT_FOUND', 'User not found', 404);
  return u;
}
