import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { config } from './config.ts';
import { api, errorHandler } from './api.ts';
import { mcpHandler } from './mcp.ts';
import { chat } from './chat.ts';
import { startSimulator } from './orders.ts';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ origin: true, exposedHeaders: ['Mcp-Session-Id', 'WWW-Authenticate'], allowedHeaders: ['Authorization', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Accept'] }));
  app.use(express.json({ limit: '1mb' }));

  app.get('/healthz', (_req, res) => res.json({ ok: true }));
  app.all('/mcp', mcpHandler);
  app.use('/api', api);
  app.use('/api', chat);

  const pub = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');
  app.use(express.static(pub));
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such endpoint' } }));
  app.use(errorHandler);
  return app;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  startSimulator();
  createApp().listen(config.port, () => {
    console.log(`Twiggy listening on http://localhost:${config.port}  (MCP: /mcp, Genie: /)`);
  });
}
