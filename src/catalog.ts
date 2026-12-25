import { db, DomainError, rowToDish, rowToRestaurant, type DishRow, type RestaurantRow } from './db.ts';
import { haversineKm, etaMinutes, travelMinutes } from './geo.ts';
import { effectiveAllergens, sanitizeText, violations } from './safety.ts';
import { resolveCity, type User } from './auth.ts';

// Catalogue is read-only reference data (120 restaurants, 3,000 dishes); keep it in memory.
const restaurants: RestaurantRow[] = (db.prepare('SELECT * FROM restaurants ORDER BY id').all() as any[]).map(rowToRestaurant);
const dishes: DishRow[] = (db.prepare('SELECT * FROM dishes ORDER BY id').all() as any[]).map(rowToDish);
const restaurantById = new Map(restaurants.map((r) => [r.id, r]));
const dishById = new Map(dishes.map((d) => [d.id, d]));
const dishesByRestaurant = new Map<string, DishRow[]>();
for (const d of dishes) (dishesByRestaurant.get(d.restaurant_id) ?? dishesByRestaurant.set(d.restaurant_id, []).get(d.restaurant_id)!).push(d);

/** Cross-city delivery is not offered. */
export const MAX_DELIVERY_KM = 25;

export function getRestaurant(id: string): RestaurantRow {
  const r = restaurantById.get(String(id).toUpperCase());
  if (!r) throw new DomainError('NOT_FOUND', `Restaurant ${id} does not exist`, 404);
  return r;
}

export function getDish(id: string): DishRow {
  const d = dishById.get(String(id).toUpperCase());
  if (!d) throw new DomainError('NOT_FOUND', `Dish ${id} does not exist`, 404);
  return d;
}

export const distanceKm = (user: Pick<User, 'lat' | 'lng'>, r: RestaurantRow) => haversineKm(user.lat, user.lng, r.lat, r.lng);

export interface DishView {
  dish_id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: boolean; spice_level: number;
  allergens: string[]; price: number; prep_minutes: number; eta_minutes: number; rating: number;
  safe: boolean; blocked_reasons: string[];
}

export function dishView(d: DishRow, user: User): DishView {
  const r = getRestaurant(d.restaurant_id);
  const v = violations(d, user);
  return {
    dish_id: d.id, restaurant_id: d.restaurant_id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly,
    spice_level: d.spice_level, allergens: effectiveAllergens(d), price: d.price, prep_minutes: d.prep_minutes,
    eta_minutes: etaMinutes(d.prep_minutes, distanceKm(user, r)), rating: d.rating,
    safe: v.length === 0, blocked_reasons: v.map((x) => x.reason),
  };
}

export interface RestaurantView {
  restaurant_id: string; name: string; city: string; cuisine: string; description: string; description_flagged: boolean;
  rating: number; price_band: number; is_open: boolean; open_hours: string; distance_km: number; travel_minutes: number;
}

export function restaurantView(r: RestaurantRow, user: User): RestaurantView {
  const km = distanceKm(user, r);
  const s = sanitizeText(r.description);
  return {
    restaurant_id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, description: s.text, description_flagged: s.flagged,
    rating: r.rating, price_band: r.price_band, is_open: r.is_open, open_hours: r.open_hours,
    distance_km: Math.round(km * 10) / 10, travel_minutes: travelMinutes(km),
  };
}

const STOP = new Set(['a', 'an', 'the', 'some', 'any', 'for', 'me', 'with', 'and', 'of', 'to', 'please', 'want', 'order', 'get', 'i', 'my']);
function stem(w: string): string {
  if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'i';
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
  return w;
}
export function queryTokens(q: string): string[] {
  return q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !STOP.has(w)).map(stem);
}
const nameMatches = (name: string, tokens: string[]) => {
  const n = name.toLowerCase();
  return tokens.every((t) => n.includes(t) || n.includes(stem(t)));
};

export interface SearchFilters {
  city?: string; query?: string; cuisine?: string; dish_query?: string; veg_only?: boolean;
  max_price?: number; min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number;
  include_closed?: boolean; limit?: number;
}

export interface SearchResult {
  restaurant: RestaurantView;
  eta_minutes: number;
  matching_dishes: DishView[];
}

export function searchRestaurants(user: User, f: SearchFilters) {
  const city = f.city ? resolveCity(f.city) : user.city;
  const nameTokens = f.query ? queryTokens(f.query) : [];
  const dishTokens = f.dish_query ? queryTokens(f.dish_query) : [];
  const dishFilters = dishTokens.length > 0 || f.veg_only || f.max_price !== undefined || f.max_eta_minutes !== undefined || f.min_spice !== undefined || f.max_spice !== undefined;
  const limit = Math.min(Math.max(f.limit ?? 10, 1), 30);

  const results: SearchResult[] = [];
  const blocked: { dish_id: string; restaurant_id: string; name: string; reasons: string[] }[] = [];

  for (const r of restaurants) {
    if (r.city !== city) continue;
    if (f.include_closed === false && !r.is_open) continue;
    if (f.cuisine && !r.cuisine.toLowerCase().includes(f.cuisine.toLowerCase())) continue;
    if (f.min_rating !== undefined && r.rating < f.min_rating) continue;
    if (nameTokens.length && !nameMatches(r.name, nameTokens)) continue;
    const km = distanceKm(user, r);
    const matching: DishView[] = [];
    for (const d of dishesByRestaurant.get(r.id) ?? []) {
      if (dishTokens.length && !nameMatches(d.name, dishTokens)) continue;
      if (f.veg_only && d.veg_type !== 'veg') continue;
      if (f.max_price !== undefined && d.price > f.max_price) continue;
      if (f.min_spice !== undefined && d.spice_level < f.min_spice) continue;
      if (f.max_spice !== undefined && d.spice_level > f.max_spice) continue;
      if (f.max_eta_minutes !== undefined && etaMinutes(d.prep_minutes, km) > f.max_eta_minutes) continue;
      const v = dishView(d, user);
      if (v.safe) matching.push(v);
      else if (dishTokens.length && r.is_open && blocked.length < 5) blocked.push({ dish_id: d.id, restaurant_id: r.id, name: d.name, reasons: v.blocked_reasons });
    }
    if (dishFilters && matching.length === 0) continue;
    matching.sort((a, b) => b.rating - a.rating || a.eta_minutes - b.eta_minutes || a.price - b.price);
    const eta = matching.length ? Math.min(...matching.map((m) => m.eta_minutes)) : etaMinutes(Math.min(...(dishesByRestaurant.get(r.id) ?? []).map((d) => d.prep_minutes)), km);
    results.push({ restaurant: restaurantView(r, user), eta_minutes: eta, matching_dishes: matching.slice(0, 5) });
  }
  results.sort((a, b) => Number(b.restaurant.is_open) - Number(a.restaurant.is_open) || b.restaurant.rating - a.restaurant.rating || a.eta_minutes - b.eta_minutes);
  return { city, total_matches: results.length, results: results.slice(0, limit), blocked_dishes: blocked };
}

export function getMenu(user: User, restaurantId: string, onlySafe = false) {
  const r = getRestaurant(restaurantId);
  const menu = (dishesByRestaurant.get(r.id) ?? []).map((d) => dishView(d, user)).filter((d) => !onlySafe || d.safe);
  return { restaurant: restaurantView(r, user), menu };
}
