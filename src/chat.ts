import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { config } from './config.ts';
import { bearer } from './mcp.ts';
import { requireUser, userOf } from './api.ts';
import { GenieSession, type Brain, type GenieEvent } from './agent/genie.ts';

export const chat = Router();

const sessions = new Map<string, { s: GenieSession; last: number; busy: boolean }>();
setInterval(() => {
  for (const [k, v] of sessions) if (Date.now() - v.last > 2 * 3600_000) sessions.delete(k);
}, 600_000).unref();

const wantedBrain = (process.env.GENIE_BRAIN ?? 'auto') as 'auto' | Brain;
export const pickBrain = (): Brain => (wantedBrain === 'rules' ? 'rules' : wantedBrain === 'llm' || config.llm.apiKey ? 'llm' : 'rules');

/** POST /api/chat {message, conversation_id?} -> text/event-stream of GenieEvents. Same MCP tools, per-user token. */
chat.post('/chat', requireUser, async (req, res) => {
  const message = String(req.body?.message ?? '').trim().slice(0, 1000);
  if (!message) return res.status(400).json({ error: { code: 'EMPTY', message: 'message is required' } });
  const user = userOf(res);
  const convId = String(req.body?.conversation_id ?? randomUUID()).slice(0, 64);
  const key = `${user.id}:${convId}`;

  let entry = sessions.get(key);
  if (!entry) {
    const token = bearer(req) ?? String(req.query.token);
    const mcpUrl = config.mcpUrl || `http://127.0.0.1:${req.socket.localPort}/mcp`;
    entry = { s: new GenieSession({ mcpUrl, token, brain: pickBrain() }), last: Date.now(), busy: false };
    sessions.set(key, entry);
  }
  if (entry.busy) return res.status(409).json({ error: { code: 'BUSY', message: 'Genie is still answering the previous message' } });
  entry.busy = true;
  entry.last = Date.now();

  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  const send = (e: GenieEvent | { type: 'session'; conversation_id: string; brain: Brain }) => res.write(`data: ${JSON.stringify(e)}\n\n`);
  send({ type: 'session', conversation_id: convId, brain: entry.s.brain });
  try {
    await entry.s.send(message, send);
  } catch (e) {
    console.error('chat error', e);
    send({ type: 'error', message: 'Something went wrong while talking to the Twiggy tools. Please try again.' });
  } finally {
    entry.busy = false;
    res.end();
  }
});
