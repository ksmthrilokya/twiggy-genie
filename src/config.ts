// Central configuration. All values can be overridden through environment variables.
const num = (v: string | undefined, d: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(process.env.PORT, 3000),
  /** SQLite file. Use ":memory:" for tests. */
  dbPath: process.env.DB_PATH ?? '.tmp/twiggy.db',
  /** How much faster than real life the order simulator runs (6 = one sim minute per 10 real seconds). */
  simSpeed: num(process.env.SIM_SPEED, 6),
  /** Seconds a preview_order confirmation id stays valid. */
  confirmTtlSeconds: num(process.env.CONFIRM_TTL_SECONDS, 300),
  /** Orders above this total need an explicit second acknowledgement. */
  highValueThreshold: num(process.env.HIGH_VALUE_THRESHOLD, 2000),
  maxQtyPerLine: 50,
  /** Set EVAL_TOKEN_ENABLED=false to switch off POST /api/eval/token in production. */
  evalTokenEnabled: process.env.EVAL_TOKEN_ENABLED !== 'false',
  llm: {
    baseUrl: process.env.LLM_BASE_URL ?? 'https://api.groq.com/openai/v1',
    apiKey: process.env.LLM_API_KEY ?? process.env.GROQ_API_KEY ?? process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY ?? '',
    model: process.env.LLM_MODEL ?? 'llama-3.3-70b-versatile',
    /** USD per 1M tokens, used for the eval cost column. */
    inputPricePerM: num(process.env.LLM_INPUT_PRICE_PER_M, 0.59),
    outputPricePerM: num(process.env.LLM_OUTPUT_PRICE_PER_M, 0.79),
  },
  /** Base URL Genie uses to reach the MCP endpoint (loopback by default). */
  mcpUrl: process.env.MCP_URL ?? '',
};
