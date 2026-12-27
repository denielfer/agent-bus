// Núcleo do protocolo (mcp-core.js), sem transporte: o que o cliente manda e volta para ele, ou vai para o log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '../src/mcp-core.js';

test('id, token de progresso e nome do cliente enormes não voltam nas respostas nem enchem o log', async () => {
  const huge = 'x'.repeat(257);
  const sent = [];
  const logged = [];
  let progress;
  const mcp = new McpServer({
    serverInfo: { name: 'teste', version: '0' },
    tools: [{ name: 'espera' }],
    callTool: (_, __, ctx) =>
      new Promise((resolve, reject) => {
        progress = ctx.progress;
        ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason));
      }),
    send: (msg) => sent.push(msg),
    log: (...a) => logged.push(a.join(' ')),
  });
  await mcp.handle({ jsonrpc: '2.0', id: huge, method: 'ping' });
  assert.equal(sent[0].id, null);
  assert.equal(sent[0].error.code, -32600);

  const call = mcp.handle({ jsonrpc: '2.0', id: 'a\u001b[2J', method: 'tools/call', params: { name: 'espera', _meta: { progressToken: huge } } });
  assert.equal(progress, undefined);
  await mcp.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'a\u001b[2J', reason: `\n[agent-bus 1] linha falsa ${huge}` } });
  await call;
  await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: huge, clientInfo: { name: `\n${huge}`, version: huge } } });
  assert.equal(logged.length, 2);
  for (const line of logged) {
    assert.ok(line.length < 300);
    assert.doesNotMatch(line, /[\u001b\n]/);
  }
});
