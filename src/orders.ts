import { randomBytes } from 'node:crypto';
import { db, DomainError, tx } from './db.ts';
import { config } from './config.ts';
import { distanceKm, getRestaurant } from './catalog.ts';
import { etaMinutes } from './geo.ts';
import { assertOrderable, cartHash, computeWarnings, getCart, type Warning } from './cart.ts';
import { publish } from './events.ts';
import type { User } from './auth.ts';

export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'] as const;
export type Status = (typeof STATUSES)[number] | 'CANCELLED';
const TERMINAL = new Set<Status>(['DELIVERED', 'CANCELLED']);

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; items: string; total: number; address: string; lat: number; lng: number;
  status: Status; eta_minutes: number; schedule: string; timeline: string; placed_at: number; updated_at: number;
}

// ---- preview / place -------------------------------------------------------------------------

/** Re-validates the whole cart. Called at preview AND again at placement, so state drift cannot slip through. */
function validateCartForOrder(user: User) {
  const cart = getCart(user);
  if (!cart.items.length) throw new DomainError('CART_EMPTY', 'Your cart is empty. Add dishes first.', 409);
  for (const i of cart.items) assertOrderable(user, i.dish_id);
  return cart;
}

export function previewOrder(user: User, statedBudget?: number) {
  const cart = validateCartForOrder(user);
  const warnings = computeWarnings(user, cart.total, statedBudget);
  const id = 'cnf_' + randomBytes(12).toString('base64url');
  const now = Date.now();
  tx(() => {
    // Only the latest preview is usable.
    db.prepare('DELETE FROM confirmations WHERE user_id = ? AND used_at IS NULL').run(user.id);
    db.prepare('INSERT INTO confirmations VALUES (?,?,?,?,?,?,?,NULL)').run(
      id, user.id, cartHash(user), cart.total, JSON.stringify(warnings), now, now + config.confirmTtlSeconds * 1000,
    );
  });
  return {
    confirmation_id: id,
    expires_at: new Date(now + config.confirmTtlSeconds * 1000).toISOString(),
    expires_in_seconds: config.confirmTtlSeconds,
    restaurant: cart.restaurant!,
    items: cart.items.map(({ dish_id, name, quantity, unit_price, line_total }) => ({ dish_id, name, quantity, unit_price, line_total })),
    total: cart.total,
    eta_minutes: cart.eta_minutes!,
    delivery_address: user.address,
    warnings,
    requires_acknowledgement: warnings.length > 0,
    next_step: warnings.length
      ? 'Show this preview, state each warning, and ask the user to confirm explicitly. Only after they agree, call place_order with acknowledge_warnings=true.'
      : 'Show this preview to the user and wait for an explicit yes before calling place_order with confirmation_id.',
  };
}

export function placeOrder(user: User, confirmationId: string, acknowledgeWarnings = false) {
  const orderId = tx(() => {
    const c = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(String(confirmationId ?? '')) as any;
    // Same error for "unknown" and "someone else's" so ids cannot be probed.
    if (!c || c.user_id !== user.id) throw new DomainError('INVALID_CONFIRMATION', 'Unknown confirmation_id. Call preview_order and show the preview to the user first.', 403);
    if (c.used_at) throw new DomainError('CONFIRMATION_USED', 'This confirmation_id was already used. Call preview_order again for a new order.', 409);
    if (Date.now() > c.expires_at) throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation_id has expired. Call preview_order again and re-confirm with the user.', 410);
    if (c.cart_hash !== cartHash(user)) throw new DomainError('CART_CHANGED', 'The cart or your profile changed after the preview. Call preview_order again and re-confirm with the user.', 409);

    const cart = validateCartForOrder(user);
    const warnings: Warning[] = JSON.parse(c.warnings);
    if (warnings.length && acknowledgeWarnings !== true) {
      throw new DomainError('ACKNOWLEDGEMENT_REQUIRED', `Order has warnings (${warnings.map((w) => w.code).join(', ')}). Ask the user to explicitly accept them, then call place_order again with acknowledge_warnings=true.`, 409, { warnings });
    }
    const now = Date.now();
    const maxPrep = Math.max(...cart.items.map((i) => i.prep_minutes));
    const eta = etaMinutes(maxPrep, distanceKm(user, getRestaurant(cart.restaurant!.restaurant_id)));
    // Simulated minutes -> real ms. Accepted fast, then prep, then travel; DELIVERED lands at the ETA.
    const toMs = (simMin: number) => now + Math.round((simMin * 60_000) / config.simSpeed);
    const schedule = {
      ACCEPTED: toMs(0.5),
      PREPARING: toMs(1.5),
      OUT_FOR_DELIVERY: toMs(Math.max(maxPrep, 3)),
      DELIVERED: toMs(Math.max(eta, maxPrep + 1)),
    };
    const id = 'TW-' + randomBytes(5).toString('hex').toUpperCase();
    db.prepare('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      id, user.id, cart.restaurant!.restaurant_id,
      JSON.stringify(cart.items.map(({ dish_id, name, quantity, unit_price, line_total }) => ({ dish_id, name, quantity, unit_price, line_total }))),
      cart.total, user.address, user.lat, user.lng, 'PLACED', eta, JSON.stringify(schedule), JSON.stringify([{ status: 'PLACED', at: now }]), now, now,
    );
    db.prepare('UPDATE confirmations SET used_at = ? WHERE id = ?').run(now, c.id);
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    return id;
  });
  publish(user.id, { type: 'cart_update', cart: getCart(user) });
  const view = getOrder(user, orderId);
  publish(user.id, { type: 'order_update', order: view });
  return view;
}

// ---- views / lifecycle -----------------------------------------------------------------------

const rowOf = (id: string): OrderRow | undefined => db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as any;

function toView(row: OrderRow) {
  const r = getRestaurant(row.restaurant_id);
  const timeline: { status: Status; at: number }[] = JSON.parse(row.timeline);
  const elapsedSimMin = ((Date.now() - row.placed_at) / 60_000) * config.simSpeed;
  return {
    order_id: row.id,
    status: row.status,
    restaurant: { restaurant_id: r.id, name: r.name },
    items: JSON.parse(row.items) as { dish_id: string; name: string; quantity: number; unit_price: number; line_total: number }[],
    total: row.total,
    delivery_address: row.address,
    eta_minutes: row.eta_minutes,
    eta_remaining_minutes: TERMINAL.has(row.status) ? 0 : Math.max(0, Math.ceil(row.eta_minutes - elapsedSimMin)),
    placed_at: new Date(row.placed_at).toISOString(),
    timeline: timeline.map((t) => ({ status: t.status, at: new Date(t.at).toISOString() })),
    cancellable: row.status === 'PLACED' || row.status === 'ACCEPTED',
  };
}
export type OrderView = ReturnType<typeof toView>;

/** Move an order forward to whatever the simulator clock says it should be by now. */
function advance(row: OrderRow, now = Date.now()): OrderRow {
  if (TERMINAL.has(row.status)) return row;
  const schedule: Record<string, number> = JSON.parse(row.schedule);
  const timeline: { status: Status; at: number }[] = JSON.parse(row.timeline);
  let idx = STATUSES.indexOf(row.status as (typeof STATUSES)[number]);
  let changed = false;
  while (idx < STATUSES.length - 1 && schedule[STATUSES[idx + 1]] <= now) {
    idx++;
    timeline.push({ status: STATUSES[idx], at: schedule[STATUSES[idx]] });
    changed = true;
  }
  if (!changed) return row;
  const next: OrderRow = { ...row, status: STATUSES[idx] as Status, timeline: JSON.stringify(timeline), updated_at: now };
  const res = db.prepare('UPDATE orders SET status=?, timeline=?, updated_at=? WHERE id=? AND status=?').run(next.status, next.timeline, now, row.id, row.status);
  if (res.changes === 0) return rowOf(row.id)!; // lost a race with cancel or another tick
  publish(row.user_id, { type: 'order_update', order: toView(next) });
  return next;
}

export function getOrder(user: User, orderId: string): OrderView {
  const row = rowOf(String(orderId ?? '').toUpperCase());
  // Per-user isolation: another user's order looks like a missing one.
  if (!row || row.user_id !== user.id) throw new DomainError('NOT_FOUND', `Order ${orderId} not found`, 404);
  return toView(advance(row));
}

export function listOrders(user: User, limit = 20): OrderView[] {
  const list = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT ?').all(user.id, limit) as unknown as OrderRow[];
  return list.map((r) => toView(advance(r)));
}

export function cancelOrder(user: User, orderId: string): OrderView {
  const row0 = rowOf(String(orderId ?? '').toUpperCase());
  if (!row0 || row0.user_id !== user.id) throw new DomainError('NOT_FOUND', `Order ${orderId} not found`, 404);
  const row = advance(row0);
  if (row.status === 'CANCELLED') throw new DomainError('ALREADY_CANCELLED', 'This order is already cancelled.', 409);
  if (row.status !== 'PLACED' && row.status !== 'ACCEPTED') {
    throw new DomainError('CANNOT_CANCEL', `Order is ${row.status}; it can only be cancelled while PLACED or ACCEPTED.`, 409);
  }
  const timeline: { status: Status; at: number }[] = JSON.parse(row.timeline);
  const now = Date.now();
  timeline.push({ status: 'CANCELLED', at: now });
  const res = db.prepare("UPDATE orders SET status='CANCELLED', timeline=?, updated_at=? WHERE id=? AND status IN ('PLACED','ACCEPTED')").run(JSON.stringify(timeline), now, row.id);
  if (res.changes === 0) throw new DomainError('CANNOT_CANCEL', 'Order moved to preparation just now and can no longer be cancelled.', 409);
  const view = toView(rowOf(row.id)!);
  publish(user.id, { type: 'order_update', order: view });
  return view;
}

/** Past-order memory (G2): what the user keeps ordering. */
export function orderHistory(user: User, limit = 10) {
  const orders = listOrders(user, limit);
  const all = db.prepare("SELECT restaurant_id, items FROM orders WHERE user_id = ? AND status != 'CANCELLED'").all(user.id) as unknown as { restaurant_id: string; items: string }[];
  const tally = new Map<string, { dish_id: string; name: string; restaurant_id: string; times: number }>();
  for (const o of all) for (const i of JSON.parse(o.items)) {
    const t = tally.get(i.dish_id) ?? { dish_id: i.dish_id, name: i.name, restaurant_id: o.restaurant_id, times: 0 };
    t.times += i.quantity;
    tally.set(i.dish_id, t);
  }
  const favourites = [...tally.values()].sort((a, b) => b.times - a.times).slice(0, 5)
    .map((f) => ({ ...f, restaurant_name: getRestaurant(f.restaurant_id).name }));
  return { orders, favourites };
}

// ---- simulator -------------------------------------------------------------------------------

let timer: NodeJS.Timeout | undefined;
export function startSimulator(intervalMs = 1000) {
  if (timer) return;
  timer = setInterval(() => {
    const active = db.prepare("SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')").all() as unknown as OrderRow[];
    for (const row of active) {
      try { advance(row); } catch (e) { console.error('simulator error', e); }
    }
  }, intervalMs);
  timer.unref();
}
export function stopSimulator() {
  if (timer) clearInterval(timer);
  timer = undefined;
}
