import { createServer } from 'node:http';

export const say = text => ({ type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text }] });
export const use = (name, args, id) => ({ type: 'function_call', id: `fc_${id}`, call_id: id, name, arguments: JSON.stringify(args) });

// A stand-in for the model service. `answer(body, n)` returns the items of the
// nth answer, or { status, body } for an error.
export async function fakeModel(answer) {
  const bodies = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    try { for await (const chunk of req) chunks.push(chunk); } catch { return; }
    if (req.method !== 'POST' || !req.url.endsWith('/responses')) { res.writeHead(404).end('{}'); return; }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    bodies.push(body);
    const items = await answer(body, bodies.length);
    if (!Array.isArray(items)) { res.writeHead(items.status, { 'content-type': 'application/json' }).end(JSON.stringify(items.body)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('response.created', { response: { id: 'resp_1' } });
    items.forEach((item, index) => send('response.output_item.done', { output_index: index, item }));
    send('response.completed', { response: { id: 'resp_1', usage: { input_tokens: 1, input_tokens_details: { cached_tokens: 0 }, output_tokens: 1, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } });
    res.end();
  });
  // Codex tries a socket first and falls back to plain requests on a 426.
  server.on('upgrade', (_req, socket) => {
    socket.on('error', () => {});
    socket.end('HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    bodies,
    config: [`openai_base_url="http://127.0.0.1:${server.address().port}/v1"`],
    close() { server.closeAllConnections(); server.close(); },
  };
}

export const answered = body => body.input.at(-1)?.type === 'function_call_output';
