import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.ts';

const here = dirname(fileURLToPath(import.meta.url));
export const dataDir = resolve(here, '..', 'data');

export class DomainError extends Error {
  code: string;
  status: number;
  details?: unknown;
  constructor(code: string, message: string, status = 400, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface RestaurantRow {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface DishRow {
  id: string; restaurant_id: string; name: string; veg_type: 'veg' | 'egg' | 'nonveg'; jain_friendly: boolean;
  spice_level: number; allergens: string[]; price: number; prep_minutes: number; rating: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  pw_hash TEXT,
  pw_salt TEXT,
  address TEXT NOT NULL,
  city TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  diet TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens TEXT NOT NULL DEFAULT '[]',
  budget INTEGER NOT NULL DEFAULT 500,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL, description TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL, rating REAL NOT NULL, open_hours TEXT NOT NULL, is_open INTEGER NOT NULL, price_band INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_restaurants_city ON restaurants(city);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  veg_type TEXT NOT NULL, jain_friendly INTEGER NOT NULL, spice_level INTEGER NOT NULL, allergens TEXT NOT NULL,
  price INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, rating REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dishes_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (user_id, dish_id)
);
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash TEXT NOT NULL,
  total INTEGER NOT NULL,
  warnings TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items TEXT NOT NULL,
  total INTEGER NOT NULL,
  address TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  status TEXT NOT NULL,
  eta_minutes INTEGER NOT NULL,
  schedule TEXT NOT NULL,
  timeline TEXT NOT NULL,
  placed_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, placed_at DESC);
`;

function open(): DatabaseSync {
  if (config.dbPath !== ':memory:') mkdirSync(dirname(resolve(config.dbPath)), { recursive: true });
  const db = new DatabaseSync(config.dbPath);
  db.exec('PRAGMA foreign_keys = ON;');
  if (config.dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
}

export const db = open();

export function tx<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Idempotent seed from data/*.json. Ids are kept exactly as in the dataset. */
export function seed(): void {
  const count = (db.prepare('SELECT COUNT(*) AS c FROM restaurants').get() as { c: number }).c;
  if (count > 0) return;
  const restaurants: RestaurantRow[] = JSON.parse(readFileSync(resolve(dataDir, 'restaurants.json'), 'utf8'));
  const dishes: DishRow[] = JSON.parse(readFileSync(resolve(dataDir, 'dishes.json'), 'utf8'));
  tx(() => {
    const ir = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const r of restaurants) ir.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    const id = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const d of dishes) id.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens), d.price, d.prep_minutes, d.rating);
  });
}

seed();

export const rowToRestaurant = (r: any): RestaurantRow => ({ ...r, is_open: !!r.is_open });
export const rowToDish = (r: any): DishRow => ({ ...r, jain_friendly: !!r.jain_friendly, allergens: JSON.parse(r.allergens) });
