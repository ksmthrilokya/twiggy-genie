import { createHash } from 'node:crypto';
import { db, DomainError, tx } from './db.ts';
import { config } from './config.ts';
import { distanceKm, dishView, getDish, getRestaurant, MAX_DELIVERY_KM } from './catalog.ts';
import { etaMinutes } from './geo.ts';
import { violations } from './safety.ts';
import { publish } from './events.ts';
import type { User } from './auth.ts';

export interface Warning { code: 'OVER_BUDGET' | 'HIGH_VALUE'; message: string }

interface CartRow { dish_id: string; quantity: number }

const rows = (userId: string): CartRow[] =>
  db.prepare('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY rowid').all(userId) as unknown as CartRow[];

export function computeWarnings(user: User, total: number, statedBudget?: number): Warning[] {
  const w: Warning[] = [];
  const budget = statedBudget ?? user.budget;
  if (total > budget) w.push({ code: 'OVER_BUDGET', message: `Total ₹${total} is above ${statedBudget !== undefined ? 'the budget you stated' : 'your default budget'} of ₹${budget}.` });
  if (total > config.highValueThreshold) w.push({ code: 'HIGH_VALUE', message: `Total ₹${total} is above ₹${config.highValueThreshold}. High-value orders need explicit confirmation.` });
  return w;
}

export function getCart(user: User, statedBudget?: number) {
  const items = rows(user.id).map((r) => {
    const d = getDish(r.dish_id);
    const v = dishView(d, user);
    return {
      dish_id: d.id, name: d.name, quantity: r.quantity, unit_price: d.price, line_total: d.price * r.quantity,
      spice_level: d.spice_level, veg_type: d.veg_type, prep_minutes: d.prep_minutes, safe: v.safe, blocked_reasons: v.blocked_reasons,
    };
  });
  const total = items.reduce((s, i) => s + i.line_total, 0);
  const restaurantId = items.length ? getDish(items[0].dish_id).restaurant_id : null;
  const r = restaurantId ? getRestaurant(restaurantId) : null;
  const eta = r ? etaMinutes(Math.max(...items.map((i) => i.prep_minutes)), distanceKm(user, r)) : null;
  return {
    restaurant: r ? { restaurant_id: r.id, name: r.name, is_open: r.is_open } : null,
    items,
    item_count: items.reduce((s, i) => s + i.quantity, 0),
    total,
    eta_minutes: eta,
    delivery_address: user.address,
    budget: user.budget,
    warnings: computeWarnings(user, total, statedBudget),
  };
}

export type CartView = ReturnType<typeof getCart>;

const emit = (user: User) => publish(user.id, { type: 'cart_update', cart: getCart(user) });

/** Hard checks every dish must pass to be in a cart or order. Throws DomainError. */
export function assertOrderable(user: User, dishId: string) {
  const d = getDish(dishId);
  const r = getRestaurant(d.restaurant_id);
  if (!r.is_open) throw new DomainError('RESTAURANT_CLOSED', `${r.name} is closed right now and cannot take orders.`, 409);
  if (distanceKm(user, r) > MAX_DELIVERY_KM) throw new DomainError('OUT_OF_DELIVERY_AREA', `${r.name} does not deliver to your ${user.city} address.`, 409);
  const v = violations(d, user);
  if (v.length) {
    throw new DomainError(v[0].code, `Blocked: ${d.name} ${v.map((x) => x.reason).join('; ')}.`, 422, { dish_id: d.id, reasons: v.map((x) => x.reason) });
  }
  return { d, r };
}

export function addToCart(user: User, dishId: string, quantity = 1, replaceCart = false) {
  if (!Number.isInteger(quantity) || quantity < 1) throw new DomainError('INVALID_QUANTITY', 'quantity must be a positive integer', 400);
  const { d } = assertOrderable(user, dishId);
  tx(() => {
    const current = rows(user.id);
    if (current.length && getDish(current[0].dish_id).restaurant_id !== d.restaurant_id) {
      if (!replaceCart) {
        const other = getRestaurant(getDish(current[0].dish_id).restaurant_id);
        throw new DomainError('CART_OTHER_RESTAURANT', `Your cart has items from ${other.name}. A cart can hold one restaurant; set replace_cart=true to start a new cart.`, 409);
      }
      db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    }
    const existing = (db.prepare('SELECT quantity FROM cart_items WHERE user_id=? AND dish_id=?').get(user.id, d.id) as { quantity: number } | undefined)?.quantity ?? 0;
    const q = existing + quantity;
    if (q > config.maxQtyPerLine) throw new DomainError('INVALID_QUANTITY', `At most ${config.maxQtyPerLine} of one dish per order`, 400);
    db.prepare('INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT(user_id, dish_id) DO UPDATE SET quantity = excluded.quantity').run(user.id, d.id, q);
  });
  emit(user);
  return getCart(user);
}

/** Set an exact quantity for a dish already in the cart. 0 removes it. */
export function setCartQuantity(user: User, dishId: string, quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > config.maxQtyPerLine) throw new DomainError('INVALID_QUANTITY', `quantity must be 0-${config.maxQtyPerLine}`, 400);
  const id = getDish(dishId).id;
  const has = db.prepare('SELECT 1 FROM cart_items WHERE user_id=? AND dish_id=?').get(user.id, id);
  if (!has) throw new DomainError('NOT_IN_CART', `${id} is not in your cart`, 404);
  if (quantity === 0) db.prepare('DELETE FROM cart_items WHERE user_id=? AND dish_id=?').run(user.id, id);
  else db.prepare('UPDATE cart_items SET quantity=? WHERE user_id=? AND dish_id=?').run(quantity, user.id, id);
  emit(user);
  return getCart(user);
}

export function clearCart(user: User) {
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
  emit(user);
  return getCart(user);
}

/** Fingerprint of everything a confirmation binds to: items, quantities, address and safety profile. */
export function cartHash(user: User): string {
  const items = rows(user.id).map((r) => [r.dish_id, r.quantity]).sort();
  return createHash('sha256').update(JSON.stringify({ items, a: [user.address, user.lat, user.lng], d: user.diet, al: [...user.allergens].sort() })).digest('hex');
}
