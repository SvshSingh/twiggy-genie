import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { config } from './config.js';

export interface Queryable { query<T = any>(sql: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Queryable { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>; close(): Promise<void> }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL, description text NOT NULL,
  lat double precision NOT NULL, lng double precision NOT NULL, rating real NOT NULL,
  open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL);
CREATE INDEX IF NOT EXISTS restaurants_city ON restaurants(city);
CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id), name text NOT NULL,
  veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly boolean NOT NULL,
  spice_level int NOT NULL, allergens text[] NOT NULL, price int NOT NULL CHECK (price > 0),
  prep_minutes int NOT NULL, rating real NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY, email text UNIQUE, password_hash text, name text NOT NULL,
  city text NOT NULL, address text NOT NULL, lat double precision NOT NULL, lng double precision NOT NULL,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens text[] NOT NULL, budget int NOT NULL CHECK (budget > 0), created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('web','mcp')), expires_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);
CREATE TABLE IF NOT EXISTS carts (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text REFERENCES restaurants(id), constraints jsonb NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS cart_items (
  user_id text NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE, dish_id text NOT NULL REFERENCES dishes(id),
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50), PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL, stage int NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz);
CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  confirmation_id text NOT NULL UNIQUE REFERENCES confirmations(id),
  restaurant_id text NOT NULL REFERENCES restaurants(id), restaurant_name text NOT NULL,
  address text NOT NULL, total int NOT NULL, eta_minutes int NOT NULL,
  status text NOT NULL CHECK (status IN ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  next_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at) WHERE next_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS order_items (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE, dish_id text NOT NULL REFERENCES dishes(id),
  name text NOT NULL, unit_price int NOT NULL, quantity int NOT NULL, PRIMARY KEY (order_id, dish_id));
CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY, order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status text NOT NULL, at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS order_events_order ON order_events(order_id);
CREATE TABLE IF NOT EXISTS conversations (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  messages jsonb NOT NULL DEFAULT '[]', state jsonb NOT NULL DEFAULT '{}', updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS group_orders (
  id text PRIMARY KEY, host_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id text REFERENCES orders(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(), closed_at timestamptz);
CREATE UNIQUE INDEX IF NOT EXISTS group_orders_open ON group_orders(host_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS group_orders_order ON group_orders(order_id);
CREATE TABLE IF NOT EXISTS group_friends (
  id text PRIMARY KEY, group_id text NOT NULL REFERENCES group_orders(id) ON DELETE CASCADE, key_hash text NOT NULL UNIQUE,
  name text NOT NULL, diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')), allergens text[] NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS group_friends_group ON group_friends(group_id);
CREATE TABLE IF NOT EXISTS group_items (
  friend_id text NOT NULL REFERENCES group_friends(id) ON DELETE CASCADE, dish_id text NOT NULL REFERENCES dishes(id),
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 50), PRIMARY KEY (friend_id, dish_id));
ALTER TABLE order_items ADD COLUMN IF NOT EXISTS friends_only boolean NOT NULL DEFAULT false;
`;

const dataFile = async (name: string) =>
  JSON.parse(await readFile(fileURLToPath(new URL(`../data/${name}`, import.meta.url)), 'utf8'));

async function seed(db: Db) {
  const [row] = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dishes');
  if (row!.n > 0) return;
  const restaurants = await dataFile('restaurants.json');
  const dishes = await dataFile('dishes.json');
  await db.tx(async q => {
    await q.query(`INSERT INTO restaurants SELECT id,name,city,cuisine,description,lat,lng,rating,open_hours,is_open,price_band
      FROM jsonb_populate_recordset(NULL::restaurants, $1::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(restaurants)]);
    await q.query(`INSERT INTO dishes SELECT id,restaurant_id,name,veg_type,jain_friendly,spice_level,allergens,price,prep_minutes,rating
      FROM jsonb_populate_recordset(NULL::dishes, $1::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(dishes)]);
  });
}

export async function openDb(opts: { memory?: boolean } = {}): Promise<Db> {
  let db: Db;
  if (config.databaseUrl && !opts.memory) {
    const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });
    pool.on('error', e => console.error('postgres pool error', e.message));
    db = {
      query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
      tx: async fn => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn({ query: async (sql, params) => (await c.query(sql, params as any[])).rows });
          await c.query('COMMIT');
          return out;
        } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      },
      close: () => pool.end(),
    };
    await pool.query(SCHEMA);
  } else {
    const lite = await PGlite.create(opts.memory ? undefined : config.pgliteDir);
    db = {
      query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any[],
      tx: fn => lite.transaction(t => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[] })) as Promise<any>,
      close: () => lite.close(),
    };
    await lite.exec(SCHEMA);
  }
  await seed(db);
  return db;
}
