// Minimal stdio MCP server for tests: echoes its input and reports its
// environment and user, so tests can check what reached it.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { userInfo } from 'node:os';

const server = new McpServer({ name: 'echo', version: '1.0.0' });
server.registerTool('echo', { description: 'Echo text back', inputSchema: { text: z.string() } },
  async ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }));
server.registerTool('whoami', { description: 'Report user and selected environment', inputSchema: {} },
  async () => ({ content: [{ type: 'text', text: JSON.stringify({
    user: userInfo().username, token: process.env.ECHO_TOKEN ?? null, secret: process.env.TELEGRAM_BOT_TOKEN ?? null,
  }) }] }));
await server.connect(new StdioServerTransport());
