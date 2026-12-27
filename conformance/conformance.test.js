// Bateria de conformidade caixa-preta: fala só pelo stdio MCP e pelo HTTP do dashboard.
// Uso: npm run conformance (testa ../src/cli.js) ou CONF_CLI=<outro cli.js> para testar outra implementação.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const CLI = process.env.CONF_CLI || fileURLToPath(new URL('../src/cli.js', import.meta.url));
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

class Client {
  constructor(dbPath, args = []) {
    this.proc = spawn(process.execPath, [CLI, '--db', dbPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stray = [];
    this.nonJson = [];
    this.stderr = '';
    this.proc.stderr.on('data', (d) => (this.stderr += d));
    this.exited = new Promise((r) => this.proc.on('exit', (code, signal) => r({ code, signal })));
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        this.nonJson.push(line);
        return;
      }
      if (!msg.method && msg.id != null && this.pending.has(msg.id)) {
        this.pending.get(msg.id).resolve(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) this.notifications.push(msg);
      else this.stray.push(msg);
    });
  }
  raw(text) {
    this.proc.stdin.write(`${text}\n`);
  }
  request(method, params, { id = this.nextId++, timeoutMs = 20_000 } = {}) {
    const p = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout ${method}#${id}\n${this.stderr}`)), timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
    this.raw(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }));
    return p;
  }
  forget(id) {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }
  notify(method, params) {
    this.raw(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));
  }
  async init(v = '2025-11-25') {
    const r = await this.request('initialize', { protocolVersion: v, capabilities: {}, clientInfo: { name: 'conf', version: '0' } });
    this.notify('notifications/initialized');
    return r;
  }
  async call(name, args, opts = {}) {
    const r = await this.request('tools/call', { name, arguments: args, ...(opts.meta ? { _meta: opts.meta } : {}) }, opts);
    if (r.error) return { rpcError: r.error, isError: true, data: null };
    const text = r.result.content?.[0]?.text ?? '';
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { isError: Boolean(r.result.isError), data, text };
  }
  close() {
    this.proc.stdin.end();
    return this.exited;
  }
  kill() {
    this.proc.kill('SIGKILL');
    return this.exited;
  }
}

function env(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-'));
  const dbPath = path.join(dir, 'bus.db');
  const clients = [];
  const spawnC = async (opts = {}) => {
    const c = new Client(dbPath);
    clients.push(c);
    if (opts.init !== false) await c.init();
    return c;
  };
  t.after(async () => {
    for (const c of clients) {
      if (c.proc.exitCode === null && c.proc.signalCode === null) {
        const ok = await Promise.race([c.close().then(() => true), delay(4000).then(() => false)]);
        if (!ok) await c.kill();
      }
    }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { dbPath, spawnC, clients };
}

const reg = async (c, name, extra = {}) => (await c.call('register_agent', { name, ...extra })).data;
const regName = async (c, name, extra = {}) => (await reg(c, name, extra)).effective_name;
const statusOf = async (c, name) => (await c.call('list_agents', { include_offline: true })).data.agents.find((a) => a.name === name)?.status;

test('01 protocolo: versões, tools/list, batch, método/tool desconhecidos, parse error', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC({ init: false });
  assert.equal((await c.init('2025-11-25')).result.protocolVersion, '2025-11-25');
  assert.equal((await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} })).result.protocolVersion, '2024-11-05');
  assert.equal((await c.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} })).result.protocolVersion, '2025-11-25');
  const tools = (await c.request('tools/list')).result.tools.map((x) => x.name).sort();
  assert.deepEqual(tools, ['get_thread', 'list_agents', 'read_inbox', 'register_agent', 'send_message', 'start_agent']);
  assert.deepEqual((await c.request('ping')).result, {});
  assert.equal((await c.request('x/y')).error?.code, -32601);
  c.raw('[{"jsonrpc":"2.0","id":900,"method":"ping"}]');
  c.raw('{nao json');
  await delay(300);
  const codes = c.stray.map((m) => m.error?.code);
  assert.ok(codes.includes(-32600), `batch → -32600 (veio ${JSON.stringify(c.stray)})`);
  assert.ok(codes.includes(-32700), 'parse error → -32700');
  assert.deepEqual(c.nonJson, [], 'stdout só JSON');
});

test('02 register gera sufixo aleatório e re-registrar o effective_name é idempotente', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const a = await reg(c, 'claude-code');
  assert.match(a.effective_name, /^claude-code-[a-z][a-z0-9]{3}$/);
  const b = await reg(c, a.effective_name);
  assert.equal(b.effective_name, a.effective_name);
  assert.equal(b.renamed, false);
});

test('03 dois processos ganham sufixos distintos; takeover assume e invalida o dono antigo', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const n1 = await regName(p1, 'claude-code');
  const n2 = await regName(p2, 'claude-code');
  assert.notEqual(n1, n2);
  assert.equal((await reg(p2, n1, { takeover: true })).effective_name, n1);
  assert.equal((await p1.call('read_inbox', { agent_name: n1 })).isError, true);
});

test('04 from/agent_name obrigatórios mesmo com 1 nome; nome de outro processo recusado', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const o = await spawnC();
  await reg(c, 'desk-a');
  const gem = await regName(o, 'gemini-cli');
  assert.equal((await c.call('read_inbox', {})).isError, true);
  assert.equal((await c.call('send_message', { to: gem, body: 'x' })).isError, true);
  assert.equal((await c.call('read_inbox', { agent_name: gem })).isError, true);
});

test('05 nomes reservados/invalidos recusados', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  for (const n of ['human', '*', 'Human ', 'Claude', 'a b', '-x', 'x'.repeat(65)]) {
    assert.equal((await c.call('register_agent', { name: n })).isError, true, JSON.stringify(n));
  }
});

test('06 destinatário desconhecido recusado listando conhecidos; human aceito', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const cc = await regName(c, 'claude-code');
  const gem = await regName(c, 'gemini-cli');
  const r = await c.call('send_message', { from: cc, to: 'gemni', body: 'x' });
  assert.equal(r.isError, true);
  assert.ok(r.text.includes(gem));
  assert.equal((await c.call('send_message', { from: cc, to: 'human', body: 'x' })).isError, false);
  assert.equal((await c.call('send_message', { from: cc, to: '*', body: 'x' })).isError, true);
});

test('07 ida e volta entre processos: read_inbox(wait) ↔ wait_for_reply via reply_to', async (t) => {
  const { spawnC } = env(t);
  const g = await spawnC();
  const c = await spawnC();
  const gem = await regName(g, 'gemini-cli');
  const cc = await regName(c, 'claude-code');
  const gw = g.call('read_inbox', { agent_name: gem, wait_seconds: 10 });
  await delay(200);
  const cw = c.call('send_message', { from: cc, to: gem, body: 'pergunta', wait_for_reply: true, timeout_seconds: 10 });
  const inbox = (await gw).data;
  assert.equal(inbox.messages[0].body, 'pergunta');
  assert.equal(inbox.messages[0].reply_hint.reply_to, inbox.messages[0].id);
  await g.call('send_message', { from: gem, reply_to: inbox.messages[0].id, body: 'resposta' });
  const res = (await cw).data;
  assert.equal(res.reply.body, 'resposta');
  assert.equal(res.reply.thread_id, res.sent_message.thread_id);
});

test('08 wait_for_reply não captura terceiro na mesma thread', async (t) => {
  const { spawnC, dbPath } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const x = await spawnC();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const thr = await regName(x, 'terceiro');
  const w = a.call('send_message', { from: cc, to: gem, body: 'q', thread_id: 'th-1', wait_for_reply: true, timeout_seconds: 8 });
  await delay(200);
  // pelo MCP, quem não participa nem entra na thread; o terceiro na thread vem do humano (dashboard)
  assert.equal((await x.call('send_message', { from: thr, to: cc, thread_id: 'th-1', body: 'x' })).data.code, 'not_participant');
  const raw = new DatabaseSync(dbPath);
  raw.exec('PRAGMA busy_timeout = 5000');
  raw.prepare("INSERT INTO messages (thread_id, from_agent, to_agent, via, body, created_at) VALUES ('th-1', 'human', ?, 'dashboard', 'intromissão', ?)").run(cc, Date.now());
  raw.close();
  await delay(300);
  const m = (await b.call('read_inbox', { agent_name: gem })).data.messages[0];
  await b.call('send_message', { from: gem, reply_to: m.id, body: 'a resposta' });
  assert.equal((await w).data.reply.body, 'a resposta');
  const rest = (await a.call('read_inbox', { agent_name: cc })).data.messages.map((q) => q.body);
  assert.deepEqual(rest, ['intromissão']);
});

test('09 resposta em outra thread → timed_out + hint, sem sequestro', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const w = a.call('send_message', { from: cc, to: gem, body: 'q', wait_for_reply: true, timeout_seconds: 1 });
  await delay(150);
  await b.call('send_message', { from: gem, to: cc, body: 'sem reply_to' });
  const r = (await w).data;
  assert.equal(r.reply, null);
  assert.equal(r.timed_out, true);
  assert.ok(r.hint, 'tem hint');
  assert.equal((await a.call('read_inbox', { agent_name: cc })).data.messages.length, 1);
});

test('10 cancelamento: sem resposta e mensagem posterior continua não lida', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const gem = await regName(a, 'gemini-cli');
  const cc = await regName(b, 'claude-code');
  let answered = false;
  let answer;
  a.call('read_inbox', { agent_name: gem, wait_seconds: 20 }, { id: 777, timeoutMs: 40_000 }).then((r) => { answered = true; answer = r; }, () => {});
  await delay(300);
  a.notify('notifications/cancelled', { requestId: 777 });
  await delay(300);
  await b.call('send_message', { from: cc, to: gem, body: 'depois' });
  await delay(500);
  if (answered) t.diagnostic('respondeu à request cancelada: ' + JSON.stringify(answer).slice(0, 300));
  const peek = (await a.call('read_inbox', { agent_name: gem, mark_as_read: false })).data.messages;
  assert.equal(peek.length, 1);
  assert.equal(peek[0].read_at ?? null, null);
  a.forget(777);
  assert.equal(answered, false, 'request cancelada não deveria receber resposta (spec: SHOULD NOT)');
});

test('11 progresso a cada ~10 s com progressToken (padrão de fábrica)', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const gem = await regName(c, 'gemini-cli');
  const r = await c.call('read_inbox', { agent_name: gem, wait_seconds: 12 }, { meta: { progressToken: 'p1' }, timeoutMs: 30_000 });
  assert.equal(r.data.timed_out, true);
  const prog = c.notifications.filter((n) => n.method === 'notifications/progress');
  assert.ok(prog.length >= 1, `progressos: ${prog.length}`);
  assert.ok(prog.every((n) => n.params.progressToken === 'p1'));
});

test('12 kill -9 marca offline na hora (ESRCH) e permite takeover', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const cc = await regName(p1, 'claude-code');
  const zumbi = await regName(p1, 'zumbi');
  await p1.kill();
  const p2 = await spawnC();
  assert.equal(await statusOf(p2, zumbi), 'offline');
  const r = await reg(p2, cc, { takeover: true });
  assert.equal(r.effective_name, cc);
});

test('13 fechar stdin → exit 0 e agentes offline', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const temp = await regName(p1, 'temp');
  assert.equal(await statusOf(p2, temp), 'online');
  assert.equal((await p1.close()).code, 0);
  assert.equal(await statusOf(p2, temp), 'offline');
});

test('14 carga: 4 processos × 10 msgs simultâneas → 40 entregues, sem erro nem duplicata', async (t) => {
  const { spawnC } = env(t);
  const rx = await spawnC();
  const rxName = await regName(rx, 'rx');
  const senders = await Promise.all([0, 1, 2, 3].map(() => spawnC()));
  const txNames = await Promise.all(senders.map((s, i) => regName(s, `tx${i}`)));
  const results = await Promise.all(
    senders.flatMap((s, i) => Array.from({ length: 10 }, (_, k) => s.call('send_message', { from: txNames[i], to: rxName, body: `${i}-${k}` }))),
  );
  assert.deepEqual(results.filter((r) => r.isError).map((r) => r.text), []);
  const got = [];
  for (let i = 0; i < 5; i++) got.push(...(await rx.call('read_inbox', { agent_name: rxName, limit: 100 })).data.messages);
  assert.equal(got.length, 40);
  assert.equal(new Set(got.map((m) => m.id)).size, 40);
});

test('15 read_inbox paralelo no mesmo processo não duplica', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const tx = await regName(a, 'tx');
  const rx = await regName(b, 'rx');
  for (let i = 0; i < 6; i++) await a.call('send_message', { from: tx, to: rx, body: `m${i}` });
  const [x, y, z] = await Promise.all([1, 2, 3].map(() => b.call('read_inbox', { agent_name: rx, limit: 3 })));
  const ids = [x, y, z].flatMap((r) => r.data.messages.map((m) => m.id));
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, 6);
});

test('16 responsividade: ping enquanto outro processo segura o lock de escrita', async (t) => {
  const { spawnC, dbPath } = env(t);
  const c = await spawnC();
  await reg(c, 'claude-code');
  const locker = new DatabaseSync(dbPath);
  locker.exec('BEGIN IMMEDIATE');
  const pendingReg = c.call('register_agent', { name: 'outro' }, { timeoutMs: 15_000 });
  await delay(100);
  const lat = [];
  for (let i = 0; i < 8; i++) {
    const t0 = performance.now();
    await c.request('ping');
    lat.push(performance.now() - t0);
    await delay(50);
  }
  locker.exec('COMMIT');
  locker.close();
  const r = await pendingReg;
  assert.equal(r.isError, false, 'register conclui depois que o lock é liberado');
  const max = Math.max(...lat);
  t.diagnostic(`latência de ping com lock preso: max ${max.toFixed(0)} ms, média ${(lat.reduce((a, b) => a + b) / lat.length).toFixed(0)} ms`);
  assert.ok(max < 100, `ping atrasou ${max.toFixed(0)} ms (event loop travado pelo busy_timeout)`);
});

test('17 rate limit: 16ª mensagem do par em 5 min falha', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const a1 = await regName(c, 'a1');
  const b1 = await regName(c, 'b1');
  for (let i = 0; i < 15; i++) assert.equal((await c.call('send_message', { from: a1, to: b1, body: `${i}` })).isError, false);
  assert.equal((await c.call('send_message', { from: a1, to: b1, body: 'demais' })).isError, true);
});

test('18 MAX_HOPS: resposta de hop 21 falha', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const a1 = await regName(c, 'a1');
  const b1 = await regName(c, 'b1');
  let last = (await c.call('send_message', { from: a1, to: b1, body: '0' })).data.sent_message;
  for (let hop = 1; hop <= 20; hop++) {
    const from = hop % 2 ? b1 : a1;
    const r = await c.call('send_message', { from, reply_to: last.id, body: `${hop}` });
    assert.equal(r.isError, false, `hop ${hop}: ${r.text}`);
    last = r.data.sent_message;
  }
  assert.equal((await c.call('send_message', { from: b1, reply_to: last.id, body: '21' })).isError, true);
});

test('19 recuperação com since_id e unread_only=false', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const a1 = await regName(c, 'a1');
  const b1 = await regName(c, 'b1');
  const s = (await c.call('send_message', { from: a1, to: b1, body: 'x' })).data.sent_message;
  assert.equal((await c.call('read_inbox', { agent_name: b1 })).data.messages.length, 1);
  assert.equal((await c.call('read_inbox', { agent_name: b1 })).data.messages.length, 0);
  assert.equal((await c.call('read_inbox', { agent_name: b1, unread_only: false, since_id: s.id - 1 })).data.messages.length, 1);
});

// ---------- dashboard ----------

async function startWeb(t, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conf-web-'));
  const dbPath = path.join(dir, 'bus.db');
  const seed = new Client(dbPath);
  await seed.init();
  const gemName = await regName(seed, 'gemini-cli');
  const proc = spawn(process.execPath, [CLI, '--web', '--port', String(port), '--db', dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  const { host, token } = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`sem a URL de login na saída: ${out}`)), 8000);
    const on = (d) => {
      out += d;
      const m = out.match(/http:\/\/([^/\s]+)\/\?t=([0-9a-fA-F]{16,})/);
      if (m) {
        clearTimeout(timer);
        resolve({ host: m[1], token: m[2] });
      }
    };
    proc.stdout.on('data', on);
    proc.stderr.on('data', on);
  });
  t.after(async () => {
    proc.kill();
    await seed.close();
    await delay(200);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  // o Host é o da URL impressa; a conexão vai a 127.0.0.1, porque nem todo sistema resolve *.localhost
  const request = ({ method = 'GET', p = '/', headers = {}, body } = {}) =>
    new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
      });
      req.on('error', (e) => resolve({ status: `erro: ${e.message}` }));
      if (body !== undefined) req.write(body);
      req.end();
    });
  return { token, host, request, port, seed, gemName };
}

test('20 dashboard: Host, token→cookie, Origin com porta, Sec-Fetch-Site, CSP, 413', async (t) => {
  const port = 18000 + Math.floor(Math.random() * 1000);
  const { token, host, request, gemName } = await startWeb(t, port);
  const login = await request({ p: `/?t=${token}` });
  assert.equal(login.status, 302);
  const cookie = login.headers['set-cookie'][0].split(';')[0];
  assert.match(cookie, new RegExp(`_${port}=`), 'cookie com a porta no nome');
  assert.equal((await request({ p: '/?t=abc' })).status, 403, 'token curto: 403');
  assert.equal((await request({ p: '/api/state', headers: { cookie, host: 'evil.com' } })).status, 403, 'Host');
  assert.equal((await request({ p: '/api/state' })).status, 403, 'sem auth');
  assert.equal((await request({ p: '/api/state', headers: { cookie } })).status, 200);
  assert.equal((await request({ p: '/api/state', headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403, 'Sec-Fetch-Site');
  const post = (headers, body = JSON.stringify({ to: gemName, body: 'oi' })) =>
    request({ method: 'POST', p: '/api/messages', headers: { 'content-type': 'application/json', ...headers }, body });
  assert.equal((await post({ cookie, origin: `http://${host.replace(/\d+$/, '3000')}` })).status, 403, 'Origin outra porta');
  assert.equal((await post({ cookie })).status, 403, 'sem Origin com cookie');
  const ok = await post({ cookie, origin: `http://${host}` });
  assert.ok([200, 201].includes(ok.status), `POST válido: ${ok.status} ${ok.text}`);
  assert.equal((await post({ authorization: `Bearer ${token}` })).status >= 400, false, 'Bearer sem Origin');
  const big = await post({ authorization: `Bearer ${token}` }, JSON.stringify({ to: gemName, body: 'x'.repeat(2 * 1024 * 1024 + 10) }));
  assert.equal(big.status, 413, `corpo grande: ${big.status}`);
  const page = await request({ p: '/', headers: { cookie } });
  assert.match(page.headers['content-security-policy'] ?? '', /frame-ancestors 'none'/);
  for (const [, attrs, inner] of page.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    assert.match(attrs, /src=/);
    assert.equal(inner.trim(), '');
  }
  const unknown = await post({ authorization: `Bearer ${token}` }, JSON.stringify({ to: 'gemni', body: 'x' }));
  assert.ok(unknown.status >= 400 && unknown.status < 500, `destinatário desconhecido: ${unknown.status}`);
});

test('21 re-registro do effective_name devolve o mesmo nome; base cria nova identidade', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  await reg(p1, 'claude-code');
  const first = await reg(p2, 'claude-code');
  assert.match(first.effective_name, /^claude-code-[a-z][a-z0-9]{3}$/);
  const again = await reg(p2, first.effective_name);
  assert.equal(again.effective_name, first.effective_name, `re-registro virou ${again.effective_name}`);
});

test('22 abertura com o banco ocupado: 6 processos sobem enquanto outro segura o lock 1 s', async (t) => {
  const { dbPath, clients } = env(t);
  const warm = new Client(dbPath); // cria o schema
  clients.push(warm);
  await warm.init();
  const locker = new DatabaseSync(dbPath);
  locker.exec('BEGIN IMMEDIATE');
  const started = [];
  for (let i = 0; i < 6; i++) {
    const c = new Client(dbPath);
    clients.push(c);
    started.push(c);
  }
  setTimeout(() => {
    locker.exec('COMMIT');
    locker.close();
  }, 1000);
  const results = await Promise.all(
    started.map(async (c, i) => {
      try {
        await c.init();
        const r = await c.call('register_agent', { name: `boot${i}` });
        return r.isError ? `boot${i}: ${r.text}` : null;
      } catch (err) {
        const ex = await Promise.race([c.exited, delay(100).then(() => null)]);
        return `boot${i}: ${ex ? `processo saiu (code ${ex.code})` : err.message.split('\n')[0]} ${c.stderr.split('\n').find((l) => /lock|busy/i.test(l)) ?? ''}`;
      }
    }),
  );
  assert.deepEqual(results.filter(Boolean), []);
});

// ---------- takeover, hops e esperas concorrentes ----------

test('23 takeover durante read_inbox(wait): o dono despejado não consome a mensagem do novo dono', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const p3 = await spawnC();
  const victim = await regName(p1, 'victim');
  const sender = await regName(p3, 'sender');
  const waiting = p1.call('read_inbox', { agent_name: victim, wait_seconds: 5 });
  await delay(300);
  assert.equal((await reg(p2, victim, { takeover: true })).effective_name, victim);
  assert.equal((await p3.call('send_message', { from: sender, to: victim, body: 'para o novo dono' })).isError, false);
  const r = await waiting;
  assert.equal(r.isError, true, `dono antigo deveria falhar: ${r.text}`);
  assert.equal(r.data.code, 'name_taken_over');
  const inbox = (await p2.call('read_inbox', { agent_name: victim })).data.messages.map((m) => m.body);
  assert.deepEqual(inbox, ['para o novo dono']);
});

test('24 humano responde pelo dashboard à mensagem do hop 20 → 201, hop_count 0, thread segue', async (t) => {
  const port = 19000 + Math.floor(Math.random() * 1000);
  const { token, request, seed, gemName } = await startWeb(t, port);
  const a1 = await regName(seed, 'a1');
  let last = (await seed.call('send_message', { from: a1, to: gemName, body: '0' })).data.sent_message;
  for (let hop = 1; hop <= 20; hop++) {
    const r = await seed.call('send_message', { from: hop % 2 ? gemName : a1, reply_to: last.id, body: `${hop}` });
    assert.equal(r.isError, false, `hop ${hop}: ${r.text}`);
    last = r.data.sent_message;
  }
  const res = await request({
    method: 'POST',
    p: '/api/messages',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ reply_to: last.id, body: 'intervenção humana' }),
  });
  assert.equal(res.status, 201, res.text);
  const human = JSON.parse(res.text).message;
  assert.equal(human.hop_count, 0);
  const next = await seed.call('send_message', { from: human.to, reply_to: human.id, body: 'seguindo' });
  assert.equal(next.isError, false, next.text);
  assert.equal(next.data.sent_message.hop_count, 1);
});

test('25 takeover não herda provider/role/workspace/capabilities do dono anterior', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const victim = await regName(p1, 'victim', { provider: 'claude-code', role: 'revisor', workspace: 'C:\\secret-proj', capabilities: ['shell'] });
  const again = await reg(p1, victim);
  assert.equal(again.agent.workspace, 'C:\\secret-proj', 're-registro no mesmo processo mantém o perfil');
  const took = await reg(p2, victim, { takeover: true });
  assert.deepEqual(took.agent, { name: victim, provider: 'other', role: '', workspace: '', capabilities: [] });
  const listed = (await p2.call('list_agents', {})).data.agents.find((a) => a.name === victim);
  assert.equal(listed.workspace, '');
});

test('26 duas esperas no mesmo nome: cancelar a 1ª mantém waiting até a 2ª terminar', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const w = await regName(c, 'w');
  const s = await regName(c, 's');
  c.call('read_inbox', { agent_name: w, wait_seconds: 10 }, { id: 'w1', timeoutMs: 30_000 }).catch(() => {});
  const second = c.call('read_inbox', { agent_name: w, wait_seconds: 10 }, { id: 'w2' });
  await delay(300);
  assert.equal(await statusOf(c, w), 'waiting');
  c.notify('notifications/cancelled', { requestId: 'w1' });
  c.forget('w1');
  await delay(300);
  assert.equal(await statusOf(c, w), 'waiting', 'a 2ª espera continua: status não pode voltar a online');
  await c.call('send_message', { from: s, to: w, body: 'chegou' });
  assert.deepEqual((await second).data.messages.map((m) => m.body), ['chegou']);
  await delay(100);
  assert.equal(await statusOf(c, w), 'online');
});

// ---------- ids inválidos, respostas trocadas e cancelamento ----------

test('27 reply_to 0/negativo recusado; duas esperas na mesma thread ficam cada uma com a sua resposta', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const na = await regName(a, 'a');
  const nb = await regName(b, 'b');
  await a.call('send_message', { from: na, to: nb, body: 'abre', thread_id: 'T' });
  for (const v of [0, -1]) assert.equal((await b.call('send_message', { from: nb, reply_to: v, body: 'x' })).isError, true, `reply_to ${v}`);
  const w1 = a.call('send_message', { from: na, to: nb, thread_id: 'T', body: 'pergunta 1', wait_for_reply: true, timeout_seconds: 4 });
  const w2 = a.call('send_message', { from: na, to: nb, thread_id: 'T', body: 'pergunta 2', wait_for_reply: true, timeout_seconds: 4 });
  await delay(400);
  const qs = (await b.call('read_inbox', { agent_name: nb })).data.messages;
  const q1 = qs.find((m) => m.body === 'pergunta 1');
  const q2 = qs.find((m) => m.body === 'pergunta 2');
  await b.call('send_message', { from: nb, reply_to: q2.id, body: 'resposta 2' });
  await delay(400);
  await b.call('send_message', { from: nb, reply_to: q1.id, body: 'resposta 1' });
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r1.data.reply?.body, 'resposta 1');
  assert.equal(r2.data.reply?.body, 'resposta 2');
});

test('28 cancelamento no mesmo pedaço do stdin que o read_inbox: mensagens continuam não lidas', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const rx = await regName(a, 'rx');
  const tx = await regName(b, 'tx');
  for (let i = 0; i < 3; i++) await b.call('send_message', { from: tx, to: rx, body: `m${i}` });
  a.raw(
    JSON.stringify({ jsonrpc: '2.0', id: 'c1', method: 'tools/call', params: { name: 'read_inbox', arguments: { agent_name: rx } } }) +
      '\n' +
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'c1' } }),
  );
  await delay(400);
  const answered = a.stray.some((m) => m.id === 'c1');
  const got = (await a.call('read_inbox', { agent_name: rx })).data.messages.map((m) => m.body);
  // ou a resposta saiu (cancel chegou tarde) ou as mensagens voltaram: nunca as duas coisas faltando
  assert.deepEqual(answered ? [] : got, answered ? [] : ['m0', 'm1', 'm2'], `respondeu=${answered}, depois=${JSON.stringify(got)}`);
});

// ---------- nome perdido por takeover e limites ----------

test('29 nome perdido por takeover não volta para o dono antigo quando quem assumiu sai e a linha dele é limpa', async (t) => {
  const { spawnC } = env(t);
  const a = await spawnC();
  const b = await spawnC();
  const c = await spawnC();
  const alice = await regName(a, 'alice');
  await reg(b, alice, { takeover: true });
  const carol = await regName(c, 'carol');
  await c.call('send_message', { from: carol, to: alice, body: 'segredo para o B' });
  assert.equal((await b.close()).code, 0);
  await spawnC(); // abre o banco e roda a retenção (apaga a linha do broker encerrado)
  const r = await a.call('read_inbox', { agent_name: alice });
  assert.equal(r.isError, true, `dono antigo leu: ${r.text}`);
  assert.equal(r.data.code, 'name_taken_over');
  assert.equal((await c.call('read_inbox', { agent_name: carol })).isError, false);
});

test('30 limites: thread_id inválido, cota de nomes por processo, JSON-RPC sem method', async (t) => {
  const { spawnC } = env(t);
  const c = await spawnC();
  const a1 = await regName(c, 'a1');
  const b1 = await regName(c, 'b1');
  assert.equal((await c.call('send_message', { from: a1, to: b1, body: 'x', thread_id: 'x'.repeat(5000) })).isError, true);
  // cota de nomes por processo: passado o limite, o nome mais ocioso da própria sessão é liberado
  let released = null;
  for (let i = 0; i < 200 && !released; i++) {
    const r = await c.call('register_agent', { name: `n${i}` });
    assert.equal(r.isError, false, r.text);
    released = r.data.released_name ?? null;
  }
  assert.ok(released, 'algum nome foi liberado ao passar da cota');
  assert.ok((await c.call('list_agents', {})).data.session_agents.length <= 64);
  c.raw('{"jsonrpc":"2.0","id":9001}');
  await delay(200);
  assert.ok(c.stray.some((m) => m.id === 9001 && m.error?.code === -32600));
});

test('31 processos abrindo juntos um banco da versão anterior migram sem cair', async (t) => {
  const { dbPath, clients } = env(t);
  const old = new DatabaseSync(dbPath);
  old.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE brokers (broker_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
    CREATE TABLE agents (name TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'other', role TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '', capabilities TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'online',
      broker_id TEXT REFERENCES brokers(broker_id) ON DELETE SET NULL, pid INTEGER, registered_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);`);
  old.exec('BEGIN IMMEDIATE');
  const started = Array.from({ length: 4 }, () => {
    const c = new Client(dbPath);
    clients.push(c);
    return c;
  });
  setTimeout(() => {
    old.exec('COMMIT');
    old.close();
  }, 500);
  const results = await Promise.all(
    started.map(async (c, i) => {
      try {
        await c.init();
        const r = await c.call('register_agent', { name: `m${i}` });
        return r.isError ? r.text : r.data.effective_name;
      } catch (err) {
        return `falhou: ${c.stderr.split('\n').find((l) => /duplicate|fatal/i.test(l)) ?? err.message.split('\n')[0]}`;
      }
    }),
  );
  results.forEach((r, i) => assert.match(r, new RegExp(`^m${i}-[a-z][a-z0-9]{3}$`)));
});

test('32 effective_name mantido no re-registro; reply_to e get_thread só para participantes; follow-up sem `to`', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const p3 = await spawnC();
  const alice = await regName(p1, 'alice');
  const alice2 = await regName(p2, 'alice');
  const alice3 = await regName(p3, 'alice');
  assert.notEqual(alice2, alice);
  assert.notEqual(alice3, alice2);
  assert.equal((await p2.close()).code, 0);
  assert.equal((await reg(p3, alice3)).effective_name, alice3, 'mantém o effective_name da sessão');

  const bob = await regName(p1, 'bob');
  const eve = await regName(p3, 'eve');
  const m = (await p1.call('send_message', { from: alice, to: bob, body: 'privada' })).data.sent_message;
  const spy = await p3.call('send_message', { from: eve, to: eve, reply_to: m.id, body: '.' });
  assert.equal(spy.data.code, 'not_participant');
  assert.equal((await p3.call('get_thread', { agent_name: eve, thread_id: m.thread_id })).data.code, 'not_participant');
  const follow = await p1.call('send_message', { from: alice, reply_to: m.id, body: 'mais' });
  assert.equal(follow.data.sent_message.to, bob);
  assert.equal((await p1.call('get_thread', { agent_name: bob, thread_id: m.thread_id })).data.messages.length, 2);
});

test('33 thread alheia: thread_id conhecido não abre a conversa; saída de outro agente mantém o effective_name', async (t) => {
  const { spawnC } = env(t);
  const p1 = await spawnC();
  const p2 = await spawnC();
  const p3 = await spawnC();
  const alice = await regName(p1, 'alice');
  const bob = await regName(p1, 'bob');
  const mallory = await regName(p3, 'mallory');
  await p1.call('send_message', { from: alice, to: bob, body: 'segredo', thread_id: 'revisao-auth' });
  const inject = await p3.call('send_message', { from: mallory, to: mallory, body: 'oi', thread_id: 'revisao-auth' });
  assert.equal(inject.data.code, 'not_participant');
  assert.equal((await p3.call('get_thread', { agent_name: mallory, thread_id: 'revisao-auth' })).data.code, 'not_participant');

  const alice2 = await regName(p2, 'alice');
  assert.equal((await p1.close()).code, 0); // o dono de alice sai
  const again = await reg(p2, alice2);
  assert.equal(again.effective_name, alice2, 'as respostas dos pares vão para o effective_name já registrado');
});
