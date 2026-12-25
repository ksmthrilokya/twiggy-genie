// Must be the first import of every test file: configures an isolated in-memory app.
process.env.DB_PATH = ':memory:';
process.env.SIM_SPEED = '1200'; // 1 sim minute = 50 ms
process.env.CONFIRM_TTL_SECONDS = '300';

import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const { createApp } = await import('../src/server.ts');
const { startSimulator } = await import('../src/orders.ts');
const { connectMcp } = await import('../src/agent/mcpClient.ts');

export interface Harness {
  base: string;
  close(): void;
  token(profile?: Record<string, unknown>): Promise<string>;
  mcp(token: string): ReturnType<typeof connectMcp>;
}

export async function start(): Promise<Harness> {
  startSimulator(50);
  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    close: () => { server.close(); server.closeAllConnections(); },
    async token(profile = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 }) {
      const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
      return ((await r.json()) as { token: string }).token;
    },
    mcp: (token) => connectMcp(`${base}/mcp`, token),
  };
}

const data = (f: string) => JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'data', f), 'utf8'));
export const dishes: any[] = data('dishes.json');
export const restaurants: any[] = data('restaurants.json');
export const cityOf = (rid: string) => restaurants.find((r) => r.id === rid).city;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
