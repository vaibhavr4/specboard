#!/usr/bin/env node
// MCP stdio server: a thin shim over the daemon's tool API. stdout is protocol-only; log to stderr.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { callRemote } from '../client/api.js';
import { VERSION } from '../daemon/config.js';
import { GUIDE, TOOLS } from '../shared/tools.js';

export async function runMcp(): Promise<void> {
  const server = new McpServer({ name: 'specboard', version: VERSION }, { instructions: GUIDE });
  for (const tool of TOOLS) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.schema.shape }, async (args: Record<string, unknown>, extra: { signal: AbortSignal }) => {
      try {
        const { ok: _ok, image, ...rest } = await callRemote(tool.name, args, { signal: extra.signal });
        const content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [
          { type: 'text', text: JSON.stringify(rest) },
        ];
        if (image) content.push({ type: 'image', data: image.base64, mimeType: image.mimeType });
        return { content };
      } catch (e) {
        return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
      }
    });
  }
  await server.connect(new StdioServerTransport());
  console.error('[specboard] MCP server ready');
}

// Run when executed directly (specboard-mcp), not when imported by the CLI.
import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runMcp().catch((e) => { console.error('[specboard] fatal:', e); process.exit(1); });
}
