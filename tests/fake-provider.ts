import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';

export interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }

/** A stand-in provider: records requests; streams the given tool calls one by one, then a reply. Requests that match `hang` get no answer; `other` answers paths that are not model calls. */
export function fakeProvider(toolCalls: Array<{ name: string; input: object }> = [], hang?: (body: string) => boolean,
  other?: (url: string, headers: IncomingHttpHeaders) => { status?: number; data: unknown } | undefined): Promise<{ server: Server; port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.method === 'HEAD') { res.writeHead(200); res.end(); return; }
      if (hang?.(body)) return;
      const direct = other?.(req.url!, req.headers);
      if (direct) { res.writeHead(direct.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: direct.data })); return; }
      let j: { stream?: boolean; model?: string; messages?: Array<{ role: string; content: unknown }> } = {};
      try { j = JSON.parse(body); } catch { /* chunked test */ }
      if (!j.stream) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: j.model ?? 'x', content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
        return;
      }
      const answered = (j.messages ?? []).flatMap(m => (Array.isArray(m.content) ? m.content : []) as Array<{ type: string }>).filter(c => c.type === 'tool_result').length;
      const next = toolCalls[answered];
      const block = next
        ? [{ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `toolu_${answered}`, name: next.name, input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(next.input) } }]
        : [{ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } }];
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of [
        { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        ...block, { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: next ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok({ server, port: (server.address() as { port: number }).port, seen })));
}
