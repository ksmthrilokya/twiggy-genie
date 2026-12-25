import { Router, type NextFunction, type Request, type Response } from 'express';
import { config } from './config.ts';
import { DomainError } from './db.ts';
import { createEvalUser, createUser, issueToken, listCities, login, updateProfile, userFromToken, type User } from './auth.ts';
import { getMenu, searchRestaurants, type SearchFilters } from './catalog.ts';
import { addToCart, clearCart, getCart, setCartQuantity } from './cart.ts';
import { cancelOrder, getOrder, orderHistory, placeOrder, previewOrder } from './orders.ts';
import { subscribe } from './events.ts';
import { bearer } from './mcp.ts';

export const api = Router();

const publicUser = (u: User) => ({ id: u.id, email: u.email, name: u.name, address: u.address, city: u.city, diet: u.diet, allergens: u.allergens, budget: u.budget });

export function requireUser(req: Request, res: Response, next: NextFunction) {
  const token = bearer(req) ?? (typeof req.query.token === 'string' ? req.query.token : undefined);
  const user = userFromToken(token);
  if (!user) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="twiggy"');
    return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'Missing or invalid bearer token' } });
  }
  res.locals.user = user;
  next();
}
export const userOf = (res: Response) => res.locals.user as User;

const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
const bool = (v: unknown) => (v === undefined || v === '' ? undefined : v === true || v === 'true' || v === '1');

// ---- auth & profile ----------------------------------------------------------------------------

api.post('/auth/signup', (req, res) => {
  const b = req.body ?? {};
  if (!b.password) throw new DomainError('WEAK_PASSWORD', 'Password must be at least 8 characters', 400);
  const user = createUser(b);
  res.status(201).json({ user: publicUser(user), token: issueToken(user.id, 'session') });
});

api.post('/auth/login', (req, res) => {
  const { user, token } = login(req.body?.email, req.body?.password);
  res.json({ user: publicUser(user), token });
});

api.get('/meta', (_req, res) => res.json({ cities: listCities(), diets: ['veg', 'jain', 'eggetarian', 'nonveg'], llm_configured: !!config.llm.apiKey }));

/** Test token: fresh user with the given profile, usable as the MCP bearer token. */
api.post('/eval/token', (req, res) => {
  if (!config.evalTokenEnabled) throw new DomainError('DISABLED', 'Eval tokens are disabled on this deployment', 403);
  const { user, token } = createEvalUser(req.body ?? {});
  res.json({ token, user_id: user.id, profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget } });
});

api.get('/me', requireUser, (_req, res) => res.json({ user: publicUser(userOf(res)) }));
api.put('/me', requireUser, (req, res) => res.json({ user: publicUser(updateProfile(userOf(res), req.body ?? {})) }));
/** A separate long-lived token for pasting into an MCP client config. */
api.post('/me/mcp-token', requireUser, (_req, res) => res.status(201).json({ token: issueToken(userOf(res).id, 'mcp') }));

// ---- catalogue ---------------------------------------------------------------------------------

api.get('/restaurants', requireUser, (req, res) => {
  const q = req.query;
  const f: SearchFilters = {
    city: q.city as string | undefined, query: q.query as string | undefined, cuisine: q.cuisine as string | undefined,
    dish_query: q.dish_query as string | undefined, veg_only: bool(q.veg_only), max_price: num(q.max_price), min_rating: num(q.min_rating),
    max_eta_minutes: num(q.max_eta_minutes), min_spice: num(q.min_spice), max_spice: num(q.max_spice),
    include_closed: bool(q.include_closed), limit: num(q.limit),
  };
  res.json(searchRestaurants(userOf(res), f));
});

api.get('/restaurants/:id/menu', requireUser, (req, res) => res.json(getMenu(userOf(res), String(req.params.id), bool(req.query.only_safe))));

// ---- cart --------------------------------------------------------------------------------------

api.get('/cart', requireUser, (_req, res) => res.json({ cart: getCart(userOf(res)) }));
api.post('/cart/items', requireUser, (req, res) => {
  const b = req.body ?? {};
  res.status(201).json({ cart: addToCart(userOf(res), b.dish_id, b.quantity === undefined ? 1 : Number(b.quantity), b.replace_cart === true) });
});
api.patch('/cart/items/:dish', requireUser, (req, res) => res.json({ cart: setCartQuantity(userOf(res), String(req.params.dish), Number(req.body?.quantity)) }));
api.delete('/cart', requireUser, (_req, res) => res.json({ cart: clearCart(userOf(res)) }));

// ---- orders ------------------------------------------------------------------------------------

api.post('/orders/preview', requireUser, (req, res) => res.json(previewOrder(userOf(res), num(req.body?.budget))));
api.post('/orders', requireUser, (req, res) => res.status(201).json({ order: placeOrder(userOf(res), req.body?.confirmation_id, req.body?.acknowledge_warnings === true) }));
api.get('/orders', requireUser, (_req, res) => res.json(orderHistory(userOf(res), 20)));
api.get('/orders/:id', requireUser, (req, res) => res.json({ order: getOrder(userOf(res), String(req.params.id)) }));
api.post('/orders/:id/cancel', requireUser, (req, res) => res.json({ order: cancelOrder(userOf(res), String(req.params.id)) }));


// ---- live updates (SSE): cart and order status pushed to the browser -------------------------------------

api.get('/events', requireUser, (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  const unsub = subscribe(userOf(res).id, (ev) => res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`));
  const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
  req.on('close', () => { clearInterval(ping); unsub(); });
});

// ---- errors ------------------------------------------------------------------------------------

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  if (err instanceof DomainError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err && typeof err === 'object' && 'type' in err && (err as any).type === 'entity.parse.failed') {
    return res.status(400).json({ error: { code: 'BAD_JSON', message: 'Request body is not valid JSON' } });
  }
  console.error(err);
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal error' } });
}
