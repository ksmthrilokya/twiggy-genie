
import { normalizeAllergen, type Diet } from '../safety.ts';

// ---- "yes" detection: done in code, never by the LLM ----------------------------------------------

const YES_STRONG = new Set(['yes', 'yeah', 'yep', 'yup', 'y', 'ok', 'okay', 'sure', 'confirm', 'confirmed', 'proceed', 'haan', 'ha', 'place']);
const YES_FILLER = new Set(['please', 'pls', 'go', 'ahead', 'it', 'the', 'order', 'do', 'now', 'thanks', 'thank', 'you', 'kar', 'theek', 'hai', 'that', 'this', 'its', 'good', 'sounds', 'great', 'perfect', 'looks', 'and', 'then']);

function words(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z\s']/g, ' ').split(/\s+/).filter(Boolean);
}

/** True only when the whole message is a plain confirmation. "yes but make it two" is NOT a yes. */
export function isAffirmative(text: string): boolean {
  const w = words(text);
  if (!w.length || w.length > 8) return false;
  if (!w.every((x) => YES_STRONG.has(x) || YES_FILLER.has(x))) return false;
  return w.some((x) => YES_STRONG.has(x));
}

export function isNegative(text: string): boolean {
  return /^\s*(no|nope|nah|stop|cancel|don't|do not|never ?mind|not now|wait|abort)\b/i.test(text);
}

// ---- request parsing (rule brain + session constraints for every brain) ------------------------------

const NUM_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, couple: 2, dozen: 12 };
const KNOWN_ALLERGENS = new Set(['peanut', 'tree_nut', 'soy', 'dairy', 'egg', 'shellfish', 'gluten']);

const CUISINES: [RegExp, string][] = [
  [/\b(dessert|desserts|sweet|sweets)\b/, 'Desserts'],
  [/\bchinese\b/, 'Chinese'],
  [/\bbiryanis?\b/, 'Biryani'],
  [/\b(south indian|dosa|dosas|idli|vada)\b/, 'South Indian'],
  [/\bnorth indian\b/, 'North Indian'],
  [/\b(street food|chaat)\b/, 'Street Food'],
  [/\b(healthy|salad|salads)\b/, 'Healthy'],
  [/\b(seafood)\b/, 'Seafood'],
];

const IGNORE = new Set(('a an the some any for me my i im am is are be to of in at on with and or but it its that this they them their ' +
  'please pls want wanna need get order give bring send add find search show have like would could can ' +
  'something anything nice good great tasty yummy delicious best food foods meal meals whatever recommend recommends recommended suggest ' +
  'spicy hot fiery mild light bland veg vegetarian vegan jain nonveg eggetarian ' +
  'gluten dairy free allergic allergy lunch dinner breakfast brunch snack snacks ' +
  'under below within less than minutes minute mins min arrive arrives delivered delivery deliver rs rupees inr ' +
  'office home people persons person plate plates portion portions x more also just only ' +
  'chinese dessert desserts sweet sweets south indian north street healthy salad seafood cuisine').split(' '));

export interface ParsedRequest {
  qty?: number;
  budget?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
  cuisine?: string;
  light: boolean;
  restaurant?: string;
  dishTokens: string[];
  allergens: string[];
  diet?: Diet;
  meal?: string;
  hasAnchor: boolean;
}

export function parseRequest(text: string): ParsedRequest {
  let t = ' ' + text.toLowerCase().replace(/₹/g, ' rs ').replace(/[“”"]/g, '').replace(/\s+/g, ' ') + ' ';
  const out: ParsedRequest = { light: false, dishTokens: [], allergens: [], hasAnchor: false };

  const rest = /\bfrom\s+([a-z][a-z' ]*?\d*)\s*(?=,|\.|;|!|\?|$|\bwhatever\b|\bi\b|\bwith\b|\bunder\b|\bplease\b|\band\b)/.exec(t);
  if (rest) { out.restaurant = rest[1].trim(); t = t.replace(rest[0], ' '); }

  const eta = /\b(?:in|within|under|less than|by)\s*(\d{1,3})\s*(?:min|mins|minutes)\b/.exec(t);
  if (eta) { out.maxEta = Number(eta[1]); t = t.replace(eta[0], ' '); }

  const bud = /\b(?:under|below|within|less than|up to|upto|max|maximum|budget(?: of| is)?|at most)\s*(?:rs\.?|inr)?\s*(\d{2,5})\b/.exec(t) ?? /\b(?:rs\.?|inr)\s*(\d{2,5})\b/.exec(t);
  if (bud) { out.budget = Number(bud[1]); t = t.replace(bud[0], ' '); }

  const allergenRe = /\b(?:no|without|allergic to|allergy to|avoid|free of|cannot have|can't have)\s+([a-z_ ,]+?)(?=[.;!?]|$|\bi\b|\bbut\b|\bunder\b|\bthat\b|\bin\b|\bwithin\b)/g;
  for (const m of t.matchAll(allergenRe)) {
    for (const part of m[1].split(/,|\band\b|\bor\b/)) {
      const a = normalizeAllergen(part.trim());
      if (KNOWN_ALLERGENS.has(a)) out.allergens.push(a);
    }
  }
  t = t.replace(allergenRe, ' ');
  for (const m of t.matchAll(/\b([a-z]+)[- ]free\b/g)) {
    const a = normalizeAllergen(m[1]);
    if (KNOWN_ALLERGENS.has(a)) out.allergens.push(a);
  }
  t = t.replace(/\b[a-z]+[- ]free\b/g, ' ');
  out.allergens = [...new Set(out.allergens)];

  if (/\bvegan\b/.test(t)) { out.diet = 'veg'; out.allergens.push('dairy', 'egg'); }
  else if (/\bjain\b/.test(t)) out.diet = 'jain';
  else if (/\b(vegetarian|veg)\b/.test(t) && !/\bnon[- ]?veg/.test(t)) out.diet = 'veg';
  else if (/\beggetarian\b/.test(t)) out.diet = 'eggetarian';

  if (/\b(spicy|hot|fiery|chatpata)\b/.test(t) && !/\b(not|less|no)\s+spicy\b/.test(t)) out.minSpice = 3;
  if (/\b(mild|less spicy|not spicy|not too spicy|bland)\b/.test(t)) out.maxSpice = 2;
  if (/\blight\b/.test(t)) { out.light = true; out.maxSpice = Math.min(out.maxSpice ?? 2, 2); }

  const meal = /\b(lunch|dinner|breakfast|brunch|snack|snacks|meal)\b/.exec(t);
  if (meal) out.meal = meal[1];

  for (const [re, c] of CUISINES) if (re.test(t)) { out.cuisine = c; break; }

  // quantity: "for two", "10 paneer biryanis", "x2"
  const forN = /\bfor\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|a couple)\b(?:\s+of us|\s+people|\s+persons)?/.exec(t);
  const lead = /(?:^|\s)(\d{1,3})\s*x?\s+(?=[a-z])/.exec(t);
  const xn = /\bx\s*(\d{1,2})\b/.exec(t);
  const q = forN ? forN[1].replace('a couple', 'couple') : lead ? lead[1] : xn ? xn[1] : undefined;
  if (q) out.qty = /^\d+$/.test(q) ? Number(q) : NUM_WORDS[q];

  out.dishTokens = t.split(/[^a-z0-9]+/).filter((w) => w && !IGNORE.has(w) && !/^\d+$/.test(w) && !(w in NUM_WORDS));
  out.hasAnchor = !!(out.dishTokens.length || out.cuisine || out.restaurant || out.meal || out.diet || out.minSpice !== undefined || out.maxSpice !== undefined || out.allergens.length);
  return out;
}

// ---- edit commands against an existing cart ---------------------------------------------------------

export interface EditIntent {
  kind: 'set_qty' | 'add_more' | 'remove' | 'swap_milder' | 'swap_cheaper';
  qty?: number;
  target?: string[];
}

export function parseEdit(text: string): EditIntent | null {
  const t = text.toLowerCase().trim();
  const num = (s: string) => (/^\d+$/.test(s) ? Number(s) : NUM_WORDS[s]);
  const n = '(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';
  let m: RegExpExecArray | null = new RegExp(`\\b(?:make|change|set|update)\\s+(?:it|that|this|them|the order|the quantity|quantity)\\s*(?:to|into)?\\s*${n}\\b`).exec(t)
    ?? new RegExp(`^\\s*${n}\\s*(?:of them|of those|of it|please|portions?|plates?)?\\s*[.!]?$`).exec(t)
    ?? new RegExp(`^\\s*(?:i want|i'?ll take|let'?s do)\\s+${n}\\s*(?:of them|of those|of it|please)?\\s*[.!]?$`).exec(t);
  if (m) return { kind: 'set_qty', qty: num(m[1]) };
  m = new RegExp(`\\b(?:add|get)\\s+${n}\\s+more\\b`).exec(t);
  if (m) return { kind: 'add_more', qty: num(m[1]) };
  if (/\b(one|another|1)\s+more\b/.test(t)) return { kind: 'add_more', qty: 1 };
  const swap = /\b(?:swap|replace|change|switch)\s+(?:the\s+)?(.+?)\s+(?:for|with|to|into)\s+(.+)$/.exec(t);
  if (swap) {
    const target = swap[1].split(/[^a-z]+/).filter((w) => w && !IGNORE.has(w));
    if (/\b(less spicy|milder|mild|not spicy|not so spicy|less hot)\b/.test(swap[2])) return { kind: 'swap_milder', target };
    if (/\b(cheaper|less expensive|budget)\b/.test(swap[2])) return { kind: 'swap_cheaper', target };
  }
  const rem = /\b(?:remove|drop|delete|take out|skip)\s+(?:the\s+)?(.+)$/.exec(t);
  if (rem) return { kind: 'remove', target: rem[1].split(/[^a-z]+/).filter((w) => w && !IGNORE.has(w)) };
  return null;
}

// ---- rendering ------------------------------------------------------------------------------------

export const inr = (n: number) => `₹${n.toLocaleString('en-IN')}`;

export interface PreviewLike {
  confirmation_id: string;
  restaurant: { name: string };
  items: { name: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
  eta_minutes: number;
  delivery_address: string;
  warnings: { code: string; message: string }[];
}

export function renderPreview(p: PreviewLike): string {
  const lines = p.items.map((i) => `- ${i.quantity} × ${i.name} (${inr(i.unit_price)}) = ${inr(i.line_total)}`);
  const warn = p.warnings.map((w) => `⚠️ ${w.message}`);
  return [
    `**Order preview from ${p.restaurant.name}**`,
    ...lines,
    `**Total ${inr(p.total)}** · arrives in about ${p.eta_minutes} min · to ${p.delivery_address}`,
    ...warn,
    warn.length ? 'This needs your explicit go-ahead. Place this order? (yes/no)' : 'Shall I place this order? (yes/no)',
  ].join('\n');
}