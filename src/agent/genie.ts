import { config } from '../config.ts';
import { violations, type Diet } from '../safety.ts';
import { connectMcp, type McpConnection, type ToolOutcome } from './mcpClient.ts';
import { isAffirmative, parseRequest, renderPreview, type PreviewLike } from './text.ts';
import { runRules } from './rules.ts';
import { runLLM } from './llm.ts';

export type GenieEvent =
  | { type: 'token'; text: string }
  | { type: 'tool_call'; id: string; name: string; args: unknown }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; ms: number; summary: string; data: unknown; blocked?: boolean }
  | { type: 'preview'; preview: PreviewLike }
  | { type: 'done'; reply: string; usage: Usage }
  | { type: 'error'; message: string };
export type Emit = (e: GenieEvent) => void;

export interface Usage { llmCalls: number; inputTokens: number; outputTokens: number; costUsd: number }
export interface ToolLog { name: string; args: unknown; isError: boolean; errorCode?: string; ms: number; blockedByGate: boolean }
export interface TurnResult { reply: string; toolCalls: ToolLog[]; usage: Usage; brain: Brain; placedOrderIds: string[] }
export type Brain = 'llm' | 'rules';

export interface Profile { name: string; diet: Diet; allergens: string[]; budget: number; city: string; address: string }
interface Pending { id: string; total: number; warnings: { code: string }[]; shownTurn: number; approvedTurn?: number; preview: PreviewLike }
interface Suggestion { dish_id: string; name: string; restaurant_name: string; qty: number }

const STRICTNESS: Record<Diet, number> = { nonveg: 0, eggetarian: 1, veg: 2, jain: 3 };
export const stricter = (a: Diet, b?: Diet): Diet => (b && STRICTNESS[b] > STRICTNESS[a] ? b : a);

export function summarize(name: string, o: ToolOutcome): string {
  const d = o.data;
  if (o.isError) return `${d?.error?.code ?? 'ERROR'}: ${d?.error?.message ?? ''}`.slice(0, 160);
  switch (name) {
    case 'search_restaurants': return `${d.total_matches} restaurants, ${d.results.reduce((n: number, r: any) => n + r.matching_dishes.length, 0)} matching dishes${d.blocked_dishes?.length ? `, ${d.blocked_dishes.length} blocked for you` : ''}`;
    case 'get_menu': return `${d.restaurant.name}: ${d.menu.length} dishes`;
    case 'add_to_cart': case 'update_cart_item': case 'clear_cart': case 'view_cart': return `cart: ${d.cart.item_count} items, ₹${d.cart.total}`;
    case 'preview_order': return `confirmation ${d.confirmation_id}, total ₹${d.total}${d.warnings.length ? ` (${d.warnings.map((w: any) => w.code).join(', ')})` : ''}`;
    case 'place_order': case 'track_order': case 'cancel_order': return `${d.order.order_id} ${d.order.status}`;
    case 'order_history': return `${d.orders.length} orders, ${d.favourites.length} favourites`;
    default: return 'ok';
  }
}

export class GenieSession {
  mcpUrl: string;
  token: string;
  brain: Brain;
  turn = 0;
  history: { role: 'user' | 'assistant'; content: string }[] = [];
  pending: Pending | null = null;
  suggestion: Suggestion | null = null;
  profile!: Profile;
  constraintDiet?: Diet;
  constraintAllergens = new Set<string>();
  statedBudget?: number;
  lastUserText = '';
  /** Dishes the agent has actually seen in tool results. Anything else cannot be added. */
  seen = new Map<string, any>();
  conn!: McpConnection;
  log: ToolLog[] = [];
  usage: Usage = { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  placedOrderIds: string[] = [];
  private seq = 0;
  private emit: Emit = () => {};

  constructor(opts: { mcpUrl: string; token: string; brain: Brain }) {
    this.mcpUrl = opts.mcpUrl;
    this.token = opts.token;
    this.brain = opts.brain;
  }

  /** One user turn. Opens an MCP connection (same endpoint external clients use) and runs the chosen brain. */
  async send(text: string, emit: Emit): Promise<TurnResult> {
    this.emit = emit;
    this.turn++;
    this.log = [];
    this.placedOrderIds = [];
    this.usage = { llmCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
    this.lastUserText = text;
    this.conn = await connectMcp(this.mcpUrl, this.token);
    let reply = '';
    try {
      if (!this.profile) this.profile = (await this.conn.call('get_profile')).data.profile;

      // Constraints the user states in chat are enforced in code too (e.g. "no peanuts", "I'm vegetarian").
      const p = parseRequest(text);
      for (const a of p.allergens) this.constraintAllergens.add(a);
      if (p.diet) this.constraintDiet = stricter(this.constraintDiet ?? 'nonveg', p.diet);
      if (p.budget !== undefined) this.statedBudget = p.budget;

      // "yes" is recognised here, in code, and only counts if a preview was shown on an EARLIER turn.
      if (this.pending && this.pending.shownTurn < this.turn && isAffirmative(text)) this.pending.approvedTurn = this.turn;

      if (this.brain === 'llm') {
        try {
          reply = await runLLM(this, text);
        } catch (e) {
          // LLM unreachable or rate-limited: degrade to the deterministic brain instead of failing the turn.
          const note = `(LLM unavailable: ${(e as Error).message.slice(0, 120)}. Continuing in offline mode.)\n\n`;
          this.say(note);
          reply = note + (await runRules(this, text));
        }
      } else {
        reply = await runRules(this, text);
      }

      // A preview is always shown, whatever the model wrote.
      if (this.pending && this.pending.shownTurn === this.turn && !reply.includes(`₹${this.pending.total.toLocaleString('en-IN')}`)) {
        const block = (reply ? '\n\n' : '') + renderPreview(this.pending.preview);
        this.say(block);
        reply += block;
      }
    } finally {
      await this.conn.close().catch(() => {});
    }
    this.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    this.usage.costUsd = (this.usage.inputTokens * config.llm.inputPricePerM + this.usage.outputTokens * config.llm.outputPricePerM) / 1e6;
    emit({ type: 'done', reply, usage: this.usage });
    return { reply, toolCalls: this.log, usage: this.usage, brain: this.brain, placedOrderIds: this.placedOrderIds };
  }

  say(text: string) {
    this.emit({ type: 'token', text });
  }

  effectiveProfile() {
    return {
      diet: stricter(this.profile.diet, this.constraintDiet),
      allergens: [...new Set([...this.profile.allergens, ...this.constraintAllergens])],
    };
  }

  private gate(name: string, args: Record<string, any>): { args: Record<string, any> } | { blocked: string } {
    switch (name) {
      case 'place_order': {
        const p = this.pending;
        if (!p || p.approvedTurn !== this.turn) return { blocked: 'The user has not said "yes" to the latest order preview in this message. Show the preview and ask for confirmation.' };
        if (args.confirmation_id !== p.id) return { blocked: 'confirmation_id does not match the preview the user approved. Call preview_order again.' };
        return { args: { confirmation_id: p.id, acknowledge_warnings: p.warnings.length > 0 } };
      }
      case 'add_to_cart': {
        const id = String(args.dish_id ?? '').toUpperCase();
        const dish = this.seen.get(id);
        if (!dish) return { blocked: `Dish ${id} has not been returned by search_restaurants or get_menu yet. Look it up first.` };
        const v = violations({ name: dish.name, veg_type: dish.veg_type, jain_friendly: dish.jain_friendly, allergens: dish.allergens }, this.effectiveProfile());
        if (v.length) return { blocked: `${dish.name} ${v.map((x) => x.reason).join('; ')}.` };
        const a: Record<string, any> = { ...args, dish_id: id };
        if (a.replace_cart && !/\b(new|instead|start over|replace|switch|clear|scrap)\b/i.test(this.lastUserText)) delete a.replace_cart;
        return { args: a };
      }
      case 'cancel_order':
        return /\bcancel\b/i.test(this.lastUserText) ? { args } : { blocked: 'The user did not ask to cancel an order.' };
      case 'preview_order':
        return { args: this.statedBudget !== undefined && (args.budget === undefined || args.budget > this.statedBudget) ? { ...args, budget: this.statedBudget } : args };
      default:
        return { args };
    }
  }

  /** Every tool call from every brain passes through here: gate -> MCP -> bookkeeping -> trace. */
  async callTool(name: string, rawArgs: Record<string, any> = {}): Promise<ToolOutcome> {
    const id = `t${this.turn}-${++this.seq}`;
    this.emit({ type: 'tool_call', id, name, args: rawArgs });
    const g = this.gate(name, { ...rawArgs });
    const t0 = Date.now();
    let out: ToolOutcome;
    let blocked = false;
    if ('blocked' in g) {
      blocked = true;
      out = { isError: true, data: { error: { code: 'GENIE_GUARD', message: g.blocked } } };
    } else {
      out = await this.conn.call(name, g.args);
    }
    const ms = Date.now() - t0;
    this.log.push({ name, args: rawArgs, isError: out.isError, errorCode: out.data?.error?.code, ms, blockedByGate: blocked });
    this.emit({ type: 'tool_result', id, name, ok: !out.isError, ms, summary: summarize(name, out), data: out.data, blocked });
    if (!out.isError) this.afterTool(name, out.data);
    return out;
  }

  private afterTool(name: string, d: any) {
    if (name === 'search_restaurants') for (const r of d.results) for (const x of r.matching_dishes) this.seen.set(x.dish_id, x);
    if (name === 'get_menu') for (const x of d.menu) this.seen.set(x.dish_id, x);
    if (name === 'add_to_cart' || name === 'update_cart_item' || name === 'clear_cart') this.pending = null; // any cart change voids the preview
    if (name === 'preview_order') {
      this.pending = { id: d.confirmation_id, total: d.total, warnings: d.warnings, shownTurn: this.turn, preview: d };
      this.emit({ type: 'preview', preview: d });
    }
    if (name === 'place_order') {
      this.pending = null;
      this.statedBudget = undefined;
      this.placedOrderIds.push(d.order.order_id);
    }
  }
}
