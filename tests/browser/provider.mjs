import { createServer } from 'node:http';
import { once } from 'node:events';

export async function startProvider() {
  const turns = new Map();
  let sequence = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = [];
      for await (const chunk of request) body.push(chunk);
      const input = JSON.parse(Buffer.concat(body).toString());
      const lastUser = input.messages.findLast(message => message.role === 'user');
      const userText = JSON.stringify(lastUser?.content ?? '');
      const titleRequest = input.messages.some(message => message.role === 'system'
        && JSON.stringify(message.content).includes('Give this conversation a concise, specific, natural title'));
      const turn = titleRequest ? undefined : Array.from(turns).find(([prompt]) => userText.includes(prompt))?.[1];
      const meta = { id: `fixture-${++sequence}`, created: 1, model: input.model };
      if (!input.stream) {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({
          ...meta, object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Browser regression' }, finish_reason: 'stop' }],
        }));
        return;
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const event = (delta, finish_reason = null) => {
        response.write(`data: ${JSON.stringify({
          ...meta, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
        })}\n\n`);
      };
      event({ role: 'assistant' });
      const finishReason = await turn?.({ input, event });
      if (!turn) event({ content: 'Browser regression' });
      event({}, finishReason ?? 'stop');
      response.end('data: [DONE]\n\n');
    } catch (error) {
      console.error('[browser fixture provider]', error);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    respond(prompt, turn) { turns.set(prompt, turn); },
    async close() {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
