import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export interface ToolOutcome {
  isError: boolean;
  data: any;
}

export interface McpConnection {
  tools(): Promise<{ name: string; description?: string; inputSchema: unknown; outputSchema?: unknown }[]>;
  call(name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  close(): Promise<void>;
}

/** Connects to a Twiggy MCP endpoint over Streamable HTTP with a bearer token (same path any MCP client uses). */
export async function connectMcp(url: string, token: string): Promise<McpConnection> {
  const client = new Client({ name: 'twiggy-genie', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return {
    async tools() {
      return (await client.listTools()).tools as any;
    },
    async call(name, args = {}) {
      const res: any = await client.callTool({ name, arguments: args });
      let data = res.structuredContent;
      if (data === undefined) {
        const text = res.content?.find((c: any) => c.type === 'text')?.text ?? '';
        try { data = JSON.parse(text); } catch { data = { error: { code: 'PROTOCOL', message: text } }; }
      }
      return { isError: !!res.isError, data };
    },
    close: () => client.close(),
  };
}
