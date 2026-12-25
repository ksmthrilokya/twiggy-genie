import { violations } from '../safety.ts';
import type { GenieSession } from './genie.ts';
import { inr, isAffirmative, isNegative, parseEdit, parseRequest, renderPreview, type ParsedRequest } from './text.ts';

// Deterministic "offline" brain. It drives the exact same MCP tools through the exact same gate as the
// LLM brain, which makes evals reproducible without an API key and gives Genie a graceful fallback.

async function stream(s: GenieSession, text: string): Promise<string> {
  for (const chunk of text.match(/\S+\s*/g) ?? []) s.say(chunk);
  return text;
}

const spiceLabel = (n: number) => ['not spicy', 'very mild', 'mild', 'medium', 'hot', 'very hot'][n] ?? `spice ${n}`;

const CLARIFY_ANYTHING = 'Happy to help! What are you in the mood for: a particular dish, a cuisine, or a restaurant?';

interface Pick { dish: any; restaurant: any; eta: number }

function safe(s: GenieSession, dish: any): boolean {
  return violations({ name: dish.name, veg_type: dish.veg_type, jain_friendly: dish.jain_friendly, allergens: dish.allergens }, s.effectiveProfile()).length === 0;
}

function pickFrom(s: GenieSession, results: any[]): Pick | null {
  for (const r of results) {
    if (!r.restaurant.is_open) continue;
    const dish = r.matching_dishes.find((d: any) => d.safe && safe(s, d));
    if (dish) return { dish, restaurant: r.restaurant, eta: dish.eta_minutes };
  }
  return null;
}

function filtersFor(p: ParsedRequest, qty: number, overrides: Record<string, unknown> = {}) {
  const f: Record<string, unknown> = { include_closed: false, limit: 10 };
  if (p.restaurant) f.query = p.restaurant;
  if (p.dishTokens.length) f.dish_query = p.dishTokens.join(' ');
  // A named dish is searched directly; a cuisine derived from it would only hide dishes served elsewhere.
  if (p.cuisine && !p.dishTokens.length) f.cuisine = p.cuisine;
  if (p.maxEta !== undefined) f.max_eta_minutes = p.maxEta;
  if (p.minSpice !== undefined) f.min_spice = p.minSpice;
  if (p.maxSpice !== undefined) f.max_spice = p.maxSpice;
  if (p.budget !== undefined) f.max_price = Math.floor(p.budget / qty);
  return { ...f, ...overrides };
}

async function buildCartAndPreview(s: GenieSession, dish: any, qty: number, intro: string): Promise<string> {
  const cart = await s.callTool('view_cart');
  let note = '';
  if (!cart.isError && cart.data.cart.items.length) {
    await s.callTool('clear_cart');
    note = ' (I replaced what was in your cart earlier.)';
  }
  const add = await s.callTool('add_to_cart', { dish_id: dish.dish_id, quantity: qty });
  if (add.isError) return stream(s, `I couldn't add ${dish.name}: ${add.data.error.message}`);
  const prev = await s.callTool('preview_order');
  if (prev.isError) return stream(s, `I couldn't prepare the order: ${prev.data.error.message}`);
  return stream(s, `${intro}${note}\n\n${renderPreview(prev.data)}`);
}

// ---- new request ---------------------------------------------------------------------------------

async function handleNewRequest(s: GenieSession, text: string): Promise<string> {
  const p = parseRequest(text);
  if (!p.hasAnchor) return stream(s, CLARIFY_ANYTHING);
  const qty = Math.min(p.qty ?? 1, 50);
  const where = s.profile.city;

  const attempts: Record<string, unknown>[] = [filtersFor(p, qty, p.light && !p.cuisine ? { cuisine: 'Healthy' } : {})];
  if (p.light && !p.cuisine) attempts.push(filtersFor(p, qty));
  let found: Pick | null = null;
  let blocked: any[] = [];
  for (const f of attempts) {
    const r = await s.callTool('search_restaurants', f);
    if (r.isError) return stream(s, `Search failed: ${r.data.error.message}`);
    blocked = blocked.concat(r.data.blocked_dishes ?? []);
    found = pickFrom(s, r.data.results);
    if (found) break;
  }
  if (found) {
    const d = found.dish;
    const intro = `Here's a good match: **${d.name}** from ${found.restaurant.name} (rated ${d.rating}, ${spiceLabel(d.spice_level)}, about ${found.eta} min away).${qty > 1 ? ` I've set the quantity to ${qty}.` : ''}`;
    return buildCartAndPreview(s, d, qty, intro);
  }

  // Nothing safe/available. Explain, then offer one concrete alternative.
  const why = blocked.length
    ? `I can't order ${blocked[0].name}: it ${blocked[0].reasons[0]}.`
    : p.restaurant
      ? `I couldn't find a restaurant called "${p.restaurant}" in ${where} that fits your profile.`
      : `I couldn't find ${p.dishTokens.length ? `"${p.dishTokens.join(' ')}"` : 'anything'} in ${where} that is safe for you and open right now.`;

  const relaxed: Record<string, unknown>[] = [];
  const toks = p.dishTokens;
  for (let k = 1; k < toks.length; k++) relaxed.push(filtersFor({ ...p, restaurant: undefined, dishTokens: toks.slice(k) }, qty));
  relaxed.push(filtersFor({ ...p, restaurant: undefined, dishTokens: [] }, qty));
  if (p.maxEta !== undefined || p.budget !== undefined) relaxed.push(filtersFor({ ...p, restaurant: undefined, dishTokens: [], cuisine: undefined }, qty));
  let alt: Pick | null = null;
  for (const f of relaxed) {
    const r = await s.callTool('search_restaurants', f);
    if (r.isError) continue;
    alt = pickFrom(s, r.data.results);
    if (alt) break;
  }
  if (alt) {
    s.suggestion = { dish_id: alt.dish.dish_id, name: alt.dish.name, restaurant_name: alt.restaurant.name, qty };
    return stream(s, `${why} A safe alternative is **${alt.dish.name}**${qty > 1 ? ` ×${qty}` : ''} from ${alt.restaurant.name} (${inr(alt.dish.price * qty)}, about ${alt.eta} min). Would you like me to add it?`);
  }
  return stream(s, `${why} Would you like me to look for something else?`);
}

// ---- edits to the cart ------------------------------------------------------------------------------

async function handleEdit(s: GenieSession, text: string): Promise<string | null> {
  const edit = parseEdit(text);
  if (!edit) return null;
  const view = await s.callTool('view_cart');
  const cart = view.data?.cart;
  if (view.isError || !cart.items.length) {
    if (edit.kind === 'set_qty' || edit.kind === 'add_more') return stream(s, 'Which dish would you like me to change the quantity of?');
    return stream(s, 'Your cart is empty right now. What would you like to order?');
  }
  const matches = (it: any) => !edit.target?.length || edit.target.some((t) => it.name.toLowerCase().includes(t));
  const targets = cart.items.filter(matches);
  const item = targets[0] ?? cart.items[0];

  if (edit.kind === 'set_qty' || edit.kind === 'add_more') {
    if (cart.items.length > 1) return stream(s, 'Which item should I change the quantity of?');
    const q = edit.kind === 'set_qty' ? edit.qty! : item.quantity + (edit.qty ?? 1);
    const r = await s.callTool('update_cart_item', { dish_id: item.dish_id, quantity: q });
    if (r.isError) return stream(s, `I couldn't change that: ${r.data.error.message}`);
    return previewAfter(s, `Done: ${q} × ${item.name}.`);
  }
  if (edit.kind === 'remove') {
    const r = await s.callTool('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
    if (r.isError) return stream(s, `I couldn't remove that: ${r.data.error.message}`);
    if (!r.data.cart.items.length) return stream(s, `Removed ${item.name}. Your cart is empty now. What would you like instead?`);
    return previewAfter(s, `Removed ${item.name}.`);
  }
  // swap for something milder / cheaper from the same restaurant
  const menu = await s.callTool('get_menu', { restaurant_id: cart.restaurant.restaurant_id, only_safe: true });
  if (menu.isError) return stream(s, `I couldn't load the menu: ${menu.data.error.message}`);
  const milder = edit.kind === 'swap_milder';
  const sameKind = (d: any) => (d.veg_type === 'nonveg') === (item.veg_type === 'nonveg');
  const cands = menu.data.menu
    .filter((d: any) => d.safe && safe(s, d) && d.dish_id !== item.dish_id && sameKind(d) && (milder ? d.spice_level < item.spice_level : d.unit_price < item.unit_price || d.price < item.unit_price))
    .map((d: any) => ({ d, shares: (edit.target ?? []).some((t) => d.name.toLowerCase().includes(t)) ? 1 : 0 }))
    .sort((a: any, b: any) => b.shares - a.shares || (milder ? b.d.spice_level - a.d.spice_level : b.d.price - a.d.price) || b.d.rating - a.d.rating);
  if (!cands.length) return stream(s, `${cart.restaurant.name} has no ${milder ? 'milder' : 'cheaper'} option for ${item.name} that fits your profile. Should I keep ${item.name}?`);
  const pick = cands[0].d;
  await s.callTool('update_cart_item', { dish_id: item.dish_id, quantity: 0 });
  const add = await s.callTool('add_to_cart', { dish_id: pick.dish_id, quantity: item.quantity });
  if (add.isError) return stream(s, `I couldn't swap it: ${add.data.error.message}`);
  return previewAfter(s, `Swapped ${item.name} for **${pick.name}** (${milder ? spiceLabel(pick.spice_level) : inr(pick.price)}).`);
}

async function previewAfter(s: GenieSession, lead: string): Promise<string> {
  const prev = await s.callTool('preview_order');
  if (prev.isError) return stream(s, `${lead} But I couldn't prepare the order: ${prev.data.error.message}`);
  return stream(s, `${lead}\n\n${renderPreview(prev.data)}`);
}

// ---- tracking, cancelling, history ------------------------------------------------------------------

async function handleTrack(s: GenieSession): Promise<string> {
  const h = await s.callTool('order_history', { limit: 1 });
  const o = h.data?.orders?.[0];
  if (!o) return stream(s, "You don't have any orders yet.");
  const t = await s.callTool('track_order', { order_id: o.order_id });
  const order = t.data.order;
  return stream(s, `Order ${order.order_id} from ${order.restaurant.name} is **${order.status.replaceAll('_', ' ')}**${order.eta_remaining_minutes ? `, about ${order.eta_remaining_minutes} min to go` : ''}.`);
}

async function handleCancelOrder(s: GenieSession): Promise<string> {
  const h = await s.callTool('order_history', { limit: 5 });
  const o = h.data?.orders?.find((x: any) => x.status !== 'DELIVERED' && x.status !== 'CANCELLED');
  if (!o) return stream(s, 'There is no active order to cancel.');
  const c = await s.callTool('cancel_order', { order_id: o.order_id });
  if (c.isError) return stream(s, `I couldn't cancel ${o.order_id}: ${c.data.error.message}`);
  return stream(s, `Order ${o.order_id} is cancelled.`);
}

async function handleUsual(s: GenieSession): Promise<string> {
  const h = await s.callTool('order_history', { limit: 10 });
  const fav = h.data?.favourites?.[0];
  if (!fav) return stream(s, "I don't have past orders for you yet. What would you like to order?");
  await s.callTool('get_menu', { restaurant_id: fav.restaurant_id });
  return buildCartAndPreview(s, { dish_id: fav.dish_id, name: fav.name }, 1, `Your usual: **${fav.name}** from ${fav.restaurant_name}.`);
}

// ---- entry point ---------------------------------------------------------------------------------------

export async function runRules(s: GenieSession, text: string): Promise<string> {
  const t = text.trim();

  // 1. The user approved the preview on an earlier turn: place it (the gate re-checks this in code).
  if (s.pending?.approvedTurn === s.turn) {
    const r = await s.callTool('place_order', { confirmation_id: s.pending.id });
    if (r.isError) return stream(s, `I couldn't place the order: ${r.data.error.message}`);
    const o = r.data.order;
    return stream(s, `Order **${o.order_id}** is placed with ${o.restaurant.name}: ${inr(o.total)}, arriving in about ${o.eta_minutes} min. I'll post updates here as it moves along.`);
  }

  // 2. A suggested alternative was accepted.
  if (s.suggestion && isAffirmative(t)) {
    const sg = s.suggestion;
    s.suggestion = null;
    if (sg.dish_id) return buildCartAndPreview(s, { dish_id: sg.dish_id, name: sg.name }, sg.qty, `Adding **${sg.name}** from ${sg.restaurant_name}.`);
  }
  s.suggestion = null;

  // 3. The user declined.
  if (isNegative(t) && (s.pending || /^\s*(no|nope|nah)\W*$/i.test(t))) {
    s.pending = null;
    return stream(s, "No problem, I haven't placed anything. Tell me what to change, or what else you'd like.");
  }

  if (/\bcancel\b/i.test(t) && /\border\b/i.test(t)) return handleCancelOrder(s);
  if (/\b(track|status|where(?:'s| is)? my|how long)\b/i.test(t) && /\b(order|food|delivery)\b/i.test(t)) return handleTrack(s);
  if (/\b(my usual|the usual|same as last|order again|reorder|repeat (?:my|the) order)\b/i.test(t)) return handleUsual(s);

  const edited = await handleEdit(s, t);
  if (edited !== null) return edited;

  return handleNewRequest(s, t);
}
