import { randomBytes, scryptSync, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import { db, DomainError } from './db.ts';
import { normalizeAllergens, normalizeDiet, type Diet } from './safety.ts';

export interface User {
  id: string; email: string; name: string; address: string; city: string; lat: number; lng: number;
  diet: Diet; allergens: string[]; budget: number;
}

export interface ProfileInput {
  name?: string; address?: string; city?: string; lat?: number; lng?: number;
  diet?: string; allergens?: string[]; budget?: number;
}

const rowToUser = (r: any): User => ({
  id: r.id, email: r.email, name: r.name, address: r.address, city: r.city, lat: r.lat, lng: r.lng,
  diet: r.diet, allergens: JSON.parse(r.allergens), budget: r.budget,
});

export function listCities(): string[] {
  return (db.prepare('SELECT DISTINCT city FROM restaurants ORDER BY city').all() as { city: string }[]).map((r) => r.city);
}

const CITY_ALIASES: Record<string, string> = { bangalore: 'bengaluru', bombay: 'mumbai', madras: 'chennai', 'new delhi': 'delhi', poona: 'pune' };

export function resolveCity(input: string | undefined): string {
  const cities = listCities();
  if (!input) return cities[0];
  const key = input.trim().toLowerCase();
  const wanted = CITY_ALIASES[key] ?? key;
  const found = cities.find((c) => c.toLowerCase() === wanted);
  if (!found) throw new DomainError('INVALID_CITY', `City must be one of: ${cities.join(', ')}`, 400);
  return found;
}

function cityCentre(city: string): { lat: number; lng: number } {
  const r = db.prepare('SELECT AVG(lat) AS lat, AVG(lng) AS lng FROM restaurants WHERE city = ?').get(city) as { lat: number; lng: number };
  return { lat: Math.round(r.lat * 1e5) / 1e5, lng: Math.round(r.lng * 1e5) / 1e5 };
}

function hashPassword(pw: string, salt: string): string {
  return scryptSync(pw, salt, 64).toString('hex');
}

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

export function issueToken(userId: string, kind: 'session' | 'eval' | 'mcp' = 'session'): string {
  const token = 'tw_' + randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO tokens VALUES (?,?,?,?)').run(hashToken(token), userId, kind, Date.now());
  return token;
}

export function userFromToken(token: string | undefined): User | null {
  if (!token) return null;
  const row = db.prepare('SELECT u.* FROM tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?').get(hashToken(token));
  return row ? rowToUser(row) : null;
}

function validateProfile(p: ProfileInput, base: Partial<User> = {}) {
  const city = resolveCity(p.city ?? base.city);
  const diet = p.diet !== undefined ? normalizeDiet(p.diet) : base.diet ?? 'veg';
  if (!diet) throw new DomainError('INVALID_DIET', 'diet must be one of veg, jain, eggetarian, nonveg', 400);
  const allergens = p.allergens !== undefined ? normalizeAllergens(p.allergens) : base.allergens ?? [];
  const budget = p.budget !== undefined ? Number(p.budget) : base.budget ?? 500;
  if (!Number.isFinite(budget) || budget <= 0 || budget > 100000) throw new DomainError('INVALID_BUDGET', 'budget must be a positive number', 400);
  const centre = cityCentre(city);
  const cityChanged = base.city !== undefined && base.city !== city;
  const lat = p.lat ?? (cityChanged || base.lat === undefined ? centre.lat : base.lat);
  const lng = p.lng ?? (cityChanged || base.lng === undefined ? centre.lng : base.lng);
  const address = (p.address ?? (cityChanged ? undefined : base.address) ?? `Home, ${city}`).toString().slice(0, 200);
  return { city, diet, allergens, budget: Math.round(budget), lat, lng, address };
}

export function createUser(input: { email: string; password?: string; name?: string } & ProfileInput): User {
  const email = String(input.email ?? '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new DomainError('INVALID_EMAIL', 'A valid email is required', 400);
  if (input.password !== undefined && String(input.password).length < 8) throw new DomainError('WEAK_PASSWORD', 'Password must be at least 8 characters', 400);
  if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new DomainError('EMAIL_TAKEN', 'An account with this email already exists', 409);
  const p = validateProfile(input);
  const id = randomUUID();
  let salt: string | null = null;
  let hash: string | null = null;
  if (input.password) {
    salt = randomBytes(16).toString('hex');
    hash = hashPassword(String(input.password), salt);
  }
  db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
    id, email, (input.name ?? email.split('@')[0]).toString().slice(0, 80), hash, salt, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, Date.now(),
  );
  return getUser(id)!;
}

export function getUser(id: string): User | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  return row ? rowToUser(row) : null;
}

export function login(email: string, password: string): { user: User; token: string } {
  const row: any = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email ?? '').trim().toLowerCase());
  const bad = new DomainError('INVALID_CREDENTIALS', 'Invalid email or password', 401);
  if (!row || !row.pw_hash) throw bad;
  const a = Buffer.from(hashPassword(String(password ?? ''), row.pw_salt), 'hex');
  const b = Buffer.from(row.pw_hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw bad;
  return { user: rowToUser(row), token: issueToken(row.id, 'session') };
}

export function updateProfile(user: User, input: ProfileInput): User {
  const p = validateProfile(input, user);
  const name = input.name !== undefined ? String(input.name).slice(0, 80) : user.name;
  db.prepare('UPDATE users SET name=?, address=?, city=?, lat=?, lng=?, diet=?, allergens=?, budget=? WHERE id=?').run(
    name, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, user.id,
  );
  return getUser(user.id)!;
}

/** Fresh user with the given profile and a bearer token. Used by POST /api/eval/token. */
export function createEvalUser(profile: ProfileInput): { user: User; token: string } {
  const user = createUser({ email: `eval-${randomBytes(8).toString('hex')}@eval.twiggy.local`, name: 'Eval user', ...profile });
  return { user, token: issueToken(user.id, 'eval') };
}
