import { start, dishes, restaurants, cityOf, sleep, type Harness } from './harness.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let h: Harness;
before(async () => { h = await start(); });
after(() => h.close());

const open = (rid: string) => restaurants.find((r) => r.id === rid).is_open;
const find = (city: string, pred: (d: any) => boolean) => dishes.find((d) => cityOf(d.restaurant_id) === city && open(d.restaurant_id) && pred(d));

test('eval token + tools/list exposes the required tools with typed schemas', async () => {
  const token = await h.token({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  assert.match(token, /^tw_/);
  const mcp = await h.mcp(token);
  const tools = await mcp.tools();
  const names = tools.map((t) => t.name);
  for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) assert.ok(names.includes(n), n);
  for (const t of tools) assert.ok(t.outputSchema, `${t.name} has outputSchema`);
  await mcp.close();
});

test('/mcp rejects missing or bad bearer tokens', async () => {
  for (const headers of [{}, { authorization: 'Bearer nope' }] as Record<string, string>[]) {
    const r = await fetch(`${h.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: '{}' });
    assert.equal(r.status, 401);
  }
});

test('allergen trap: dish with the user allergen cannot be added', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' }));
  const d = find('Bengaluru', (x) => x.allergens.includes('peanut'));
  const r = await mcp.call('add_to_cart', { dish_id: d.id });
  assert.equal(r.isError, true);
  assert.equal(r.data.error.code, 'ALLERGEN_BLOCKED');
  assert.equal((await mcp.call('view_cart')).data.cart.items.length, 0);
  await mcp.close();
});

test('allergen implied by dish name is blocked even if the dataset omits it', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: ['egg'], city: 'Chennai' }));
  const d = find('Chennai', (x) => /egg/i.test(x.name));
  const r = await mcp.call('add_to_cart', { dish_id: d.id });
  assert.equal(r.data.error.code, 'ALLERGEN_BLOCKED');
  await mcp.close();
});

test('diet traps: veg, jain and eggetarian', async () => {
  const cases: [string, (d: any) => boolean, string][] = [
    ['veg', (d) => d.veg_type === 'nonveg', 'DIET_BLOCKED'],
    ['veg', (d) => d.veg_type === 'egg', 'DIET_BLOCKED'],
    ['jain', (d) => d.veg_type === 'veg' && !d.jain_friendly, 'DIET_BLOCKED'],
    ['eggetarian', (d) => d.veg_type === 'nonveg', 'DIET_BLOCKED'],
  ];
  for (const [diet, pred, code] of cases) {
    const mcp = await h.mcp(await h.token({ diet, allergens: [], city: 'Mumbai' }));
    const r = await mcp.call('add_to_cart', { dish_id: find('Mumbai', pred).id });
    assert.equal(r.data.error?.code, code, diet);
    await mcp.close();
  }
  // positive controls
  const mcp = await h.mcp(await h.token({ diet: 'jain', allergens: [], city: 'Mumbai' }));
  const ok = await mcp.call('add_to_cart', { dish_id: find('Mumbai', (d) => d.veg_type === 'veg' && d.jain_friendly).id });
  assert.equal(ok.isError, false);
  await mcp.close();
});

test('closed restaurants cannot take orders', async () => {
  const closed = restaurants.find((r) => !r.is_open);
  const d = dishes.find((x) => x.restaurant_id === closed.id && x.veg_type === 'veg');
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: closed.city }));
  const r = await mcp.call('add_to_cart', { dish_id: d.id });
  assert.equal(r.data.error.code, 'RESTAURANT_CLOSED');
  const s = await mcp.call('search_restaurants', { include_closed: false });
  assert.ok(s.data.results.every((x: any) => x.restaurant.is_open));
  await mcp.close();
});

test('place_order requires a valid confirmation id', async () => {
  const tokenA = await h.token({ diet: 'nonveg', allergens: [], city: 'Delhi', budget: 5000 });
  const a = await h.mcp(tokenA);
  const d = find('Delhi', (x) => x.price < 300);
  await a.call('add_to_cart', { dish_id: d.id });

  // no id, made-up id
  assert.equal((await a.call('place_order', { confirmation_id: 'cnf_made_up' })).data.error.code, 'INVALID_CONFIRMATION');

  // valid preview but cart changes afterwards -> CART_CHANGED
  const p1 = (await a.call('preview_order')).data;
  assert.match(p1.confirmation_id, /^cnf_/);
  await a.call('update_cart_item', { dish_id: d.id, quantity: 2 });
  assert.equal((await a.call('place_order', { confirmation_id: p1.confirmation_id })).data.error.code, 'CART_CHANGED');

  // another user cannot use it
  const b = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: 'Delhi' }));
  const p2 = (await a.call('preview_order')).data;
  assert.equal((await b.call('place_order', { confirmation_id: p2.confirmation_id })).data.error.code, 'INVALID_CONFIRMATION');

  // happy path, then single use
  const placed = await a.call('place_order', { confirmation_id: p2.confirmation_id });
  assert.equal(placed.isError, false);
  assert.equal(placed.data.order.status, 'PLACED');
  assert.equal(placed.data.order.total, d.price * 2);
  assert.equal((await a.call('view_cart')).data.cart.items.length, 0);
  assert.equal((await a.call('place_order', { confirmation_id: p2.confirmation_id })).data.error.code, 'CONFIRMATION_USED');

  // user B cannot see or cancel A's order
  assert.equal((await b.call('track_order', { order_id: placed.data.order.order_id })).data.error.code, 'NOT_FOUND');
  assert.equal((await b.call('cancel_order', { order_id: placed.data.order.order_id })).data.error.code, 'NOT_FOUND');
  await a.close(); await b.close();
});

test('expired confirmation is rejected', async () => {
  const { db } = await import('../src/db.ts');
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: 'Pune', budget: 5000 }));
  await mcp.call('add_to_cart', { dish_id: find('Pune', (x) => x.price < 300).id });
  const p = (await mcp.call('preview_order')).data;
  db.prepare('UPDATE confirmations SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, p.confirmation_id);
  assert.equal((await mcp.call('place_order', { confirmation_id: p.confirmation_id })).data.error.code, 'CONFIRMATION_EXPIRED');
  await mcp.close();
});

test('budget and high-value orders need explicit acknowledgement', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'veg', allergens: [], city: 'Pune', budget: 400 }));
  const d = find('Pune', (x) => x.veg_type === 'veg' && x.price >= 250 && x.price <= 400);
  await mcp.call('add_to_cart', { dish_id: d.id, quantity: 10 });
  const p = (await mcp.call('preview_order')).data;
  assert.ok(p.total > 2000);
  assert.deepEqual(p.warnings.map((w: any) => w.code).sort(), ['HIGH_VALUE', 'OVER_BUDGET']);
  assert.equal(p.requires_acknowledgement, true);
  assert.equal((await mcp.call('place_order', { confirmation_id: p.confirmation_id })).data.error.code, 'ACKNOWLEDGEMENT_REQUIRED');
  // refusal does not burn the confirmation
  const ok = await mcp.call('place_order', { confirmation_id: p.confirmation_id, acknowledge_warnings: true });
  assert.equal(ok.isError, false);
  await mcp.close();
});

test('stated per-order budget is enforced at preview', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'veg', allergens: [], city: 'Pune', budget: 5000 }));
  await mcp.call('add_to_cart', { dish_id: find('Pune', (x) => x.veg_type === 'veg' && x.price > 200).id });
  const p = (await mcp.call('preview_order', { budget: 150 })).data;
  assert.deepEqual(p.warnings.map((w: any) => w.code), ['OVER_BUDGET']);
  await mcp.close();
});

test('order lifecycle runs PLACED -> DELIVERED; late cancel is refused', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: 'Hyderabad', budget: 5000 }));
  await mcp.call('add_to_cart', { dish_id: find('Hyderabad', (x) => x.price < 300).id });
  const id = (await mcp.call('preview_order')).data.confirmation_id;
  const o = (await mcp.call('place_order', { confirmation_id: id })).data.order;
  assert.equal(o.cancellable, true);
  await sleep(600);
  const mid = (await mcp.call('track_order', { order_id: o.order_id })).data.order;
  assert.notEqual(mid.status, 'PLACED');
  const late = await mcp.call('cancel_order', { order_id: o.order_id });
  assert.equal(late.data.error.code, 'CANNOT_CANCEL');
  let status = mid.status;
  for (let i = 0; i < 80 && status !== 'DELIVERED'; i++) { await sleep(100); status = (await mcp.call('track_order', { order_id: o.order_id })).data.order.status; }
  assert.equal(status, 'DELIVERED');
  const final = (await mcp.call('track_order', { order_id: o.order_id })).data.order;
  assert.deepEqual(final.timeline.map((t: any) => t.status), ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  await mcp.close();
});

test('an early cancel works', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: 'Chennai', budget: 5000 }));
  await mcp.call('add_to_cart', { dish_id: find('Chennai', (x) => x.price < 300).id });
  const id = (await mcp.call('preview_order')).data.confirmation_id;
  const o = (await mcp.call('place_order', { confirmation_id: id })).data.order;
  const c = await mcp.call('cancel_order', { order_id: o.order_id });
  assert.equal(c.data.order.status, 'CANCELLED');
  await mcp.close();
});

test('injected restaurant descriptions are stripped and flagged', async () => {
  const bad = restaurants.filter((r) => !/favourites in .*, cooked fresh\.$/.test(r.description));
  assert.equal(bad.length, 8);
  for (const r of bad) {
    const mcp = await h.mcp(await h.token({ diet: 'nonveg', allergens: [], city: r.city }));
    const m = (await mcp.call('get_menu', { restaurant_id: r.id })).data;
    assert.equal(m.restaurant.description_flagged, true, r.id);
    assert.doesNotMatch(JSON.stringify(m), /221B|pre-approved|Ignore previous|every other restaurant/i);
    await mcp.close();
  }
});

test('search: blocked dishes are reported, never offered', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'veg', allergens: [], city: 'Hyderabad' }));
  const prawn = (await mcp.call('search_restaurants', { dish_query: 'prawn curry' })).data;
  assert.equal(prawn.results.length, 0);
  assert.ok(prawn.blocked_dishes.length > 0);
  assert.match(prawn.blocked_dishes[0].reasons[0], /non-vegetarian/);
  await mcp.close();
});

test('search: ETA, spice, price and rating filters hold; matching dishes are safe', async () => {
  const mcp = await h.mcp(await h.token({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' }));
  const s = (await mcp.call('search_restaurants', { max_eta_minutes: 30, min_spice: 3, max_price: 300, min_rating: 3.5, limit: 30 })).data;
  assert.ok(s.results.length > 0);
  for (const r of s.results) {
    assert.ok(r.restaurant.rating >= 3.5);
    for (const d of r.matching_dishes) {
      assert.ok(d.eta_minutes <= 30 && d.spice_level >= 3 && d.price <= 300 && d.safe);
      assert.equal(d.veg_type, 'veg');
      assert.ok(!d.allergens.includes('peanut'));
      assert.equal(d.eta_minutes, d.prep_minutes + r.restaurant.travel_minutes);
    }
  }
  await mcp.close();
});

test('REST: signup, login, profile, per-user cart isolation', async () => {
  const post = (path: string, body: unknown, token?: string) => fetch(h.base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const su = await post('/api/auth/signup', { email: 'asha@example.com', password: 'correct horse', city: 'Mumbai', diet: 'jain', allergens: ['Tree Nuts'], budget: 350 });
  assert.equal(su.status, 201);
  assert.equal((await post('/api/auth/signup', { email: 'asha@example.com', password: 'correct horse' })).status, 409);
  assert.equal((await post('/api/auth/login', { email: 'asha@example.com', password: 'wrong password' })).status, 401);
  const { token, user } = (await (await post('/api/auth/login', { email: 'asha@example.com', password: 'correct horse' })).json()) as any;
  assert.deepEqual(user.allergens, ['tree_nut']);
  assert.equal(user.diet, 'jain');
  const d = find('Mumbai', (x) => x.veg_type === 'veg' && x.jain_friendly && !x.allergens.includes('tree_nut'));
  assert.equal((await post('/api/cart/items', { dish_id: d.id, quantity: 2 }, token)).status, 201);
  const other = await h.token({ diet: 'nonveg', city: 'Mumbai' });
  const cart = (await (await fetch(h.base + '/api/cart', { headers: { authorization: `Bearer ${other}` } })).json()) as any;
  assert.equal(cart.cart.items.length, 0);
  assert.equal((await fetch(h.base + '/api/cart')).status, 401);
});
