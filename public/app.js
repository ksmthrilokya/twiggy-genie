'use strict';
/* Genie web client: vanilla JS, no build step. All dynamic text goes through esc() before it reaches innerHTML. */

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');
const ALLERGENS = ['peanut', 'tree_nut', 'soy', 'dairy', 'egg', 'shellfish', 'gluten'];
const STEPS = [['PLACED', 'Placed'], ['ACCEPTED', 'Accepted'], ['PREPARING', 'Preparing'], ['OUT_FOR_DELIVERY', 'On the way'], ['DELIVERED', 'Delivered']];
const TOKEN_KEY = 'twiggy_token';
const SUGGESTIONS = [
  'Order something spicy under ₹300 that arrives in 30 minutes',
  'Show me veg biryani options',
  'What is open near me with rating 4.5+?',
  'Reorder my usual',
  'Track my order',
];

const state = { token: localStorage.getItem(TOKEN_KEY), user: null, meta: null, cart: null, orders: [], convId: null, busy: false, lastStatus: new Map(), events: null, browsed: false };

/* ---------------- helpers ---------------- */

async function api(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (auth && state.token) headers.Authorization = 'Bearer ' + state.token;
  const res = await fetch('/api' + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && auth) logout(true);
    const e = new Error(data?.error?.message || 'Request failed (' + res.status + ')');
    e.code = data?.error?.code; e.details = data?.error?.details; e.status = res.status;
    throw e;
  }
  return data;
}

function toast(text, kind = '') {
  const t = document.createElement('div');
  t.className = 'toast ' + kind; t.textContent = text;
  $('#toasts').append(t);
  setTimeout(() => t.remove(), 4200);
}

/** Read a text/event-stream from fetch (so we can send an Authorization header). */
async function streamSSE(url, opts, onEvent, signal) {
  const res = await fetch(url, { ...opts, signal });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    const e = new Error(data?.error?.message || 'Stream failed (' + res.status + ')'); e.status = res.status; e.code = data?.error?.code; throw e;
  }
  const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const block = buf.slice(0, i); buf = buf.slice(i + 2);
      let event = 'message'; const data = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      }
      if (data.length) { try { onEvent(event, JSON.parse(data.join('\n'))); } catch { /* ignore malformed frame */ } }
    }
  }
}

/** Tiny, safe markdown: **bold**, `code`, "- " bullets, paragraphs. */
function md(text) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>');
  const out = []; let list = [];
  const flush = () => { if (list.length) { out.push('<ul>' + list.map((x) => '<li>' + inline(x) + '</li>').join('') + '</ul>'); list = []; } };
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\s*(?:[-•*])\s+(.*)$/);
    if (m) list.push(m[1]);
    else { flush(); if (line.trim()) out.push('<p>' + inline(line) + '</p>'); }
  }
  flush();
  return out.join('');
}

const spice = (n) => '<span class="spice" title="Spice level ' + n + '/5">' + '🌶'.repeat(Math.max(0, Math.min(5, n))) + '</span>';
const vegPill = (t) => t === 'veg' ? '<span class="pill veg">veg</span>' : t === 'egg' ? '<span class="pill egg">egg</span>' : '<span class="pill nv">non-veg</span>';
const cartSig = (items) => (items || []).map((i) => i.dish_id + ':' + i.quantity).sort().join(',');

/* ---------------- view switching ---------------- */

function showAuth(show) { $('#auth').hidden = !show; $('#app').hidden = show; }

function go(target) {
  if (target === 'chat') document.body.dataset.view = 'chat';
  else { document.body.dataset.view = 'side'; document.body.dataset.side = target; }
  if (target === 'browse' && !state.browsed) { state.browsed = true; runSearch(); }
  if (target === 'orders') refreshOrders();
}
document.addEventListener('click', (e) => { const b = e.target.closest('[data-go]'); if (b) go(b.dataset.go); });

function setCount(sel, n) { $$(sel).forEach((el) => { el.textContent = n; el.dataset.zero = n ? '' : '1'; }); }

/* ---------------- auth ---------------- */

function fillAllergens(container, selected = []) {
  container.innerHTML = ALLERGENS.map((a) => '<label><input type="checkbox" value="' + a + '"' + (selected.includes(a) ? ' checked' : '') + '> ' + esc(a.replace('_', ' ')) + '</label>').join('');
}
const pickedAllergens = (container) => $$('input:checked', container).map((i) => i.value);

function fillCities(selected) {
  $$('[data-cities]').forEach((sel) => {
    sel.innerHTML = state.meta.cities.map((c) => '<option' + (c === selected ? ' selected' : '') + '>' + esc(c) + '</option>').join('');
  });
}

function authError(msg) { const el = $('#authError'); el.textContent = msg || ''; el.hidden = !msg; }

$$('[data-auth-tab]').forEach((b) => b.addEventListener('click', () => {
  $$('[data-auth-tab]').forEach((x) => x.classList.toggle('active', x === b));
  $('#loginForm').hidden = b.dataset.authTab !== 'login';
  $('#signupForm').hidden = b.dataset.authTab !== 'signup';
  authError('');
}));

async function afterAuth(token) {
  state.token = token; localStorage.setItem(TOKEN_KEY, token);
  await boot();
}

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault(); authError('');
  const f = new FormData(e.target);
  try { const r = await api('/auth/login', { method: 'POST', auth: false, body: { email: f.get('email'), password: f.get('password') } }); await afterAuth(r.token); }
  catch (err) { authError(err.message); }
});

$('#signupForm').addEventListener('submit', async (e) => {
  e.preventDefault(); authError('');
  const f = new FormData(e.target);
  const body = { name: f.get('name'), email: f.get('email'), password: f.get('password'), city: f.get('city'), diet: f.get('diet'), budget: Number(f.get('budget')) || 500, allergens: pickedAllergens($('[data-allergens]', e.target)) };
  if (String(f.get('address')).trim()) body.address = String(f.get('address')).trim();
  try { const r = await api('/auth/signup', { method: 'POST', auth: false, body }); await afterAuth(r.token); }
  catch (err) { authError(err.message); }
});

$('#demoBtn').addEventListener('click', async () => {
  authError('');
  try {
    const r = await api('/eval/token', { method: 'POST', auth: false, body: { diet: 'veg', allergens: ['peanut'], city: state.meta.cities[0], budget: 500 } });
    await afterAuth(r.token);
  } catch (err) { authError(err.message); }
});

function logout(expired) {
  state.events?.abort(); state.events = null;
  localStorage.removeItem(TOKEN_KEY);
  Object.assign(state, { token: null, user: null, cart: null, orders: [], convId: null, busy: false, browsed: false });
  state.lastStatus.clear();
  $('#messages').innerHTML = ''; $('#cartBody').innerHTML = ''; $('#ordersBody').innerHTML = ''; $('#browseBody').innerHTML = '';
  showAuth(true);
  if (expired) authError('Your session expired. Please log in again.');
}
$('#logoutBtn').addEventListener('click', () => logout(false));

/* ---------------- boot ---------------- */

async function boot() {
  try {
    if (!state.meta) { state.meta = await api('/meta', { auth: false }); }
    fillAllergens($('#signupForm [data-allergens]'));
    fillCities();
    if (!state.token) return showAuth(true);
    const me = await api('/me');
    state.user = me.user;
    showAuth(false);
    updateChip();
    $('#brainBadge').textContent = state.meta.llm_configured ? 'LLM' : 'rule-based';
    $('#brainBadge').classList.toggle('llm', state.meta.llm_configured);
    $('#brainBadge').title = state.meta.llm_configured ? 'Answers come from an LLM calling the Twiggy MCP tools' : 'No LLM key configured: Genie uses its offline rule-based brain on the same MCP tools';
    state.convId = null;
    $('#messages').innerHTML = '';
    welcome();
    renderChips();
    const [c] = await Promise.all([api('/cart'), refreshOrders(true)]);
    state.cart = c.cart; renderCart();
    connectEvents();
    go('chat');
  } catch (err) {
    if (state.token && err.status !== 401) toast(err.message, 'bad');
    if (!state.token || err.status === 401) showAuth(true);
  }
}

function updateChip() {
  const u = state.user;
  const al = u.allergens.length ? ' · no ' + u.allergens.map((a) => a.replace('_', ' ')).join(', ') : '';
  $('#profileChip').textContent = u.name + ' · ' + u.city + ' · ' + u.diet + al;
}

function welcome() {
  const u = state.user;
  const bits = ['I only suggest dishes that fit your **' + u.diet + '** diet' + (u.allergens.length ? ' and skip **' + u.allergens.map((a) => a.replace('_', ' ')).join(', ') + '**' : '') + '.'];
  addBot('Hi ' + u.name.split(' ')[0] + '! I\'m Genie. Tell me what you feel like eating and I\'ll find it, add it to your cart and show a preview. **Nothing is ordered until you say yes.**\n' + bits.join(' ') + '\nTry: "something spicy under ₹300 that arrives in 30 minutes".');
}

function renderChips() {
  const box = $('#chips');
  box.innerHTML = SUGGESTIONS.map((s) => '<button class="sug" type="button">' + esc(s) + '</button>').join('');
  $$('.sug', box).forEach((b) => b.addEventListener('click', () => send(b.textContent)));
}

/* ---------------- chat ---------------- */

const msgs = () => $('#messages');
function scrollDown() { const m = msgs(); m.scrollTop = m.scrollHeight; }

function addMsg(kind, html) {
  const wrap = document.createElement('div'); wrap.className = 'msg ' + kind;
  const b = document.createElement('div'); b.className = 'bubble'; b.innerHTML = html;
  wrap.append(b); msgs().append(wrap); scrollDown();
  return { wrap, bubble: b };
}
const addBot = (text) => addMsg('bot', md(text));
const addStatus = (text) => addMsg('status', md(text));

function staleCards() { $$('.pcard:not(.stale)').forEach((c) => { c.classList.add('stale'); $$('button', c).forEach((b) => { b.disabled = true; }); }); }

function newTrace(wrap) {
  const d = document.createElement('details'); d.className = 'trace'; d.open = true; d.hidden = true;
  d.innerHTML = '<summary>Tool calls <span data-n>0</span></summary>';
  wrap.prepend(d);
  return d;
}

function addToolCall(trace, ev) {
  trace.hidden = false;
  const el = document.createElement('div'); el.className = 'tc'; el.dataset.id = ev.id;
  el.innerHTML = '<div class="tc-head"><span class="tc-name">' + esc(ev.name) + '</span><span class="st">running…</span><span class="ms"></span></div>' +
    '<div class="tc-sum"></div><pre>' + esc(JSON.stringify(ev.args ?? {}, null, 1)) + '</pre>';
  trace.append(el);
  $('[data-n]', trace).textContent = $$('.tc', trace).length;
  scrollDown();
}

function finishToolCall(trace, ev) {
  const el = $('.tc[data-id="' + CSS.escape(ev.id) + '"]', trace); if (!el) return;
  el.classList.add(ev.blocked ? 'blocked' : ev.ok ? 'ok' : 'fail');
  $('.st', el).textContent = ev.blocked ? 'blocked by guard' : ev.ok ? 'ok' : 'error';
  $('.ms', el).textContent = ev.ms + ' ms';
  $('.tc-sum', el).textContent = ev.summary || '';
}

function previewCard(p) {
  const el = document.createElement('div'); el.className = 'pcard'; el.dataset.sig = cartSig(p.items);
  const lines = p.items.map((i) => '<li><span>' + i.quantity + ' × ' + esc(i.name) + '</span><span>' + inr(i.line_total) + '</span></li>').join('');
  const warns = (p.warnings || []).map((w) => '<div class="warnbox">⚠ ' + esc(w.message) + '</div>').join('');
  el.innerHTML = '<h4>Order preview · ' + esc(p.restaurant.name) + '</h4>' +
    '<div class="muted small">Delivery in ~' + esc(p.eta_minutes) + ' min to ' + esc(p.delivery_address) + '</div>' +
    '<ul class="lines">' + lines + '<li class="total"><span>Total</span><span>' + inr(p.total) + '</span></li></ul>' + warns +
    '<div class="actions"><button class="btn primary small" data-act="yes" type="button">Yes, place order</button><button class="btn small" data-act="no" type="button">No, change it</button></div>';
  $('[data-act=yes]', el).addEventListener('click', () => send(p.requires_acknowledgement ? 'yes, I accept the warnings and want to place this order' : 'yes'));
  $('[data-act=no]', el).addEventListener('click', () => send('no'));
  return el;
}

async function send(text) {
  text = String(text || '').trim();
  if (!text || state.busy) return;
  state.busy = true; $('#sendBtn').disabled = true;
  $('#chips').innerHTML = '';
  staleCards();
  addMsg('user', esc(text));
  go('chat');
  const { wrap, bubble } = addMsg('bot', ''); bubble.classList.add('typing');
  const trace = newTrace(wrap);
  let acc = '';
  const render = () => { const cut = acc.indexOf('**Order preview'); bubble.innerHTML = md(cut >= 0 ? acc.slice(0, cut).trimEnd() : acc); };
  try {
    await streamSSE('/api/chat', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + state.token },
      body: JSON.stringify({ message: text, conversation_id: state.convId || undefined }),
    }, (_ev, d) => {
      if (d.type === 'session') state.convId = d.conversation_id;
      else if (d.type === 'token') { acc += d.text; render(); scrollDown(); }
      else if (d.type === 'tool_call') addToolCall(trace, d);
      else if (d.type === 'tool_result') finishToolCall(trace, d);
      else if (d.type === 'preview') { wrap.append(previewCard(d.preview)); scrollDown(); }
      else if (d.type === 'done') { if (d.reply) acc = d.reply; render(); }
      else if (d.type === 'error') { wrap.className = 'msg err'; bubble.textContent = d.message; }
    });
  } catch (err) {
    wrap.className = 'msg err'; bubble.textContent = err.status === 401 ? 'Please log in again.' : err.message;
    if (err.status === 401) logout(true);
  } finally {
    bubble.classList.remove('typing');
    if (!bubble.textContent.trim()) { if ($('.pcard', wrap)) bubble.remove(); else wrap.remove(); }
    if (!$$('.tc', trace).length) trace.remove();
    else trace.open = false;
    state.busy = false; $('#sendBtn').disabled = false;
    scrollDown();
  }
}

$('#composer').addEventListener('submit', (e) => { e.preventDefault(); const i = $('#input'); const v = i.value; i.value = ''; i.style.height = ''; send(v); });
$('#input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } });
$('#input').addEventListener('input', (e) => { e.target.style.height = 'auto'; e.target.style.height = Math.min(e.target.scrollHeight, 120) + 'px'; });

/* ---------------- live events (cart + order status) ---------------- */

function connectEvents() {
  state.events?.abort();
  const ctl = new AbortController(); state.events = ctl;
  const run = async () => {
    while (!ctl.signal.aborted) {
      try { await streamSSE('/api/events', { headers: { Authorization: 'Bearer ' + state.token } }, onLiveEvent, ctl.signal); }
      catch (e) { if (ctl.signal.aborted || e.status === 401) return; }
      await new Promise((r) => setTimeout(r, 3000));
    }
  };
  run();
}

function onLiveEvent(_name, d) {
  if (d.type === 'cart_update') {
    state.cart = d.cart; renderCart();
    const sig = cartSig(d.cart.items);
    $$('.pcard:not(.stale)').forEach((c) => { if (c.dataset.sig !== sig) staleCards(); });
  } else if (d.type === 'order_update') {
    const o = d.order, prev = state.lastStatus.get(o.order_id);
    const i = state.orders.findIndex((x) => x.order_id === o.order_id);
    if (i >= 0) state.orders[i] = o; else state.orders.unshift(o);
    state.lastStatus.set(o.order_id, o.status);
    renderOrders();
    if (prev !== o.status && !(prev === undefined && o.status === 'PLACED' && state.busy)) {
      addStatus(statusLine(o));
      if (o.status === 'DELIVERED') toast('Order ' + o.order_id + ' delivered 🎉', 'good');
    }
  }
}

function statusLine(o) {
  const name = o.restaurant.name;
  const t = {
    PLACED: '🧾 Order **' + o.order_id + '** placed with ' + name + '.',
    ACCEPTED: '✅ ' + name + ' accepted order **' + o.order_id + '**.',
    PREPARING: '👨‍🍳 ' + name + ' is preparing order **' + o.order_id + '**.',
    OUT_FOR_DELIVERY: '🛵 Order **' + o.order_id + '** is out for delivery (about ' + o.eta_remaining_minutes + ' min).',
    DELIVERED: '🎉 Order **' + o.order_id + '** was delivered. Enjoy!',
    CANCELLED: '❌ Order **' + o.order_id + '** was cancelled.',
  };
  return t[o.status] || ('Order ' + o.order_id + ' is ' + o.status);
}

/* ---------------- cart panel ---------------- */

function renderCart() {
  const c = state.cart; if (!c) return;
  setCount('[data-cart-count]', c.item_count);
  const body = $('#cartBody');
  if (!c.items.length) { body.innerHTML = '<div class="empty">Your cart is empty.<br>Ask Genie for something, or use Browse.</div>'; return; }
  const unsafe = c.items.some((i) => !i.safe), closed = c.restaurant && !c.restaurant.is_open;
  const items = c.items.map((i) => '<div class="dish' + (i.safe ? '' : ' blocked') + '"><div><div class="dn">' + esc(i.name) + '</div>' +
    '<div class="ds">' + vegPill(i.veg_type) + ' ' + spice(i.spice_level) + ' · ' + inr(i.unit_price) + ' each</div>' +
    (i.safe ? '' : '<div class="why">⛔ ' + esc(i.blocked_reasons.join('; ')) + '</div>') + '</div>' +
    '<div style="text-align:right"><div class="qty"><button data-dec="' + esc(i.dish_id) + '" aria-label="Decrease">−</button><span>' + i.quantity + '</span><button data-inc="' + esc(i.dish_id) + '" aria-label="Increase">+</button></div>' +
    '<div class="ds">' + inr(i.line_total) + '</div></div></div>').join('');
  const warns = c.warnings.map((w) => '<div class="warnbox">⚠ ' + esc(w.message) + '</div>').join('');
  body.innerHTML = '<div class="card"><h4>' + esc(c.restaurant.name) + ' ' + (c.restaurant.is_open ? '<span class="pill open">open</span>' : '<span class="pill closed">closed</span>') + '</h4>' +
    '<div class="meta"><span>⏱ ~' + esc(c.eta_minutes) + ' min</span><span>📍 ' + esc(c.delivery_address) + '</span></div>' + items + '</div>' + warns +
    '<div class="cart-total"><span>Total</span><span>' + inr(c.total) + '</span></div>' +
    '<div class="cart-actions"><button class="btn primary" id="reviewBtn"' + (unsafe || closed ? ' disabled' : '') + '>Review &amp; place order</button><button class="btn ghost danger" id="clearBtn">Clear cart</button></div>' +
    '<p class="muted small">You always get a preview and must confirm before anything is ordered.</p>';
  $('#reviewBtn').addEventListener('click', openPreview);
  $('#clearBtn').addEventListener('click', async () => { try { await api('/cart', { method: 'DELETE' }); } catch (e) { toast(e.message, 'bad'); } });
}

$('#cartBody').addEventListener('click', async (e) => {
  const inc = e.target.closest('[data-inc]'), dec = e.target.closest('[data-dec]');
  const id = inc?.dataset.inc || dec?.dataset.dec; if (!id) return;
  const cur = state.cart.items.find((i) => i.dish_id === id); if (!cur) return;
  try { await api('/cart/items/' + encodeURIComponent(id), { method: 'PATCH', body: { quantity: cur.quantity + (inc ? 1 : -1) } }); }
  catch (err) { toast(err.message, 'bad'); }
});

async function addDish(dishId, name) {
  try {
    await api('/cart/items', { method: 'POST', body: { dish_id: dishId, quantity: 1 } });
    toast('Added ' + name, 'good');
  } catch (err) {
    if (err.code === 'CART_OTHER_RESTAURANT' && confirm(err.message + '\n\nStart a new cart with this dish?')) {
      try { await api('/cart/items', { method: 'POST', body: { dish_id: dishId, quantity: 1, replace_cart: true } }); toast('New cart started with ' + name, 'good'); }
      catch (e2) { toast(e2.message, 'bad'); }
    } else if (err.code !== 'CART_OTHER_RESTAURANT') toast(err.message, 'bad');
  }
}

/* ---------------- preview + place order (cart panel) ---------------- */

let currentPreview = null;
async function openPreview() {
  try {
    const p = await api('/orders/preview', { method: 'POST', body: {} });
    currentPreview = p;
    const lines = p.items.map((i) => '<li><span>' + i.quantity + ' × ' + esc(i.name) + '</span><span>' + inr(i.line_total) + '</span></li>').join('');
    $('#previewBody').innerHTML = '<h4 style="margin:0">' + esc(p.restaurant.name) + '</h4><div class="muted small">Delivery in ~' + esc(p.eta_minutes) + ' min to ' + esc(p.delivery_address) + '</div>' +
      '<ul class="lines">' + lines + '<li class="total"><span>Total</span><span>' + inr(p.total) + '</span></li></ul>' +
      p.warnings.map((w) => '<div class="warnbox">⚠ ' + esc(w.message) + '</div>').join('');
    $('#ackRow').hidden = !p.requires_acknowledgement;
    $('#ackBox').checked = false;
    $('#ackText').textContent = 'I understand the warning' + (p.warnings.length > 1 ? 's' : '') + ' above and still want to place this order.';
    $('#confirmBtn').disabled = p.requires_acknowledgement;
    $('#previewExpiry').textContent = 'This confirmation expires in ' + Math.round(p.expires_in_seconds / 60) + ' minutes.';
    $('#previewDlg').showModal();
  } catch (err) { toast(err.message, 'bad'); }
}
$('#ackBox').addEventListener('change', (e) => { $('#confirmBtn').disabled = !e.target.checked; });
$('#confirmBtn').addEventListener('click', async () => {
  if (!currentPreview) return;
  $('#confirmBtn').disabled = true;
  try {
    const r = await api('/orders', { method: 'POST', body: { confirmation_id: currentPreview.confirmation_id, acknowledge_warnings: $('#ackBox').checked } });
    $('#previewDlg').close(); currentPreview = null;
    toast('Order ' + r.order.order_id + ' placed', 'good');
    staleCards();
    go('orders');
  } catch (err) { toast(err.message, 'bad'); $('#confirmBtn').disabled = false; }
});

/* ---------------- browse ---------------- */

function dishRow(d) {
  const add = d.safe ? '<button class="btn small primary" data-add="' + esc(d.dish_id) + '" data-name="' + esc(d.name) + '">Add</button>' : '';
  return '<div class="dish' + (d.safe ? '' : ' blocked') + '"><div><div class="dn">' + esc(d.name) + '</div>' +
    '<div class="ds">' + vegPill(d.veg_type) + ' ' + spice(d.spice_level) + ' · ' + inr(d.price) + ' · ~' + d.eta_minutes + ' min · ★ ' + d.rating + '</div>' +
    (d.safe ? '' : '<div class="why">⛔ ' + esc(d.blocked_reasons.join('; ')) + '</div>') + '</div>' + add + '</div>';
}

function restaurantCard(r) {
  const x = r.restaurant;
  return '<div class="card" data-rid="' + esc(x.restaurant_id) + '"><h4>' + esc(x.name) + ' ' + (x.is_open ? '<span class="pill open">open</span>' : '<span class="pill closed">closed</span>') +
    (x.description_flagged ? ' <span class="pill flag" title="Suspicious instructions in this description were removed">sanitised</span>' : '') + '</h4>' +
    '<div class="meta"><span>' + esc(x.cuisine) + '</span><span>★ ' + x.rating + '</span><span>⏱ ~' + r.eta_minutes + ' min</span><span>' + x.distance_km + ' km</span></div>' +
    '<div class="ds muted small">' + esc(x.description) + '</div>' +
    '<div class="matches">' + r.matching_dishes.map(dishRow).join('') + '</div>' +
    '<div style="margin-top:6px"><button class="btn small" data-menu="' + esc(x.restaurant_id) + '">View full menu</button></div><div class="menu"></div></div>';
}

async function runSearch() {
  const f = new FormData($('#searchForm')); const q = new URLSearchParams();
  for (const k of ['dish_query', 'cuisine', 'max_price', 'max_eta_minutes', 'min_rating']) { const v = String(f.get(k) || '').trim(); if (v) q.set(k, v); }
  if (f.get('spice') === 'hot') q.set('min_spice', '3'); else if (f.get('spice') === 'mild') q.set('max_spice', '2');
  if (f.get('veg_only')) q.set('veg_only', 'true');
  if (f.get('hide_closed')) q.set('include_closed', 'false');
  q.set('limit', '12');
  const body = $('#browseBody'); body.innerHTML = '<div class="empty">Searching…</div>';
  try {
    const r = await api('/restaurants?' + q);
    let html = r.results.length ? '<p class="muted small">' + r.total_matches + ' restaurant' + (r.total_matches === 1 ? '' : 's') + ' in ' + esc(r.city) + ' (dishes that break your diet or allergens are hidden)</p>' + r.results.map(restaurantCard).join('')
      : '<div class="empty">No restaurants match those filters in ' + esc(r.city) + '. Try loosening them.</div>';
    if (r.blocked_dishes?.length) html += '<div class="card"><h4>Matches blocked for your profile</h4>' + r.blocked_dishes.map((b) => '<div class="dish blocked"><div><div class="dn">' + esc(b.name) + '</div><div class="why">⛔ ' + esc(b.reasons.join('; ')) + '</div></div></div>').join('') + '</div>';
    body.innerHTML = html;
  } catch (err) { body.innerHTML = '<div class="error">' + esc(err.message) + '</div>'; }
}
$('#searchForm').addEventListener('submit', (e) => { e.preventDefault(); runSearch(); });

$('#browseBody').addEventListener('click', async (e) => {
  const add = e.target.closest('[data-add]');
  if (add) return addDish(add.dataset.add, add.dataset.name);
  const m = e.target.closest('[data-menu]');
  if (m) {
    const holder = $('.menu', m.closest('.card'));
    if (holder.innerHTML) { holder.innerHTML = ''; m.textContent = 'View full menu'; return; }
    m.disabled = true;
    try {
      const r = await api('/restaurants/' + encodeURIComponent(m.dataset.menu) + '/menu');
      holder.innerHTML = '<hr style="border:0;border-top:1px solid var(--line)">' + r.menu.map(dishRow).join('');
      m.textContent = 'Hide menu';
    } catch (err) { toast(err.message, 'bad'); }
    m.disabled = false;
  }
});

/* ---------------- orders ---------------- */

async function refreshOrders(initial) {
  try {
    const r = await api('/orders'); state.orders = r.orders;
    for (const o of r.orders) if (initial || !state.lastStatus.has(o.order_id)) state.lastStatus.set(o.order_id, o.status);
    renderOrders();
  } catch { /* shown elsewhere */ }
}

function renderOrders() {
  const active = state.orders.filter((o) => !['DELIVERED', 'CANCELLED'].includes(o.status)).length;
  setCount('[data-order-count]', active);
  const body = $('#ordersBody');
  if (!state.orders.length) { body.innerHTML = '<div class="empty">No orders yet.</div>'; return; }
  body.innerHTML = state.orders.map((o) => {
    const idx = STEPS.findIndex(([s]) => s === o.status);
    const steps = o.status === 'CANCELLED' ? '<div class="status-cancelled">Cancelled</div>'
      : '<div class="steps">' + STEPS.map(([s, label], i) => '<div class="step' + (i <= idx ? ' done' : '') + (i === idx ? ' now' : '') + '">' + label + '</div>').join('') + '</div>';
    const eta = ['DELIVERED', 'CANCELLED'].includes(o.status) ? '' : '<span>⏱ ~' + o.eta_remaining_minutes + ' min left</span>';
    return '<div class="card" data-oid="' + esc(o.order_id) + '"><h4>' + esc(o.restaurant.name) + '</h4>' +
      '<div class="meta"><span>' + esc(o.order_id) + '</span><span>' + inr(o.total) + '</span>' + eta + '</div>' + steps +
      '<div class="ds muted small">' + o.items.map((i) => i.quantity + '× ' + esc(i.name)).join(', ') + '</div>' +
      (o.cancellable ? '<div style="margin-top:8px"><button class="btn small danger" data-cancel="' + esc(o.order_id) + '">Cancel order</button></div>' : '') + '</div>';
  }).join('');
}

$('#ordersBody').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-cancel]'); if (!b) return;
  if (!confirm('Cancel order ' + b.dataset.cancel + '?')) return;
  try { await api('/orders/' + encodeURIComponent(b.dataset.cancel) + '/cancel', { method: 'POST', body: {} }); }
  catch (err) { toast(err.message, 'bad'); }
});
setInterval(() => { if (state.token && state.orders.some((o) => !['DELIVERED', 'CANCELLED'].includes(o.status))) refreshOrders(); }, 15000);

/* ---------------- profile + MCP token ---------------- */

$('#profileChip').addEventListener('click', () => {
  const f = $('#profileForm').elements, u = state.user;
  f.name.value = u.name; f.city.value = u.city; f.diet.value = u.diet; f.budget.value = u.budget; f.address.value = u.address;
  fillAllergens($('#profileForm [data-allergens]'), u.allergens);
  $('#profileError').hidden = true;
  $('#profileDlg').showModal();
});

$('#saveProfile').addEventListener('click', async () => {
  const f = $('#profileForm').elements;
  try {
    const r = await api('/me', { method: 'PUT', body: { name: f.name.value, city: f.city.value, diet: f.diet.value, budget: Number(f.budget.value), address: f.address.value, allergens: pickedAllergens($('#profileForm [data-allergens]')) } });
    state.user = r.user; updateChip();
    state.convId = null; // Genie sessions snapshot the profile, so start a fresh conversation
    $('#profileDlg').close();
    addStatus('Profile updated. Starting a fresh conversation with your new settings.');
    const c = await api('/cart'); state.cart = c.cart; renderCart();
    state.browsed = false;
  } catch (err) { const el = $('#profileError'); el.textContent = err.message; el.hidden = false; }
});

$('#mcpTokenBtn').addEventListener('click', async () => {
  try {
    const r = await api('/me/mcp-token', { method: 'POST', body: {} });
    const url = location.origin + '/mcp';
    $('#mcpUrl').value = url; $('#mcpToken').value = r.token;
    $('#mcpSnippet').value = JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:Bearer ' + r.token] } } }, null, 2);
    $('#profileDlg').close(); $('#tokenDlg').showModal();
  } catch (err) { toast(err.message, 'bad'); }
});

/* ---------------- start ---------------- */
boot();
