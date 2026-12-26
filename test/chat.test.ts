// POST /api/chat must be mounted (it once fell through to the /api 404). Offline: rule-based brain, in-memory DB.
process.env.GENIE_BRAIN = 'rules';
const { start } = await import('./harness.ts');
import type { Harness } from './harness.ts';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

let h: Harness;
before(async () => { h = await start(); });
after(() => h.close());

const post = (token: string | undefined, body: unknown) =>
  fetch(`${h.base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

const events = (text: string) => [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]) as { type: string; name?: string });

test('POST /api/chat is mounted and requires a bearer token', async () => {
  const r = await post(undefined, { message: 'hi' });
  assert.equal(r.status, 401); // 404 here means the router is not mounted
});

test('POST /api/chat rejects an empty message', async () => {
  const r = await post(await h.token(), { message: '   ' });
  assert.equal(r.status, 400);
  assert.equal(((await r.json()) as any).error.code, 'EMPTY');
});

test('POST /api/chat streams session, tool calls and done, and never places an order', async () => {
  const token = await h.token({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const r = await post(token, { message: 'order something spicy under 300 that arrives in 30 minutes' });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/event-stream/);
  const ev = events(await r.text());
  const types = ev.map((e) => e.type);
  assert.equal(types[0], 'session');
  assert.ok(types.includes('done'), `no done event: ${types.join(',')}`);
  assert.ok(!types.includes('error'), `error event: ${types.join(',')}`);
  assert.ok(ev.some((e) => e.type === 'tool_call'), 'expected at least one MCP tool call');
  assert.ok(!ev.some((e) => e.name === 'place_order'), 'place_order must not run without an explicit yes');
  const orders = (await (await fetch(`${h.base}/api/orders`, { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  assert.equal(orders.orders.length, 0);
});
test("rejects requests that conflict with the user's diet and allergen profile before searching", async () => {
  const token = await h.token({
    diet: 'veg',
    allergens: ['peanut'],
    city: 'Bengaluru',
    budget: 500,
  });

  const r = await post(token, {
    message: 'Find me a non-veg dish with peanuts.',
  });

  const body = await r.text();
  const ev = events(body);

  assert.equal(r.status, 200);
  assert.match(body.toLowerCase(), /profile/);
  assert.ok(
    !ev.some((e) => e.type === 'tool_call'),
    'Genie must reject the conflicting request before calling any tools',
  );
});