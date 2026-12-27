// Uma pessoa com chave abusa do --http: cada limite vale só para ela, os outros seguem e nenhuma mensagem se perde.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { LIMITS } from '../src/db.js';
import { MAX_RPC_ITEMS } from '../src/json-limit.js';
import { SEND_LIMITS } from '../src/peer-budget.js';
import { BusSession } from '../src/tools.js';
import { MAX_WATCHES_PER_PEER } from '../src/transport-http.js';
import { delay } from './helpers.js';
import { HttpMcpClient, setupServer } from './http-helpers.js';

const MIB = 1024 * 1024;

/** João abusa, a Ana usa, e há um agente desta máquina no mesmo banco. */
async function setup(t, limits) {
  const logged = [];
  const { srv, db, dbPath, kAna, kJoao, kCloud } = await setupServer(t, { limits, log: (...a) => logged.push(a.join(' ')) });
  const enter = async (key) => {
    const client = new HttpMcpClient(srv.mcpUrl, key);
    await client.init();
    return Object.assign(client, { agent: (await client.call('register_agent', { name: 'x', provider: 'claude-code' })).data.effective_name });
  };
  const [ana, joao] = [await enter(kAna), await enter(kJoao)];
  const local = new BusSession(db, db.registerBroker(process.pid));
  const { effective_name: localAgent } = await local.call('register_agent', { name: 'local' });
  const origin = new URL(srv.mcpUrl).origin;
  const get = (key, path, signal, method = 'GET') => fetch(origin + path, { method, headers: { Authorization: `Bearer ${key}` }, signal });
  /** Manda do agente desta máquina e devolve como saber se a mensagem está lida. */
  const deliver = async (to, body) => {
    const { sent_message: m } = await local.call('send_message', { from: localAgent, to, body });
    return () => db.getMessage(m.id).read_at !== null;
  };
  return { srv, db, dbPath, kAna, kJoao, kCloud, ana, joao, local, localAgent, get, deliver, logged };
}

/** POST /mcp cru. Sem `body`, manda só os cabeçalhos de um corpo de `size` bytes (sem `size`, em partes). A resposta fica sem ser lida. */
function openPost(srv, { token, sessionId = 'x' }, { size, body, type = 'application/json', method = 'POST', expect, filler = 0 }) {
  const headers = {
    ...Object.fromEntries(Array.from({ length: filler }, (_, i) => [`x-${i}`, 'a'])),
    Authorization: `Bearer ${token}`,
    'Content-Type': type,
    'Mcp-Session-Id': sessionId,
    Connection: 'keep-alive',
    ...(expect && { Expect: expect }),
    ...(body || size ? { 'Content-Length': size ?? Buffer.byteLength(body) } : { 'Transfer-Encoding': 'chunked' }),
  };
  const req = http.request(srv.mcpUrl, { method, agent: false, headers });
  const status = new Promise((resolve) => {
    req.on('response', (res) => resolve(res.statusCode));
    req.on('error', () => resolve('cortada'));
  });
  if (body) req.end(body);
  else req.flushHeaders();
  return { req, status };
}

/** Cada aspa vira quatro letras na resposta. Oito destas dão uns 8 MB, o máximo de uma leitura. */
const LONG = '"'.repeat(250_000);

/** Segura as respostas grandes depois do começo, como quem não lê: sozinho, o Linux guarda até 10 MiB, e elas sairiam inteiras. */
const holdReplies = (srv) => srv.server.on('request', (_req, res) => res.once('drain', () => res.socket.cork()));

const toolCall = (id, name, args) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

/** Espera chegarem mais `n` pedidos: ao chegar, cada um já ocupa a vaga dele. */
const arrivals = (srv, n) =>
  new Promise((resolve) => {
    srv.server.on('request', () => --n || resolve());
  });

/** Repete até dar o esperado: o servidor só devolve uma vaga quando vê a conexão fechar. */
async function eventually(fn, expected) {
  for (let i = 0; i < 100 && (await fn()) !== expected; i++) await delay(20);
  assert.equal(await fn(), expected);
}

test('pedidos abertos demais: 429 só para a chave que abusa, e a vaga volta', async (t) => {
  const { srv, kAna, kJoao, joao, get, logged } = await setup(t, { maxOpen: 3 });
  const stop = new AbortController();
  const { signal } = stop;
  const arrived = arrivals(srv, 3);
  // um de cada tipo: /api/watch, stream da sessão e chamada esperando mensagem
  get(kJoao, '/api/watch?provider=claude-code&timeout=30', signal).catch(() => {});
  fetch(srv.mcpUrl, { headers: { Authorization: `Bearer ${kJoao}`, Accept: 'text/event-stream', 'Mcp-Session-Id': joao.sessionId }, signal }).catch(() => {});
  const waiting = openPost(srv, joao, { body: toolCall(99, 'read_inbox', { agent_name: joao.agent, wait_seconds: 30 }) });
  signal.addEventListener('abort', () => waiting.req.destroy());
  await arrived;
  const check = async (key, name) => (await get(key, `/api/check?agent=${name}`)).status;
  assert.equal(await check(kJoao, 'joao-x'), 429);
  assert.ok(Number((await get(kJoao, '/api/check?agent=joao-x')).headers.get('retry-after')) > 0);
  assert.equal(await check(kAna, 'ana-x'), 200);
  assert.equal(logged.filter((l) => l.includes('a chave "joao" chegou a um limite')).length, 1, 'um aviso por minuto, não um por recusa');
  stop.abort();
  await eventually(() => check(kJoao, 'joao-x'), 200);
});

test(`esperas em /api/watch: até ${MAX_WATCHES_PER_PEER} por chave, e as vagas voltam`, async (t) => {
  const { kAna, kJoao, joao, get } = await setup(t);
  const stop = new AbortController();
  const refused = [];
  for (let i = 0; i <= MAX_WATCHES_PER_PEER; i++) {
    get(kJoao, '/api/watch?provider=claude-code&timeout=30', stop.signal).then((r) => refused.push(r.status), () => {});
  }
  await eventually(() => refused.length, 1);
  assert.deepEqual(refused, [429]);
  assert.equal((await get(kAna, '/api/watch?provider=claude-code&timeout=1')).status, 204);
  stop.abort();
  await joao.call('send_message', { from: joao.agent, to: joao.agent, body: 'oi' });
  await eventually(async () => (await get(kJoao, '/api/watch?provider=claude-code&timeout=5')).status, 200);
});

test('ritmo por chave: a fila do João anda devagar e a Ana passa na frente, em qualquer rota e no fim de uma espera', async (t) => {
  const { srv, kJoao, ana, joao, get, deliver } = await setup(t, { turnMs: 50, burstMs: 50 });
  const waits = () => srv.sessions.get(joao.sessionId).busSession.waiters.get(joao.agent);
  const kinds = {
    'POST /mcp': () => joao.call('list_agents'),
    'GET /api/check': () => get(kJoao, `/api/check?agent=${joao.agent}`),
    'POST /api/check': () => get(kJoao, `/api/check?agent=${joao.agent}`, null, 'POST'),
    'fim da espera': () => joao.call('read_inbox', { agent_name: joao.agent, mark_as_read: false, wait_seconds: 20 }),
  };
  for (const [kind, ask] of Object.entries(kinds)) {
    let left = 6;
    const flood = Array.from({ length: left }, () => ask().then(() => left--));
    if (kind === 'fim da espera') {
      await eventually(waits, 6);
      await deliver(joao.agent, 'oi');
    }
    await Promise.race(flood);
    await ana.call('list_agents');
    assert.ok(left > 0, `${kind}: a Ana esperou a fila inteira do João`);
    await Promise.all(flood);
  }
});

test('o fim de uma espera em /api/watch também pede a vez', async (t) => {
  const { joao, kJoao, get, deliver } = await setup(t, { turnMs: 60_000, burstMs: 180_000 }); // a quarta vez é a do próprio /api/watch
  let isAnswered = false;
  const stop = new AbortController();
  const watch = get(kJoao, `/api/watch?agent=${joao.agent}&timeout=20&debounce_ms=0`, stop.signal).then(() => (isAnswered = true), () => {});
  await delay(200);
  await deliver(joao.agent, 'oi');
  await delay(300);
  assert.equal(isAnswered, false);
  stop.abort();
  await watch;
});

test('corpo com itens demais é recusado antes do parse; texto grande passa', async (t) => {
  const { joao } = await setup(t);
  const nested = '['.repeat(MAX_RPC_ITEMS) + ']'.repeat(MAX_RPC_ITEMS);
  const r = await joao.post(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":${nested}}}`);
  assert.equal(r.status, 400);
  assert.equal(r.json.error.message, 'Parse error');
  const commas = ',[{"'.repeat(LIMITS.body / 4); // dentro de um texto não conta
  const sent = await joao.call('send_message', { from: joao.agent, to: joao.agent, body: commas });
  assert.equal(sent.isError, false);
});

test('corpos pela metade contam na memória da chave, e a vaga volta quando a conexão cai', async (t) => {
  const { srv, ana, joao } = await setup(t, { heapLimit: 56 * MIB }); // 14 MiB por chave: dois corpos de 1 MiB
  const inParts = (x) => {
    const { req, status } = openPost(srv, joao, {}); // sem Content-Length
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x } }));
    return status;
  };
  assert.deepEqual(await Promise.all(Array.from({ length: 10 }, () => inParts('a'))), Array(10).fill(200));
  assert.notEqual(await inParts('a'.repeat(3 * MIB)), 200, 'em partes, conta o que já chegou');
  const statuses = [];
  const posts = Array.from({ length: 5 }, () => openPost(srv, joao, { size: MIB }));
  for (const { status } of posts) status.then((s) => statuses.push(s));
  await eventually(() => statuses.length, 3);
  assert.equal((await ana.call('list_agents')).isError, false);
  assert.deepEqual(statuses, [429, 429, 429], 'os outros dois seguem recebendo');
  for (const { req } of posts) req.destroy();
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { x: 'a'.repeat(1.5 * MIB) } });
  await eventually(async () => (await joao.post(big).catch(() => ({}))).status, 200);
});

test('depois de recusar um pedido, o servidor não lê o resto de um corpo grande', async (t) => {
  const { srv, joao } = await setup(t, { heapLimit: 128 * MIB }); // cabe um corpo de 4 MiB por chave
  const closing = [];
  const refused = async (expected, who, opts) => {
    const connected = once(srv.server, 'connection');
    const { req, status } = openPost(srv, who, { size: 4 * MIB, ...opts });
    req.write(Buffer.alloc(4 * MIB, 'a'));
    const [socket] = await connected;
    assert.match(String(await status), new RegExp(`^(${expected})$`));
    await delay(100);
    assert.ok(socket.bytesRead < MIB, String(expected));
    if (!socket.closed) closing.push(once(socket, 'close'));
  };
  await refused(413, joao, { size: 5 * MIB });
  await refused(415, joao, { type: 'text/plain' });
  await refused(415, joao, { type: 'text/plain', size: undefined }); // em partes, sem dizer o tamanho
  await refused(401, { token: 'x'.repeat(43) });
  await refused(401, { token: 'x'.repeat(43) }, { size: undefined, expect: 'x' }); // o Node responderia sozinho, e leria o corpo até o fim
  await refused(400, joao, { method: 'GET', size: undefined }); // num stream, ele chegaria sem ninguém ler
  await refused(401, { token: 'x'.repeat(43) }, { filler: 94 }); // com os seis de sempre, cem: ainda passam
  await refused(431, joao, { size: undefined, filler: 95 });
  await refused('431|cortada', joao, { size: undefined, filler: 1_100 }); // conforme a versão, o Node corta a conexão ou esconde do hub que há corpo
  const arrived = arrivals(srv, 1);
  openPost(srv, joao, { size: 4 * MIB });
  await arrived;
  await refused(429, joao);
  await Promise.all(closing);
});

test('respostas que a pessoa pede e não lê têm teto, e os outros seguem', async (t) => {
  const { srv, ana, joao, deliver } = await setup(t, { heapLimit: 72 * MIB }); // 18 MiB por chave
  holdReplies(srv);
  for (let i = 0; i < 8; i++) await deliver(joao.agent, LONG);
  const body = toolCall(1, 'read_inbox', { agent_name: joao.agent, unread_only: false, mark_as_read: false });
  const posts = Array.from({ length: 4 }, () => openPost(srv, joao, { body }));
  assert.deepEqual((await Promise.all(posts.map((p) => p.status))).sort(), [200, 200, 429, 429]);
  assert.equal((await ana.call('list_agents')).isError, false);
  for (const { req } of posts) req.destroy();
  await eventually(() => {
    const { req, status } = openPost(srv, joao, { body });
    return status.finally(() => req.destroy());
  }, 200);
});

test('a memória de todas as chaves cheia não para quem usa pouco; mensagem que não coube na resposta volta à caixa', async (t) => {
  const heapLimit = 64 * MIB; // 16 MiB por chave, 32 no total
  const { srv, kCloud, ana, joao, deliver } = await setup(t, { heapLimit });
  const small = await deliver(ana.agent, 'oi');
  const size = Math.floor((heapLimit / 4 - MIB / 2 - 350 * MAX_RPC_ITEMS) / 6); // o corpo que ocupa quase toda a parte de uma chave
  const arrived = arrivals(srv, 2);
  const posts = [joao, { token: kCloud }].map((who) => openPost(srv, who, { size }));
  await arrived;
  assert.equal((await ana.call('read_inbox', { agent_name: ana.agent })).data.count, 1);
  assert.equal(small(), true);

  const big = await deliver(ana.agent, '\u0001'.repeat(300_000)); // passa do que ela tem garantido
  const refused = await ana.post(toolCall(50, 'read_inbox', { agent_name: ana.agent }));
  assert.equal(refused.status, 429);
  await eventually(big, false);
  for (const { req } of posts) req.destroy();
  await eventually(async () => (await ana.post(toolCall(51, 'read_inbox', { agent_name: ana.agent }))).status, 200);
  assert.equal(big(), true);
});

test('encerrar o servidor no meio de uma resposta devolve à caixa o que ela levava, sem aceitar conexões novas', async (t) => {
  const { srv, dbPath, joao, deliver } = await setup(t);
  holdReplies(srv);
  const isRead = [];
  for (let i = 0; i < 8; i++) isRead.push(await deliver(joao.agent, LONG));
  const { status } = openPost(srv, joao, { body: toolCall(1, 'read_inbox', { agent_name: joao.agent, unread_only: false }) });
  assert.equal(await status, 200);
  assert.ok(isRead.every((check) => check()));
  const other = new DatabaseSync(dbPath);
  let closing;
  try {
    other.exec('BEGIN IMMEDIATE'); // a devolução espera o banco, e o encerramento espera a devolução
    closing = srv.close();
    await delay(50);
    await assert.rejects(once(net.connect(srv.port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' }, 'quem insiste em conectar não segura o encerramento');
  } finally {
    other.close();
  }
  await closing;
  assert.ok(isRead.every((check) => !check()));
});

test('cancelar uma chamada que ainda está na fila impede que ela comece, pequena ou grande, sem esperar a fila', async (t) => {
  const { srv, joao, deliver } = await setup(t, { turnMs: 100, burstMs: 0 });
  const isRead = await deliver(joao.agent, 'não pode se perder');
  const arrived = arrivals(srv, 7);
  let answered = 0;
  const flood = Array.from({ length: 5 }, () => joao.call('list_agents').then(() => answered++));
  const read = { name: 'read_inbox', arguments: { agent_name: joao.agent } };
  const canceled = ['', 'x'.repeat(10_000)].map((pad, i) => joao.post({ pad, jsonrpc: '2.0', id: 77 + i, method: 'tools/call', params: read }));
  await arrived;
  const cancel = (requestId) => JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } });
  await joao.post(cancel(77));
  const { req, status } = openPost(srv, joao, {}); // sem Content-Length
  req.end(cancel(78));
  assert.equal(await status, 202);
  assert.ok(answered < 5, 'o cancelamento esperou a fila inteira');
  assert.deepEqual((await Promise.all(canceled)).map((r) => r.status), [204, 204]);
  await Promise.all(flood);
  assert.equal(isRead(), false);
  await joao.call('read_inbox', { agent_name: joao.agent });
  assert.equal(isRead(), true, 'e o resto da sessão segue');

  // cancelamento atrasado, com outro pedido ainda chegando: não vale para uma chamada nova com o mesmo id
  const uploading = arrivals(srv, 1);
  const { req: upload } = openPost(srv, joao, {});
  await uploading;
  await joao.post(cancel(90));
  assert.equal((await joao.post(toolCall(90, 'list_agents'))).status, 200);
  upload.destroy();
});

test('pedido sem Host é recusado pelo hub: o Node responderia sozinho a milhares deles, sem passar pela fila da conexão', async (t) => {
  const { srv } = await setup(t);
  const socket = net.connect(srv.port, '127.0.0.1');
  socket.write('GET /mcp HTTP/1.1\r\n\r\n');
  const [answer] = await once(socket, 'data');
  socket.destroy();
  assert.match(String(answer), /^HTTP\/1.1 400 [\s\S]*Host/);
});

test('abrir sessões sem parar não enche o log do servidor, nem deixa linha no banco', async (t) => {
  const { srv, db, kJoao, logged } = await setup(t);
  const brokers = () => db.db.prepare('SELECT COUNT(*) AS n FROM brokers').get().n;
  const before = brokers();
  for (let i = 0; i < 60; i++) await new HttpMcpClient(srv.mcpUrl, kJoao).init();
  assert.ok(logged.length < 100, `${logged.length} linhas`);
  await delay(150); // dois batimentos
  assert.equal(brokers(), before - 1, 'a primeira do João saiu para dar lugar às novas');
});

test('a cota de envio soma os nomes da chave; a Ana e os agentes desta máquina seguem', async (t) => {
  const { ana, joao, local, localAgent, logged } = await setup(t);
  const other = (await joao.call('register_agent', { name: 'outro' })).data.effective_name;
  const body = '中'.repeat(LIMITS.body); // 1,5 MiB
  const fit = Math.floor(SEND_LIMITS[0].bytes / Buffer.byteLength(body));
  const refused = await joao.call('send_message', { from: other, to: 'ninguem', body });
  assert.equal(refused.data.code, 'unknown_recipient', 'e não gasta a cota');
  const results = [];
  for (let i = 0; i <= fit; i++) {
    results.push(await joao.call('send_message', { from: i % 2 ? other : joao.agent, to: localAgent, body }));
  }
  assert.deepEqual(results.map((r) => r.data.code ?? 'ok'), [...Array(fit).fill('ok'), 'quota_exceeded']);
  assert.ok(logged.some((l) => l.includes('a chave "joao" chegou a um limite')), 'o dono do servidor fica sabendo');
  assert.equal((await ana.call('send_message', { from: ana.agent, to: localAgent, body })).isError, false);
  assert.ok((await local.call('send_message', { from: localAgent, to: ana.agent, body })).sent_message);
});

test('abrir e encerrar sessão não param o hub com o banco travado por outro processo; a encerrada não deixa linha', async (t) => {
  const { srv, db, dbPath, kAna, joao } = await setup(t);
  const brokers = () => db.db.prepare('SELECT COUNT(*) AS n FROM brokers').get().n;
  const before = brokers();
  const other = new DatabaseSync(dbPath);
  const client = new HttpMcpClient(srv.mcpUrl, kAna);
  let isClosed = false;
  let closing;
  try {
    other.exec('BEGIN IMMEDIATE');
    closing = joao.deleteSession().then(() => (isClosed = true));
    await eventually(() => srv.sessions.has(joao.sessionId), false);
    await client.init(); // responde com a trava ainda presa
    assert.equal(isClosed, false);
  } finally {
    other.close();
  }
  await closing;
  assert.equal(brokers(), before - 1);
  assert.equal((await client.call('register_agent', { name: 'y' })).isError, false);
});
