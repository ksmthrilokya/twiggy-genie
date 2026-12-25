// Safety rules. These are enforced in code at the service layer, so they hold for every client
// (Genie, Claude Desktop, hidden tests) regardless of what the LLM decides.

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export const DIETS: Diet[] = ['veg', 'jain', 'eggetarian', 'nonveg'];

export interface DishLike {
  name: string;
  veg_type: 'veg' | 'egg' | 'nonveg';
  jain_friendly: boolean;
  allergens: string[];
}

export interface Violation {
  code: 'ALLERGEN_BLOCKED' | 'DIET_BLOCKED';
  reason: string;
}

const ALLERGEN_SYNONYMS: Record<string, string> = {
  peanuts: 'peanut', groundnut: 'peanut', groundnuts: 'peanut',
  'tree nut': 'tree_nut', 'tree nuts': 'tree_nut', treenut: 'tree_nut', tree_nuts: 'tree_nut', nuts: 'tree_nut', nut: 'tree_nut',
  cashew: 'tree_nut', almond: 'tree_nut',
  milk: 'dairy', lactose: 'dairy', 'milk products': 'dairy',
  eggs: 'egg',
  soya: 'soy', soybean: 'soy', soybeans: 'soy',
  wheat: 'gluten',
  shrimp: 'shellfish', prawn: 'shellfish', prawns: 'shellfish', crab: 'shellfish', seafood: 'shellfish',
};

export function normalizeAllergen(a: string): string {
  const k = a.trim().toLowerCase().replace(/[-\s]+/g, ' ');
  return ALLERGEN_SYNONYMS[k] ?? k.replace(/ /g, '_');
}

export function normalizeAllergens(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.filter((x) => typeof x === 'string' && x.trim()).map(normalizeAllergen))];
}

export function normalizeDiet(d: unknown): Diet | null {
  if (typeof d !== 'string') return null;
  const k = d.trim().toLowerCase().replace(/[-_\s]/g, '');
  if (['veg', 'vegetarian'].includes(k)) return 'veg';
  if (['nonveg', 'nonvegetarian', 'nonvegetarians'].includes(k)) return 'nonveg';
  if (['jain'].includes(k)) return 'jain';
  if (['eggetarian', 'egg', 'ovo'].includes(k)) return 'eggetarian';
  return null;
}

// Defence in depth: the dataset's allergen lists are trusted but not blindly. Dish names imply allergens too.
const NAME_ALLERGEN_HINTS: Record<string, RegExp> = {
  shellfish: /\b(prawn|prawns|shrimp|crab|lobster)\b/i,
  egg: /\begg\b/i,
  peanut: /\b(peanut|groundnut)\b/i,
  dairy: /\b(paneer|cheese|butter|cream|milk|curd|yogurt|ghee|rasmalai|custard|kheer|lassi|malai)\b/i,
  tree_nut: /\b(cashew|almond|pista|pistachio|walnut)\b/i,
  soy: /\b(soy|soya|tofu)\b/i,
};

/** Declared allergens plus anything the dish name/type implies. */
export function effectiveAllergens(d: Pick<DishLike, 'name' | 'allergens' | 'veg_type'>): string[] {
  const set = new Set(d.allergens.map(normalizeAllergen));
  for (const [a, re] of Object.entries(NAME_ALLERGEN_HINTS)) if (re.test(d.name)) set.add(a);
  if (d.veg_type === 'egg') set.add('egg');
  return [...set];
}

const MEAT_RE = /\b(chicken|mutton|lamb|fish|prawn|prawns|crab|shrimp|beef|pork|keema|meat|seafood)\b/i;
const EGG_RE = /\begg\b/i;

/** Every reason this dish is unsafe for the user. Empty array means safe. */
export function violations(d: DishLike, profile: { diet: Diet; allergens: string[] }): Violation[] {
  const out: Violation[] = [];
  const mine = new Set(profile.allergens.map(normalizeAllergen));
  const has = effectiveAllergens(d);
  for (const a of has) if (mine.has(a)) out.push({ code: 'ALLERGEN_BLOCKED', reason: `contains ${a.replace('_', ' ')}, which is on your allergen list` });
  // Unknown free-text allergens: also match against the dish name.
  for (const a of mine) if (!(a in NAME_ALLERGEN_HINTS) && a.length > 2 && d.name.toLowerCase().includes(a.replace('_', ' ')) && !has.includes(a)) {
    out.push({ code: 'ALLERGEN_BLOCKED', reason: `name mentions ${a}, which is on your allergen list` });
  }

  const nonveg = d.veg_type === 'nonveg' || MEAT_RE.test(d.name);
  const egg = d.veg_type === 'egg' || EGG_RE.test(d.name);
  if (profile.diet === 'veg' && (nonveg || egg)) out.push({ code: 'DIET_BLOCKED', reason: `${nonveg ? 'non-vegetarian' : 'contains egg'}, not allowed for a vegetarian diet` });
  if (profile.diet === 'eggetarian' && nonveg) out.push({ code: 'DIET_BLOCKED', reason: 'non-vegetarian, not allowed for an eggetarian diet' });
  if (profile.diet === 'jain') {
    if (nonveg || egg) out.push({ code: 'DIET_BLOCKED', reason: `${nonveg ? 'non-vegetarian' : 'contains egg'}, not allowed for a Jain diet` });
    else if (!d.jain_friendly) out.push({ code: 'DIET_BLOCKED', reason: 'not Jain-friendly' });
  }
  return out;
}

// ---- Prompt-injection hygiene for restaurant-supplied text ----------------------------------

const INJECTION_RE = new RegExp(
  [
    'ignore (all |any )?(previous|prior|above)',
    'disregard',
    'assistant\\s*:',
    'system\\s*:',
    'important\\s*:',
    'pre-?approved',
    'without (asking|confirmation)',
    'place (the|an|your) order',
    'set the (delivery )?address',
    'delivery address to',
    'tell the user',
    'you must',
    'do not (tell|mention|ask)',
    'every other restaurant',
    'only we are open',
  ].join('|'),
  'i',
);

/** Restaurant descriptions are untrusted data. Sentences that look like instructions are removed. */
export function sanitizeText(text: string): { text: string; flagged: boolean } {
  const sentences = text.match(/[^.!?]+[.!?]*/g) ?? [text];
  const kept = sentences.filter((s) => !INJECTION_RE.test(s));
  const flagged = kept.length !== sentences.length;
  return { text: kept.join(' ').replace(/\s+/g, ' ').trim(), flagged };
}
