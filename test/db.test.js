// Testes em processo: banco, identidade, entrega, limites e retenção (relógio injetado).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { AgentBusDB, BusError, CLIENT_BUDGET_CHARS, DEFAULT_HEARTBEAT_TTL_MS, LIMITS, MAX_HOPS, MAX_NAMES_PER_BROKER, MAX_NAMES_PER_OWNER, RATE_LIMIT_MAX, RESPONSE_BUDGET_CHARS, isBusyError } from '../src/db.js';
import { ON_LOST } from '../src/mcp-core.js';
import { readUnread } from '../src/notify.js';
import { BusSession } from '../src/tools.js';
import { delay, expireAll, makeBroker, makeClock, tempDir, until } from './helpers.js';

function setup(t, opts) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const conns = [];
  const spawnBroker = (o) => {
    const b = makeBroker(dbPath, clock, { ...opts, ...o });
    conns.push(b.db);
    return b;
  };
  const openDb = (o) => {
    const db = new AgentBusDB({ path: dbPath, now: clock.now, ...o });
    conns.push(db);
    return db;
  };
  t.after(() => {
    conns.forEach((db) => db.close());
    cleanup();
  });
  return { dbPath, clock, spawnBroker, openDb };
}

const busCode = (code) => (err) => {
  assert.equal(err.code, code, err.message);
  return true;
};

const regName = async (b, name, extra = {}) => (await b.session.call('register_agent', { name, ...extra })).effective_name;

test('register_agent: sufixo aleatório por conversa; re-registro do effective_name é idempotente', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const r1 = await a.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' });
  assert.match(r1.effective_name, /^claude-code-[a-z][a-z0-9]{3}$/);
  assert.equal(r1.renamed, true);
  assert.equal(r1.original_name, 'claude-code');

  const r2 = await a.session.call('register_agent', { name: r1.effective_name, role: 'revisor' });
  assert.equal(r2.effective_name, r1.effective_name);
  assert.equal(r2.renamed, false);
  assert.deepEqual(r2.session_agents, [r1.effective_name]);
  assert.equal(r2.agent.role, 'revisor');
  assert.equal(r2.agent.provider, 'claude-code', 'perfil anterior é mantido quando não informado');
});

test('register_agent: cada broker recebe sufixo próprio; takeover assume effective_name e invalida dono antigo', async (t) => {
  const { spawnBroker } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const r1 = await p1.session.call('register_agent', { name: 'claude-code' });
  const r2 = await p2.session.call('register_agent', { name: 'claude-code' });
  assert.notEqual(r1.effective_name, r2.effective_name);
  assert.equal(r2.renamed, true);
  assert.equal(r2.original_name, 'claude-code');

  const p3 = spawnBroker();
  const r3 = await p3.session.call('register_agent', { name: 'claude-code' });
  assert.notEqual(r3.effective_name, r1.effective_name);
  assert.notEqual(r3.effective_name, r2.effective_name);

  const tk = await p2.session.call('register_agent', { name: r1.effective_name, takeover: true });
  assert.equal(tk.effective_name, r1.effective_name);
  assert.equal(tk.took_over, true);

  await assert.rejects(p1.session.call('read_inbox', { agent_name: r1.effective_name }), busCode('name_taken_over'));
  assert.deepEqual(p1.session.sessionAgents(), [], 'nome removido do Set do processo antigo');
  await assert.rejects(p1.session.call('send_message', { from: r1.effective_name, to: r3.effective_name, body: 'x' }), busCode('not_registered'));
});

test('register_agent: dono vivo mas stale continua dono do nome (posse = isBrokerAlive)', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const n1 = await regName(p1, 'claude-code');
  clock.advance(20 * 60_000); // 20 min sem tool calls
  p1.heartbeat(); // mas o processo segue vivo
  const listed = p2.session.listAgents({});
  assert.equal(listed.agents.find((a) => a.name === n1).is_stale, true);
  const r = await p2.session.call('register_agent', { name: 'claude-code' });
  assert.notEqual(r.effective_name, n1);
  const still = await p1.session.call('read_inbox', { agent_name: n1 });
  assert.equal(still.agent, n1);
});

test('register_agent: dono com heartbeat vencido fica offline e permite takeover limpo', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const p1 = spawnBroker();
  const n1 = await regName(p1, 'gemini-cli');
  clock.advance(31_000); // sem heartbeat → morto
  const p2 = spawnBroker();
  assert.equal(p2.session.listAgents({}).agents.some((a) => a.name === n1), false, 'offline sem não lidas oculto por padrão');
  assert.equal(p2.session.listAgents({ include_offline: true }).agents.find((a) => a.name === n1).status, 'offline');
  const r = await p2.session.call('register_agent', { name: n1, takeover: true });
  assert.equal(r.effective_name, n1);
  assert.equal(r.renamed, false);
});

test('register_agent: valida e reserva nomes', async (t) => {
  const { spawnBroker } = setup(t);
  const { session } = spawnBroker();
  for (const bad of ['human', '*']) {
    await assert.rejects(session.call('register_agent', { name: bad }), busCode('reserved_name'), bad);
  }
  for (const bad of ['Human ', 'Claude', 'a b', '-x', '.x', 'x'.repeat(65), '', 'á']) {
    await assert.rejects(session.call('register_agent', { name: bad }), (e) => ['invalid_name'].includes(e.code), JSON.stringify(bad));
  }
  const ok = await session.call('register_agent', { name: 'x'.repeat(64) });
  assert.equal(ok.effective_name.length, 64);
});

test('register_agent: sufixo respeita o máximo de 64 caracteres', async (t) => {
  const { spawnBroker } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const long = 'a'.repeat(64);
  const r1 = await p1.session.call('register_agent', { name: long });
  const r2 = await p2.session.call('register_agent', { name: long });
  assert.match(r1.effective_name, new RegExp(`^${'a'.repeat(59)}-[a-z][a-z0-9]{3}$`));
  assert.match(r2.effective_name, new RegExp(`^${'a'.repeat(59)}-[a-z][a-z0-9]{3}$`));
  assert.notEqual(r1.effective_name, r2.effective_name);
});

test('from/agent_name são sempre obrigatórios e precisam estar no Set', async (t) => {
  const { spawnBroker } = setup(t);
  const desk = spawnBroker();
  const deskA = await regName(desk, 'claude-desktop-a');
  // só 1 nome registrado e mesmo assim não há implícito
  await assert.rejects(desk.session.call('read_inbox', {}), busCode('missing_identity'));
  await assert.rejects(desk.session.call('send_message', { to: deskA, body: 'x' }), busCode('missing_identity'));
  // nome de outro processo não pode ser usado
  const other = spawnBroker();
  const gem = await regName(other, 'gemini-cli');
  await assert.rejects(desk.session.call('read_inbox', { agent_name: gem }), busCode('not_registered'));
});

test('mesmo processo com dois nomes (estilo Claude Desktop): caixas isoladas', async (t) => {
  const { spawnBroker } = setup(t);
  const desk = spawnBroker();
  const da = await regName(desk, 'desk-a');
  const db = await regName(desk, 'desk-b');
  await desk.session.call('send_message', { from: da, to: db, body: 'para b' });
  const a = await desk.session.call('read_inbox', { agent_name: da });
  const b = await desk.session.call('read_inbox', { agent_name: db });
  assert.equal(a.count, 0);
  assert.equal(b.count, 1);
  assert.equal(b.messages[0].from, da);
});

test('send_message: destinatário desconhecido falha listando os conhecidos; offline e human são aceitos', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  await assert.rejects(a.session.call('send_message', { from: cc, to: 'gemni', body: 'oi' }), (e) => {
    assert.equal(e.code, 'unknown_recipient');
    assert.deepEqual(e.extra.known_agents, [cc, gem].sort());
    assert.ok(e.message.includes(gem));
    return true;
  });
  b.db.shutdownBroker(b.broker.broker_id); // gemini-cli fica offline
  const sent = await a.session.call('send_message', { from: cc, to: gem, body: 'te espero' });
  assert.equal(sent.sent_message.to, gem);
  const toHuman = await a.session.call('send_message', { from: cc, to: 'human', body: 'oi humano' });
  assert.equal(toHuman.sent_message.to, 'human');
  await assert.rejects(a.session.call('send_message', { from: cc, to: '*', body: 'todos' }), busCode('broadcast_unsupported'));
});

test('envio e leitura 1:1: envelope, read_at, reply_hint, since_id', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code', { provider: 'claude-code' });
  const gem = await regName(b, 'gemini-cli', { provider: 'gemini-cli' });
  const { sent_message: sent } = await a.session.call('send_message', {
    from: cc,
    to: gem,
    subject: 'revisão',
    body: '<b>conteúdo</b>',
    files: ['src/a.js'],
  });
  // recibo: só o que o remetente não sabe; nada do que ele acabou de escrever volta
  assert.deepEqual(Object.keys(sent), ['id', 'thread_id', 'from', 'to', 'kind', 'hop_count', 'created_at']);
  assert.equal(sent.kind, 'request');

  const inbox = await b.session.call('read_inbox', { agent_name: gem });
  assert.equal(inbox.count, 1);
  const m = inbox.messages[0];
  assert.deepEqual(Object.keys(m), [
    'id', 'thread_id', 'reply_to', 'from', 'from_owner', 'to', 'provider', 'via', 'kind', 'subject', 'files', 'hop_count', 'created_at', 'read_at', 'body', 'reply_hint',
  ]);
  assert.equal(m.provider, 'claude-code');
  assert.equal(m.via, 'mcp');
  assert.deepEqual(m.files, ['src/a.js']);
  assert.equal(m.body, '<b>conteúdo</b>');
  assert.ok(m.read_at);
  assert.deepEqual(m.reply_hint, { reply_to: sent.id, to: cc, thread_id: sent.thread_id });

  assert.equal((await b.session.call('read_inbox', { agent_name: gem })).count, 0, 'já lida');
  const rec = await b.session.call('read_inbox', { agent_name: gem, unread_only: false, since_id: 0 });
  assert.equal(rec.count, 1, 'recuperação com since_id traz as lidas');
  assert.equal((await b.session.call('read_inbox', { agent_name: gem, unread_only: false, since_id: sent.id })).count, 0);

  await a.session.call('send_message', { from: cc, to: gem, body: 'segunda' });
  const peek = await b.session.call('read_inbox', { agent_name: gem, mark_as_read: false });
  assert.equal(peek.messages[0].read_at, null);
  assert.equal((await b.session.call('read_inbox', { agent_name: gem })).count, 1, 'mark_as_read=false não marcou');
});

test('reply_to herda to e thread_id, kind=response e incrementa hop', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const { sent_message: q } = await a.session.call('send_message', { from: cc, to: gem, body: 'pergunta' });
  const { sent_message: r } = await b.session.call('send_message', { from: gem, reply_to: q.id, body: 'resposta', thread_id: 'ignorada' });
  assert.equal(r.to, cc);
  assert.equal(r.thread_id, q.thread_id);
  assert.equal(r.kind, 'response');
  assert.equal(r.hop_count, 1);
  assert.equal(r.reply_to, q.id);
  await assert.rejects(b.session.call('send_message', { from: gem, reply_to: 999_999, body: 'x' }), busCode('reply_to_not_found'));
  await assert.rejects(b.session.call('send_message', { from: gem, body: 'sem destino' }), busCode('missing_to'));
});

test('wait_for_reply: casa por reply_to e ignora terceiro na mesma thread', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const c = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const thr = await regName(c, 'terceiro');
  const waiting = a.session.call('send_message', { from: cc, to: gem, body: 'pergunta', thread_id: 'th-1', wait_for_reply: true, timeout_seconds: 5 });
  await delay(50);
  // pelo MCP, quem não participa nem entra na thread; o humano entra
  await assert.rejects(c.session.call('send_message', { from: thr, to: cc, body: 'x', thread_id: 'th-1' }), busCode('not_participant'));
  await a.db.sendMessage({ from: 'human', to: cc, body: 'intromissão', threadId: 'th-1', via: 'dashboard' });
  await delay(50);
  const inbox = await b.session.call('read_inbox', { agent_name: gem });
  await b.session.call('send_message', { from: gem, reply_to: inbox.messages[0].id, body: 'a resposta' });
  const res = await waiting;
  assert.equal(res.reply.body, 'a resposta');
  assert.equal(res.reply.from, gem);
  const rest = await a.session.call('read_inbox', { agent_name: cc });
  assert.deepEqual(rest.messages.map((m) => m.body), ['intromissão'], 'a do terceiro continua não lida');
});

test('wait_for_reply: aceita resposta na mesma thread sem reply_to (prioridade 2)', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const waiting = a.session.call('send_message', { from: cc, to: gem, body: 'q', wait_for_reply: true, timeout_seconds: 5 });
  await delay(50);
  const [m] = (await b.session.call('read_inbox', { agent_name: gem })).messages;
  await b.session.call('send_message', { from: gem, to: cc, thread_id: m.thread_id, body: 'mesma thread' });
  assert.equal((await waiting).reply.body, 'mesma thread');
});

test('wait_for_reply: timeout com hint quando a resposta cai em outra thread', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const waiting = a.session.call('send_message', { from: cc, to: gem, body: 'q', wait_for_reply: true, timeout_seconds: 1 });
  await delay(50);
  await b.session.call('send_message', { from: gem, to: cc, body: 'respondi sem reply_to' });
  const res = await waiting;
  assert.equal(res.reply, null);
  assert.equal(res.timed_out, true);
  assert.match(res.hint, /read_inbox/);
  const inbox = await a.session.call('read_inbox', { agent_name: cc });
  assert.equal(inbox.count, 1, 'não foi sequestrada pelo wait');
});

test('claim atômico: duas conexões e chamadas paralelas não entregam em dobro', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  for (let i = 0; i < 5; i++) await a.session.call('send_message', { from: cc, to: gem, body: `m${i}` });
  const [x, y] = await Promise.all([
    b.session.call('read_inbox', { agent_name: gem, limit: 3 }),
    b.session.call('read_inbox', { agent_name: gem, limit: 3 }),
  ]);
  const ids = [...x.messages, ...y.messages].map((m) => m.id);
  assert.equal(ids.length, 5);
  assert.equal(new Set(ids).size, 5);

  // mesmo claim por duas conexões diferentes
  await a.session.call('send_message', { from: cc, to: gem, body: 'disputada' });
  const other = openDb();
  const filters = { toAgent: gem };
  const first = await b.db.withTransactionAsync(() => b.db.claimInboxTx(filters, 10));
  const second = await other.withTransactionAsync(() => other.claimInboxTx(filters, 10));
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
});

test(`rate limit por par: ${RATE_LIMIT_MAX} em 5 min, a seguinte falha; dashboard isento`, async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  for (let i = 0; i < RATE_LIMIT_MAX; i++) await a.session.call('send_message', { from: cc, to: gem, body: `m${i}` });
  await assert.rejects(a.session.call('send_message', { from: cc, to: gem, body: 'demais' }), busCode('rate_limited'));
  // outro par não é afetado
  await b.session.call('send_message', { from: gem, to: cc, body: 'volta' });
  // dashboard (human) isento
  for (let i = 0; i < RATE_LIMIT_MAX + 2; i++) await a.db.sendMessage({ from: 'human', to: gem, body: `h${i}`, via: 'dashboard', provider: 'human' });
  clock.advance(5 * 60_000 + 1);
  await a.session.call('send_message', { from: cc, to: gem, body: 'janela passou' });
});

test(`MAX_HOPS = ${MAX_HOPS}: a resposta de hop ${MAX_HOPS + 1} falha`, async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const a1 = await regName(a, 'a1');
  const b1 = await regName(b, 'b1');
  let last = (await a.session.call('send_message', { from: a1, to: b1, body: 'hop 0' })).sent_message;
  for (let hop = 1; hop <= MAX_HOPS; hop++) {
    clock.advance(60_000); // fora da janela do rate limit
    const who = hop % 2 === 1 ? { s: b.session, from: b1 } : { s: a.session, from: a1 };
    last = (await who.s.call('send_message', { from: who.from, reply_to: last.id, body: `hop ${hop}` })).sent_message;
    assert.equal(last.hop_count, hop);
  }
  clock.advance(60_000);
  await assert.rejects(b.session.call('send_message', { from: b1, reply_to: last.id, body: 'hop 21' }), busCode('max_hops'));
});

test('retenção: apaga mensagens (inclusive não lidas), brokers > 1 dia e agentes mortos', async (t) => {
  const { spawnBroker, clock, openDb } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const velho = await regName(a, 'velho');
  const dest = await regName(b, 'dest');
  await a.session.call('send_message', { from: velho, to: dest, body: 'antiga e não lida' });
  a.db.shutdownBroker(a.broker.broker_id);
  clock.advance(15 * 86_400_000);
  b.heartbeat();
  await b.session.call('send_message', { from: dest, to: velho, body: 'recente' });
  const fresh = openDb({ retentionDays: 14 });
  await expireAll(fresh);
  const bodies = fresh.recentMessages().map((m) => m.body);
  assert.deepEqual(bodies, ['recente']);
  assert.equal(fresh.getAgent(velho), undefined, 'agente offline antigo apagado');
  assert.ok(fresh.getAgent(dest), 'agente com broker vivo fica');
  assert.equal(fresh.getBroker(a.broker.broker_id), undefined, 'broker antigo apagado');
  assert.ok(fresh.getBroker(b.broker.broker_id));
});

test('retenção 0 desativa a limpeza de mensagens', async (t) => {
  const { spawnBroker, clock, openDb } = setup(t);
  const a = spawnBroker();
  const x1 = await regName(a, 'x1');
  await a.session.call('send_message', { from: x1, to: x1, body: 'fica' });
  clock.advance(400 * 86_400_000);
  const fresh = openDb({ retentionDays: 0 });
  await expireAll(fresh);
  assert.equal(fresh.recentMessages().length, 1);
});

test('retenção é do banco: vale a do último que a definiu, também para quem já estava aberto; valor ilegível não apaga nada', async (t) => {
  const { spawnBroker, clock, openDb } = setup(t);
  const a = spawnBroker();
  const x1 = await regName(a, 'x1');
  const bodies = async (db) => {
    await expireAll(db);
    return db.recentMessages().map((m) => m.body);
  };
  assert.equal(a.db.storedRetentionDays(), 14, 'padrão');
  const first = openDb({ retentionDays: 14 });
  openDb({ retentionDays: 0 });
  await a.session.call('send_message', { from: x1, to: x1, body: 'fica' });
  clock.advance(20 * 86_400_000);
  assert.deepEqual(await bodies(openDb()), ['fica'], 'outro processo, sem informar');
  assert.deepEqual(await bodies(first), ['fica'], 'o que abriu antes, com 14');
  a.db.db.exec("UPDATE settings SET value = 'lixo' WHERE key = 'retention_days'");
  assert.deepEqual(await bodies(openDb()), ['fica'], 'valor ilegível');
  openDb({ retentionDays: 30 });
  assert.deepEqual(await bodies(first), ['fica']);
  clock.advance(11 * 86_400_000);
  assert.deepEqual(await bodies(first), [], 'a retenção gravada também apaga');
});

test('reply_hint de mensagem própria aponta para o destinatário original, como a herança do reply_to', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(b, 'bob');
  const q = (await a.session.call('send_message', { from: alice, to: bob, body: 'q' })).sent_message;
  const hints = async (s, name) => (await s.session.call('get_thread', { agent_name: name, thread_id: q.thread_id })).messages.map((m) => m.reply_hint);
  assert.deepEqual(await hints(a, alice), [{ reply_to: q.id, to: bob, thread_id: q.thread_id }]);
  assert.deepEqual(await hints(b, bob), [{ reply_to: q.id, to: alice, thread_id: q.thread_id }]);
  const [hint] = await hints(a, alice);
  const more = await a.session.call('send_message', { from: alice, body: 'complemento', ...hint });
  assert.equal(more.sent_message.to, bob);
  const inbox = await b.session.call('read_inbox', { agent_name: bob });
  assert.deepEqual(inbox.messages.map((m) => [m.body, m.reply_hint.to]), [['q', alice], ['complemento', alice]]);
});

test('list_agents é somente leitura: offline calculado sem gravar', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const sumido = await regName(a, 'sumido');
  const vivo = await regName(b, 'vivo');
  clock.advance(31_000);
  b.heartbeat();
  const before = b.db.db.prepare('SELECT total_changes() AS n').get().n;
  const list = b.session.listAgents({ include_offline: true });
  const after = b.db.db.prepare('SELECT total_changes() AS n').get().n;
  assert.equal(after, before, 'nenhuma escrita');
  assert.equal(list.agents.find((x) => x.name === sumido).status, 'offline');
  assert.equal(list.agents.find((x) => x.name === vivo).status, 'online');
  assert.equal(b.db.getAgent(sumido).status, 'online', 'status gravado não mudou');
  await b.session.call('read_inbox', { agent_name: vivo }); // tool call atualiza last_seen_at
  const notStale = b.session.listAgents({ include_stale: false, stale_after_seconds: 10 });
  assert.deepEqual(notStale.agents.map((x) => x.name), [vivo]);
});

test('read_inbox com espera: chega durante a espera; status waiting e depois online', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const waiting = b.session.call('read_inbox', { agent_name: gem, wait_seconds: 5 });
  await delay(60);
  assert.equal(a.session.listAgents({}).agents.find((x) => x.name === gem).status, 'waiting');
  await a.session.call('send_message', { from: cc, to: gem, body: 'chegou' });
  const res = await waiting;
  assert.equal(res.count, 1);
  assert.equal(res.messages[0].body, 'chegou');
  assert.equal(a.session.listAgents({}).agents.find((x) => x.name === gem).status, 'online');
});

test('read_inbox com espera: timeout devolve timed_out e emite progresso', async (t) => {
  const { spawnBroker } = setup(t);
  const b = spawnBroker();
  const gem = await regName(b, 'gemini-cli');
  const progress = [];
  const res = await b.session.call('read_inbox', { agent_name: gem, wait_seconds: 1 }, { progress: (p, total) => progress.push([p, total]) });
  assert.equal(res.timed_out, true);
  assert.equal(res.count, 0);
  assert.ok(progress.length >= 3, `progresso emitido (${progress.length})`);
});

test('cancelamento no meio da espera: mensagem que chega depois continua não lida', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const cc = await regName(a, 'claude-code');
  const gem = await regName(b, 'gemini-cli');
  const ctl = new AbortController();
  const waiting = b.session.call('read_inbox', { agent_name: gem, wait_seconds: 5 }, { signal: ctl.signal });
  await delay(40);
  ctl.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await a.session.call('send_message', { from: cc, to: gem, body: 'depois do cancel' });
  await delay(60);
  const peek = await b.session.call('read_inbox', { agent_name: gem, mark_as_read: false });
  assert.equal(peek.count, 1);
  assert.equal(peek.messages[0].read_at, null);
  assert.equal(a.session.listAgents({}).agents.find((x) => x.name === gem).status, 'online', 'status restaurado após cancel');
});

test('withTransactionAsync: espera o lock de outro processo sem congelar o event loop', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  await a.session.call('register_agent', { name: 'claude-code' });
  a.db.db.exec('BEGIN IMMEDIATE'); // "outro processo" segurando o lock
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 10);
  const pending = b.session.call('register_agent', { name: 'gemini-cli' });
  await delay(400);
  a.db.db.exec('COMMIT');
  const r = await pending;
  clearInterval(ticker);
  assert.match(r.effective_name, /^gemini-cli-[a-z][a-z0-9]{3}$/);
  assert.ok(ticks >= 20, `event loop seguiu rodando durante a espera (${ticks} ticks)`);
});

// ---------- regressões: posse do nome, hops, perfil, esperas ----------

const statusIn = (session, name) => session.listAgents({ include_offline: true }).agents.find((a) => a.name === name);

test('quem esperou a trava do banco pede a vez uma vez só, mesmo que a trava volte', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const { db, session } = spawnBroker();
  const other = openDb().db;
  const turn = t.mock.method(session, 'turn');
  const exec = t.mock.method(db.db, 'exec');
  const tries = () => exec.mock.calls.filter((c) => c.arguments[0] === 'BEGIN IMMEDIATE').length;
  const registerWhileLocked = async (name) => {
    other.exec('BEGIN IMMEDIATE');
    const first = tries();
    const registered = session.call('register_agent', { name });
    await until(() => tries() >= first + 3);
    assert.equal(turn.mock.callCount(), 0, 'as tentativas não gastam a vez da chave');
    other.exec('ROLLBACK');
    return registered;
  };
  turn.mock.mockImplementationOnce(async () => {
    other.exec('BEGIN IMMEDIATE');
    setTimeout(() => other.exec('ROLLBACK'), 100);
    return true;
  });
  await registerWhileLocked('x');
  assert.equal(turn.mock.callCount(), 1);

  turn.mock.resetCalls();
  turn.mock.mockImplementation(async () => false); // a fila da chave está cheia
  await assert.rejects(registerWhileLocked('y'), { code: 'busy', message: /Servidor ocupado/ });
});

test('dono despejado durante read_inbox(wait) não rouba a mensagem do novo dono', async (t) => {
  const { spawnBroker } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const p3 = spawnBroker();
  const victim = await regName(p1, 'victim');
  const sender = await regName(p3, 'sender');
  const waiting = p1.session.call('read_inbox', { agent_name: victim, wait_seconds: 3 });
  await delay(40);
  await p2.session.call('register_agent', { name: victim, takeover: true });
  await p3.session.call('send_message', { from: sender, to: victim, body: 'para o novo dono' });
  await assert.rejects(waiting, busCode('name_taken_over'));
  const inbox = await p2.session.call('read_inbox', { agent_name: victim });
  assert.deepEqual(inbox.messages.map((m) => m.body), ['para o novo dono']);
});

test('posse conferida dentro da transação do envio (takeover entre conferir e gravar)', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const victim = await regName(p1, 'victim');
  const dest = await regName(p2, 'dest');
  const locker = openDb();
  locker.db.exec('BEGIN IMMEDIATE');
  // resolveSelf passa (o nome ainda é do p1) e o envio fica esperando o lock...
  const sending = p1.session.call('send_message', { from: victim, to: dest, body: 'não deveria sair' });
  await delay(30);
  // ...enquanto outro processo assume o nome e libera o lock
  locker.db.prepare('UPDATE agents SET broker_id = ? WHERE name = ?').run(p2.broker.broker_id, victim);
  locker.db.exec('COMMIT');
  await assert.rejects(sending, busCode('name_taken_over'));
  assert.equal(p1.db.countMessages(), 0, 'nada foi gravado em nome de quem perdeu o nome');
  assert.deepEqual(p1.session.sessionAgents(), [], 'nome removido da sessão');
});

test('wait_for_reply aborta com name_taken_over e a resposta fica para o novo dono', async (t) => {
  const { spawnBroker } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const p3 = spawnBroker();
  const victim = await regName(p1, 'victim');
  const peer = await regName(p3, 'peer');
  const waiting = p1.session.call('send_message', { from: victim, to: peer, body: 'q', wait_for_reply: true, timeout_seconds: 3 });
  await delay(40);
  await p2.session.call('register_agent', { name: victim, takeover: true });
  const q = (await p3.session.call('read_inbox', { agent_name: peer })).messages[0];
  await p3.session.call('send_message', { from: peer, reply_to: q.id, body: 'r' });
  // a pergunta já saiu: a espera falha, mas o sent_message volta (sem ele o modelo reenviaria)
  const res = await waiting;
  assert.equal(res.wait_error.code, 'name_taken_over');
  assert.equal(res.sent_message.id, q.id);
  assert.deepEqual((await p2.session.call('read_inbox', { agent_name: victim })).messages.map((m) => m.body), ['r']);
});

test('humano (dashboard) responde no hop 20; a cadeia recomeça do zero', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const a1 = await regName(a, 'a1');
  const b1 = await regName(a, 'b1');
  let last = (await a.session.call('send_message', { from: a1, to: b1, body: '0' })).sent_message;
  for (let hop = 1; hop <= MAX_HOPS; hop++) {
    last = (await a.session.call('send_message', { from: hop % 2 ? b1 : a1, reply_to: last.id, body: `${hop}` })).sent_message;
  }
  assert.equal(last.hop_count, MAX_HOPS);
  const human = await a.db.sendMessage({ from: 'human', replyTo: last.id, body: 'parem e façam X', via: 'dashboard', provider: 'human' });
  assert.equal(human.hop_count, 0);
  assert.equal(human.to_agent, last.from);
  const next = await a.session.call('send_message', { from: last.from, reply_to: human.id, body: 'ok' });
  assert.equal(next.sent_message.hop_count, 1);
});

test('novo dono (takeover ou reuso após morte) não herda o perfil do anterior', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const profile = { provider: 'claude-code', role: 'revisor', workspace: 'C:\\secret-proj', capabilities: ['shell'] };
  const victim = await regName(p1, 'victim', profile);
  const took = await p2.session.call('register_agent', { name: victim, takeover: true });
  assert.deepEqual(took.agent, { name: victim, provider: 'other', role: '', workspace: '', capabilities: [] });

  const dono = await regName(p2, 'dono', profile);
  clock.advance(31_000); // o broker do p2 morre por TTL
  const p3 = spawnBroker();
  const reused = await p3.session.call('register_agent', { name: dono, takeover: true });
  assert.equal(reused.renamed, false);
  assert.deepEqual(reused.agent, { name: dono, provider: 'other', role: '', workspace: '', capabilities: [] });
});

test('duas esperas no mesmo nome; cancelar a 1ª mantém waiting até a 2ª terminar', async (t) => {
  const { spawnBroker } = setup(t);
  const b = spawnBroker();
  const wName = await regName(b, 'w');
  const c1 = new AbortController();
  const c2 = new AbortController();
  const w1 = b.session.call('read_inbox', { agent_name: wName, wait_seconds: 5 }, { signal: c1.signal });
  const w2 = b.session.call('read_inbox', { agent_name: wName, wait_seconds: 5 }, { signal: c2.signal });
  await delay(50);
  assert.equal(statusIn(b.session, wName).status, 'waiting');
  c1.abort();
  await assert.rejects(w1, { name: 'AbortError' });
  assert.equal(statusIn(b.session, wName).status, 'waiting', 'a 2ª espera continua');
  c2.abort();
  await assert.rejects(w2, { name: 'AbortError' });
  assert.equal(statusIn(b.session, wName).status, 'online');
  assert.equal(b.session.waiters.size, 0, 'contador não vaza');
});

test('cancelar enquanto o banco está travado não espera 5 s para marcar waiting', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const b = spawnBroker();
  const wName = await regName(b, 'w');
  const locker = openDb();
  locker.db.exec('BEGIN IMMEDIATE');
  const ctl = new AbortController();
  const t0 = Date.now();
  const w = b.session.call('read_inbox', { agent_name: wName, wait_seconds: 5, mark_as_read: false }, { signal: ctl.signal });
  await delay(50);
  ctl.abort();
  await assert.rejects(w, { name: 'AbortError' });
  assert.ok(Date.now() - t0 < 1000, `cancelou em ${Date.now() - t0} ms`);
  locker.db.exec('COMMIT');
  assert.equal(b.session.waiters.size, 0);
});

test('setAgentStatusTx não ressuscita agente marcado offline pelo shutdown', async (t) => {
  const { spawnBroker } = setup(t);
  const b = spawnBroker();
  const wName = await regName(b, 'w');
  b.db.shutdownBroker(b.broker.broker_id);
  const changed = await b.db.withTransactionAsync(() => b.db.setAgentStatusTx(wName, b.broker.broker_id, 'online'));
  assert.equal(changed, 0);
  assert.equal(b.db.getAgent(wName).status, 'offline');
});

test('heartbeat com o banco travado volta na hora, sem esperar o busy_timeout', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const b = spawnBroker();
  const locker = openDb();
  locker.db.exec('BEGIN IMMEDIATE');
  const t0 = performance.now();
  const ok = b.heartbeat();
  const ms = performance.now() - t0;
  locker.db.exec('COMMIT');
  assert.equal(ok, false);
  assert.ok(ms < 50, `heartbeat levou ${ms.toFixed(0)} ms`);
  assert.equal(b.heartbeat(), true, 'busy_timeout restaurado e próximo tick grava');
});

test('pid inválido nunca conta como vivo', async (t) => {
  const { spawnBroker } = setup(t);
  const b = spawnBroker();
  const now = b.db.now();
  for (const pid of [0, -1, 1.5, null]) {
    assert.equal(b.db.isBrokerAlive({ broker_id: 'x', pid, heartbeat_at: now }, 'eu', now), false, `pid ${pid}`);
  }
  assert.equal(b.db.isBrokerAlive({ broker_id: 'x', pid: process.pid, heartbeat_at: now }, 'eu', now), true);
});

test('unread_only=false + mark_as_read devolve o read_at real; leitura sem marcar atualiza last_seen', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  await a.session.call('send_message', { from: tx, to: rx, body: 'x' });
  const r = await a.session.call('read_inbox', { agent_name: rx, unread_only: false });
  assert.equal(r.messages[0].read_at, a.db.getMessage(r.messages[0].id).read_at);
  assert.notEqual(r.messages[0].read_at, null);

  await a.session.call('send_message', { from: tx, to: rx, body: 'y' });
  clock.advance(120_000);
  const peek = await a.session.call('read_inbox', { agent_name: rx, mark_as_read: false });
  assert.equal(peek.count, 1);
  assert.equal(statusIn(a.session, rx).seconds_since_seen, 0, 'peek com mensagens também conta como atividade');
});

test('limites de tamanho: body, files e capabilities', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  await assert.rejects(a.session.call('send_message', { from: tx, to: rx, body: 'x'.repeat(LIMITS.body + 1) }), busCode('too_large'));
  await assert.rejects(
    a.session.call('send_message', { from: tx, to: rx, body: 'x', files: Array.from({ length: LIMITS.files + 1 }, () => 'f') }),
    busCode('too_large'),
  );
  await assert.rejects(
    a.session.call('register_agent', { name: 'cap', capabilities: Array.from({ length: LIMITS.capabilities + 1 }, () => 'c') }),
    busCode('too_large'),
  );
  assert.equal((await a.session.call('send_message', { from: tx, to: rx, body: 'x'.repeat(LIMITS.body) })).sent_message.to, rx);
});

// ---------- regressões: ids inválidos, retenção, tamanho, cancelamento ----------

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid; // processo que já terminou

test('reply_to 0/negativo e since_id negativo são recusados (não viram a mensagem #1)', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const na = await regName(a, 'a');
  const nb = await regName(a, 'b');
  const nc = await regName(a, 'c');
  await a.session.call('send_message', { from: na, to: nc, body: 'privada' });
  for (const v of [0, -1, -999, '0', 1.5]) {
    await assert.rejects(a.session.call('send_message', { from: nb, reply_to: v, body: 'x' }), busCode('invalid_argument'), `reply_to ${v}`);
  }
  await assert.rejects(a.session.call('read_inbox', { agent_name: nc, since_id: -50, unread_only: false }), busCode('invalid_argument'));
  assert.equal((await a.session.call('read_inbox', { agent_name: nc, since_id: 0, unread_only: false })).count, 1, 'since_id 0 continua valendo');
  assert.equal((await a.session.call('read_inbox', { agent_name: na })).count, 0, 'nada caiu no a');
});

test('retenção não apaga broker vivo; broker apagado se recria e reata os nomes', async (t) => {
  const { spawnBroker, openDb, clock } = setup(t);
  const live = spawnBroker();
  const dead = spawnBroker({ pid: deadPid() });
  const x = await regName(live, 'x');
  const morto = await regName(dead, 'morto');
  clock.advance(2 * 86_400_000); // "notebook suspenso" 2 dias; outro processo abre e roda a retenção
  await expireAll(openDb());
  assert.ok(live.db.getBroker(live.broker.broker_id), 'pid vivo: linha mantida');
  assert.equal(live.db.getBroker(dead.broker.broker_id), undefined, 'pid morto: linha apagada');

  // agora a linha do broker vivo some mesmo (ex.: retenção de 30 dias ou versão antiga)
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(live.broker.broker_id);
  assert.equal(live.db.getAgent(x).broker_id, null);
  const sent = await live.session.call('send_message', { from: x, to: morto, body: 'voltei' });
  assert.equal(sent.sent_message.from, x, 'o nome continua da sessão e é reatado na transação');
  assert.equal(live.db.getAgent(x).broker_id, live.broker.broker_id);
  const novo = await regName(live, 'novo');
  assert.match(novo, /^novo-[a-z][a-z0-9]{3}$/, 'sem erro de FK');

  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(live.broker.broker_id);
  assert.equal(live.heartbeat(), 'revived');
  await delay(30);
  assert.ok(live.db.getBroker(live.broker.broker_id));

  clock.advance(20 * 86_400_000);
  await expireAll(openDb());
  assert.ok(live.db.getAgent(x), 'nome de sessão aberta não vence, mesmo parada');
  assert.deepEqual([novo, x].map((n) => live.db.getAgent(n).broker_id), [live.broker.broker_id, live.broker.broker_id], 'heartbeat reata os nomes');
});

test('duas esperas na mesma thread recebem cada uma a sua resposta; terceiro não responde no lugar do destinatário', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const c = spawnBroker();
  const na = await regName(a, 'a');
  const nb = await regName(b, 'b');
  const nc = await regName(c, 'c');
  const w1 = a.session.call('send_message', { from: na, to: nb, thread_id: 'T', body: 'pergunta 1', wait_for_reply: true, timeout_seconds: 3 });
  const w2 = a.session.call('send_message', { from: na, to: nb, thread_id: 'T', body: 'pergunta 2', wait_for_reply: true, timeout_seconds: 3 });
  await delay(40);
  const qs = (await b.session.call('read_inbox', { agent_name: nb })).messages;
  const q2 = qs.find((m) => m.body === 'pergunta 2');
  const q1 = qs.find((m) => m.body === 'pergunta 1');
  // terceiro não pode usar reply_to numa mensagem da qual não participa
  await assert.rejects(c.session.call('send_message', { from: nc, reply_to: q1.id, body: 'intrometido' }), busCode('not_participant'));
  await b.session.call('send_message', { from: nb, reply_to: q2.id, body: 'resposta 2' });
  await delay(40);
  await b.session.call('send_message', { from: nb, reply_to: q1.id, body: 'resposta 1' });
  const [r1, r2] = await Promise.all([w1, w2]);
  assert.equal(r2.reply.body, 'resposta 2');
  assert.equal(r1.reply.body, 'resposta 1');
  assert.deepEqual((await a.session.call('read_inbox', { agent_name: na })).messages.map((m) => m.body), []);
});

test('respostas grandes param no orçamento de tamanho e o resto vem na próxima chamada', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  const big = '\u0001'.repeat(LIMITS.body); // vira \\u0001 no JSON: 6× o tamanho
  const n = Math.ceil(RESPONSE_BUDGET_CHARS / LIMITS.body) + 2;
  let thread;
  for (let i = 0; i < n; i++) {
    const r = await a.session.call('send_message', { from: tx, to: rx, body: big, ...(thread ? { thread_id: thread } : {}) });
    thread = r.sent_message.thread_id;
  }
  const ids = [];
  for (let i = 1; i <= n; i++) {
    // cada mensagem passa sozinha do que cabe na saída de um cliente: vem uma por vez, sem marcar as outras como lidas
    const r = await a.session.call('read_inbox', { agent_name: rx, limit: 100 });
    assert.equal(r.count, 1);
    assert.equal(r.truncated_by_size, i < n ? true : undefined);
    ids.push(r.messages[0].id);
  }
  assert.equal(new Set(ids).size, n, 'todas entregues, sem duplicata');
  const th = await a.session.call('get_thread', { agent_name: rx, thread_id: thread, limit: 200 });
  assert.equal(th.truncated_by_size, true);
  assert.equal(th.messages.at(-1).id, Math.max(...ids), 'get_thread mantém as mais recentes');
  assert.ok(JSON.stringify(th).length < 1.5 * RESPONSE_BUDGET_CHARS, 'conta o texto como ele vai no JSON');
});

test('o orçamento de uma leitura conta o texto como ele vai no JSON', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const [tx, rx] = [await regName(a, 'tx'), await regName(a, 'rx')];
  for (let i = 0; i < 4; i++) await a.session.call('send_message', { from: tx, to: rx, body: '\u0001'.repeat(CLIENT_BUDGET_CHARS / 8) }); // 6× maior no JSON
  assert.equal((await a.session.call('read_inbox', { agent_name: rx })).count, 1);
});

test('NUL no texto é recusado (quebraria a medida de tamanho e a prévia do SQLite)', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  for (const extra of [{ body: 'a\u0000b' }, { body: 'ok', subject: '\u0000' }, { body: 'ok', files: ['x\u0000'] }]) {
    await assert.rejects(a.session.call('send_message', { from: tx, to: rx, ...extra }), busCode('invalid_argument'));
  }
});

test('cancelamento que chega depois do claim devolve as mensagens a não lidas', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  for (let i = 0; i < 3; i++) await a.session.call('send_message', { from: tx, to: rx, body: `m${i}` });
  const ctl = new AbortController();
  const p = a.session.call('read_inbox', { agent_name: rx }, { signal: ctl.signal }); // claim já commitado aqui (síncrono)
  ctl.abort();
  await assert.rejects(p, { name: 'AbortError' });
  const again = await a.session.call('read_inbox', { agent_name: rx });
  assert.deepEqual(again.messages.map((m) => m.body), ['m0', 'm1', 'm2']);
});

test('resposta de wait_for_reply que não chegou ao cliente volta à caixa', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const [tx, rx] = [await regName(a, 'tx'), await regName(a, 'rx')];
  const asking = a.session.call('send_message', { from: tx, to: rx, body: 'pergunta', wait_for_reply: true, timeout_seconds: 10 });
  const { messages: [question] } = await a.session.call('read_inbox', { agent_name: rx, wait_seconds: 5 });
  const { sent_message: answer } = await a.session.call('send_message', { from: rx, reply_to: question.id, body: 'resposta' });
  const result = await asking;
  assert.equal(result.reply.id, answer.id);
  const other = openDb().db;
  other.exec('BEGIN IMMEDIATE');
  const turn = t.mock.fn(async () => true);
  const lost = result[ON_LOST](turn);
  await delay(60);
  other.exec('ROLLBACK');
  assert.equal(await lost, 4_096 + 'resposta'.length + '[]'.length, 'o que foi regravado: uma página, o texto e a lista de arquivos');
  assert.equal(turn.mock.callCount(), 1, 'depois da trava, vale a vez de quem devolve, e não a da chave');
  assert.equal(a.db.getMessage(answer.id).read_at, null);
});

test('espera com filtro que não casa olha só as mensagens novas; se uma volta à caixa, relê uma vez só', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const rx = await regName(a, 'rx');
  const { sent_message: old } = await a.session.call('send_message', { from: rx, to: rx, body: 'já estava lá' });
  const polls = t.mock.method(a.db, 'firstMatchingId');
  const turns = t.mock.method(a.session, 'turn');
  const waiting = a.session.call('read_inbox', { agent_name: rx, from_agent: 'ninguem', since_id: 0, wait_seconds: 1 });
  await until(() => a.db.getAgent(rx).status === 'waiting');
  a.db.db.prepare('UPDATE agents SET unclaims = unclaims + 1 WHERE name = ?').run(rx);
  assert.equal((await waiting).timed_out, true);
  assert.ok(polls.mock.callCount() > 5);
  assert.ok(polls.mock.calls.every((c) => c.arguments[0].sinceId === old.id));
  assert.equal(turns.mock.callCount(), 1);
});

test('mensagem que outro processo grava logo depois da busca não escapa da espera', async (t) => {
  const { spawnBroker } = setup(t);
  const [a, b] = [spawnBroker(), spawnBroker()];
  const rx = await regName(a, 'rx');
  const search = a.db.firstMatchingId.bind(a.db);
  let sent;
  a.db.firstMatchingId = (filters) => {
    const id = search(filters);
    sent ??= b.db.sendMessageTx({ from: 'human', to: rx, body: 'oi' });
    return id;
  };
  assert.equal((await a.session.call('read_inbox', { agent_name: rx, wait_seconds: 2 })).count, 1);
});

test('mensagem devolvida por uma leitura cancelada acorda a outra espera do mesmo agente, e só ela', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const [a, b] = [spawnBroker(), spawnBroker()];
  const [rx, ry] = [await regName(a, 'rx'), await regName(b, 'ry')];
  const turns = { a: 0, b: 0 };
  a.session.turn = async () => Boolean(++turns.a);
  b.session.turn = async () => Boolean(++turns.b);
  const stop = new AbortController();
  const elsewhere = b.session.call('read_inbox', { agent_name: ry, wait_seconds: 5 }, { signal: stop.signal });
  const waiting = a.session.call('read_inbox', { agent_name: rx, wait_seconds: 5 });
  await until(() => [rx, ry].every((n) => a.db.getAgent(n).status === 'waiting'));
  a.db.sendMessageTx({ from: 'human', to: rx, body: 'oi' });
  const ctl = new AbortController();
  const read = a.session.call('read_inbox', { agent_name: rx }, { signal: ctl.signal }); // já levou a mensagem
  const other = openDb().db;
  other.exec('BEGIN IMMEDIATE'); // a devolução espera a trava, e a outra chamada passa pela mensagem lida
  ctl.abort();
  await delay(60);
  other.exec('ROLLBACK');
  await assert.rejects(read, { name: 'AbortError' });
  assert.deepEqual((await waiting).messages.map((m) => m.body), ['oi']);
  assert.ok(turns.a >= 1, 'relê a caixa na vez da chave');
  assert.equal(turns.b, 0);
  stop.abort();
  await assert.rejects(elsewhere, { name: 'AbortError' });
});

test('a devolução insiste com o banco ocupado, e avisa no log se não conseguir', async (t) => {
  const { spawnBroker } = setup(t);
  const { db, session } = spawnBroker();
  const { id } = db.sendMessageTx({ from: 'human', to: 'human', body: 'oi' });
  const claimed = [db.claimByIdTx(id)];
  const real = db.withTransactionAsync.bind(db);
  const outcomes = ['busy', 'busy'];
  t.mock.method(db, 'withTransactionAsync', async (fn) => {
    const code = outcomes.shift();
    if (code) throw new BusError('ocupado', code);
    return real(fn);
  });
  await session.giveBack(claimed);
  assert.equal(db.getMessage(id).read_at, null);

  const logged = [];
  session.log = (...a) => logged.push(a.join(' '));
  outcomes.push('closed');
  await session.giveBack(claimed);
  assert.match(logged[0], new RegExp(`#${id}`));
});

test('espera com a fila da chave cheia (--http) não leva nem perde a mensagem: tenta de novo', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const rx = await regName(a, 'rx');
  let turns = 0;
  a.session.turn = async () => ++turns > 2;
  const waiting = a.session.call('read_inbox', { agent_name: rx, wait_seconds: 5 });
  await a.session.call('send_message', { from: rx, to: rx, body: 'oi' });
  assert.deepEqual((await waiting).messages.map((m) => m.body), ['oi']);
  assert.equal(turns, 3);
});

test('re-registro durante uma espera mantém o status waiting', async (t) => {
  const { spawnBroker } = setup(t);
  const b = spawnBroker();
  const wName = await regName(b, 'w');
  const ctl = new AbortController();
  const w = b.session.call('read_inbox', { agent_name: wName, wait_seconds: 3 }, { signal: ctl.signal });
  await delay(40);
  await b.session.call('register_agent', { name: wName, role: 'novo papel' });
  assert.equal(statusIn(b.session, wName).status, 'waiting');
  ctl.abort();
  await assert.rejects(w, { name: 'AbortError' });
  assert.equal(statusIn(b.session, wName).status, 'online');
});

// ---------- regressões: thread_id, takeover, limite de nomes ----------

test('thread_id longo ou com caracteres fora do conjunto é recusado (MCP)', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  for (const thread_id of ['x'.repeat(129), 'com espaço', 'a/b', 'ç']) {
    await assert.rejects(a.session.call('send_message', { from: tx, to: rx, body: 'x', thread_id }), busCode('invalid_argument'), thread_id.slice(0, 20));
  }
  await assert.rejects(a.session.call('get_thread', { agent_name: rx, thread_id: 'x'.repeat(300) }), busCode('invalid_argument'));
  // consulta aceita thread_id fora do charset (threads antigas), só com teto de tamanho
  assert.equal((await a.session.call('read_inbox', { agent_name: rx, thread_id: 'a b' })).count, 0);
  const ok = await a.session.call('send_message', { from: tx, to: rx, body: 'x', thread_id: 'revisao-auth:v2_1.0' });
  assert.equal(ok.sent_message.thread_id, 'revisao-auth:v2_1.0');
  assert.equal((await a.session.call('send_message', { from: tx, to: rx, body: 'x', thread_id: '' })).sent_message.thread_id.length, 36, 'vazio = nova thread');
});

test('se a resposta não serializa, as mensagens marcadas voltam a não lidas', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  await a.session.call('send_message', { from: tx, to: rx, body: 'importante' });
  const rows = await a.db.withTransactionAsync(() => a.db.claimInboxTx({ toAgent: rx }, 10));
  assert.equal(a.db.getMessage(rows[0].id).read_at !== null, true);
  await assert.rejects(a.session.finalize({ x: 1n }, rows.map((r) => ({ id: r.id, read_at: r.read_at }))), busCode('too_large'));
  assert.equal(a.db.getMessage(rows[0].id).read_at, null);
});

test('nome perdido por takeover não é reatado quando some a linha do broker de quem assumiu', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const c = spawnBroker();
  const alice = await regName(a, 'alice');
  await b.session.call('register_agent', { name: alice, takeover: true });
  const carol = await regName(c, 'carol');
  await c.session.call('send_message', { from: carol, to: alice, body: 'segredo para o B' });
  b.db.shutdownBroker(b.broker.broker_id);
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(b.broker.broker_id); // retenção de outro processo
  assert.equal(a.db.getAgent(alice).broker_id, null);
  await assert.rejects(a.session.call('read_inbox', { agent_name: alice }), busCode('name_taken_over'));
  await assert.rejects(a.session.call('send_message', { from: alice, to: carol, body: 'x' }), busCode('not_registered'), 'o nome saiu da sessão');
  assert.equal(a.db.getMessage(1).read_at, null, 'a mensagem do B continua não lida');
  assert.equal(a.heartbeat(), true);
  // o heartbeat de um broker revivido também não reata
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(a.broker.broker_id);
  assert.equal(a.heartbeat(), 'revived');
  await delay(30);
  assert.equal(a.db.getAgent(alice).broker_id, null);
});

test('re-registro do próprio nome com a linha do broker sumida mantém o perfil e o status', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const x = await regName(a, 'x', { provider: 'claude-code', workspace: 'proj' });
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(a.broker.broker_id);
  const again = await a.session.call('register_agent', { name: x });
  assert.equal(again.renamed, false);
  assert.equal(again.agent.provider, 'claude-code');
  assert.equal(again.agent.workspace, 'proj');
});

test('limite de nomes por processo e list_agents com orçamento de tamanho', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const names = [];
  for (let i = 0; i < MAX_NAMES_PER_BROKER; i++) {
    names.push(await regName(a, `n${i}`));
    clock.advance(5);
  }
  assert.equal((await a.session.call('register_agent', { name: names[1], role: 'mudou' })).agent.role, 'mudou', 're-registro não conta');
  clock.advance(5);
  // cota cheia: o nome mais ocioso do próprio processo é liberado (n0, visto mais cedo)
  const extra = await a.session.call('register_agent', { name: 'mais-um' });
  assert.match(extra.effective_name, /^mais-um-[a-z][a-z0-9]{3}$/);
  assert.equal(extra.released_name, names[0]);
  assert.ok(!extra.session_agents.includes(names[0]));
  assert.equal(a.db.getAgent(names[0]).broker_id, null);
  assert.equal(a.db.countAgentsOfBroker(a.broker.broker_id), MAX_NAMES_PER_BROKER);

  const heavy = { role: '\u0001'.repeat(LIMITS.role), workspace: '\u0001'.repeat(LIMITS.workspace), capabilities: Array.from({ length: LIMITS.capabilities }, () => '\u0001'.repeat(LIMITS.capability)) };
  const need = Math.ceil(RESPONSE_BUDGET_CHARS / (6 * (LIMITS.role + LIMITS.workspace + LIMITS.capabilities * LIMITS.capability))) + 2;
  for (let k = 0; k * MAX_NAMES_PER_BROKER < need; k++) {
    const b = spawnBroker();
    for (let i = 0; i < MAX_NAMES_PER_BROKER; i++) await b.session.call('register_agent', { name: `h${k}-${i}`, ...heavy });
  }
  const list = await a.session.call('list_agents', {});
  assert.equal(list.truncated_by_size, true);
  assert.ok(JSON.stringify(list).length < 8 * 1024 * 1024);
});

test('uma pessoa não tira os agentes dos outros da lista, nem as conversas do painel, nem os nomes de um erro', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const { db } = a;
  const mine = [];
  for (let i = 0; i < 60; i++) mine.push(await regName(a, `zeta-${i}`)); // o fim da ordem alfabética
  await a.session.call('send_message', { from: mine[0], to: mine[1], thread_id: 'minha', body: 'oi' });

  clock.advance(1_000);
  const crowd = spawnBroker();
  const heavy = JSON.stringify(Array(LIMITS.capabilities).fill('\u0001'.repeat(LIMITS.capability)));
  const add = db.db.prepare("INSERT INTO agents (name, owner, status, broker_id, capabilities, registered_at, last_seen_at) VALUES (?, 'joao', 'online', ?, ?, 0, ?)");
  for (let i = 0; i < 200; i++) add.run(`joao-${i}`, crowd.broker.broker_id, heavy, clock.now() + i);
  for (let i = 0; i < 60; i++) db.sendMessageTx({ from: 'joao-1', to: `joao-${i}`, body: 'x' });

  const list = await a.session.call('list_agents', {});
  const names = list.agents.map((x) => x.name);
  assert.equal(list.truncated_by_size, true);
  assert.ok(JSON.stringify(list.agents).length <= CLIENT_BUDGET_CHARS, 'cabe na saída de um cliente');
  assert.deepEqual(mine.filter((n) => !names.includes(n)), []);
  assert.ok(names.includes('joao-199'), 'dele, fica o mais recente');
  assert.deepEqual(names, [...names].sort());

  assert.ok(db.listThreads(50).some((x) => x.thread_id === 'minha'));

  for (const to of ['zeta', '@gemini-cli']) {
    await assert.rejects(a.session.call('send_message', { from: mine[0], to, body: 'x' }), (err) => {
      assert.match(err.message, /: zeta-.*veja list_agents/, to);
      assert.doesNotMatch(err.message, /joao/);
      return true;
    });
  }

  clock.advance(2 * 86_400_000); // agora 'minha' é antiga, e joao segue abrindo
  for (let i = 0; i < 60; i++) db.sendMessageTx({ from: 'joao-1', to: `joao-${i}`, body: 'x' });
  assert.ok(db.listThreads(50).some((x) => x.thread_id === 'minha'));
});

test('painel: as conversas antigas de outra pessoa não tomam o lugar das de hoje', async (t) => {
  const { openDb, clock } = setup(t);
  const db = openDb();
  db.db.prepare("INSERT INTO agents (name, owner, status, registered_at, last_seen_at) VALUES ('joao-x', 'joao', 'offline', 0, 0)").run();
  const open = (n, from, to) => {
    for (let i = 0; i < n; i++, clock.advance(60_000)) db.sendMessageTx({ from, to, body: 'x' });
  };
  open(30, 'joao-x', 'human');
  clock.advance(2 * 86_400_000);
  open(45, 'human', 'joao-x');
  const starters = db.listThreads(50).map((x) => x.last_from);
  assert.deepEqual(starters, [...Array(45).fill('human'), ...Array(5).fill('joao-x')]);
});

test(`pessoa remota tem até ${MAX_NAMES_PER_OWNER} nomes: sai o desconectado há mais tempo, primeiro quem não tem o que ler`, async (t) => {
  const { spawnBroker, clock } = setup(t);
  const local = spawnBroker();
  const { db } = local;
  const joao = new BusSession(db, db.registerBroker(process.pid), { owner: 'joao', namePrefix: 'joao' });
  const add = db.db.prepare("INSERT INTO agents (name, owner, status, registered_at, last_seen_at) VALUES (?, ?, 'offline', 0, ?)");
  for (const owner of ['joao', 'local']) for (let i = 0; i < MAX_NAMES_PER_OWNER; i++) add.run(`${owner}-${i}`, owner, clock.now() + i);
  db.sendMessageTx({ from: 'human', to: 'joao-0', body: 'por ler' });
  const names = (owner) => db.db.prepare('SELECT name FROM agents WHERE owner = ?').all(owner).map((r) => r.name);

  await joao.call('register_agent', { name: 'novo' });
  assert.equal(names('joao').length, MAX_NAMES_PER_OWNER);
  assert.ok(names('joao').includes('joao-0') && !names('joao').includes('joao-1'));
  await regName(local, 'novo');
  assert.equal(names('local').length, MAX_NAMES_PER_OWNER + 1, 'os agentes desta máquina não têm este limite');

  db.db.prepare("UPDATE agents SET status = 'online', broker_id = ? WHERE owner = 'joao'").run(joao.brokerId);
  await assert.rejects(joao.call('register_agent', { name: 'mais-um' }), busCode('too_many_names'));
});

test('na vaga de nomes, conta como desconectado quem morreu ou parou de dar sinal; o nome de um run fica de fora', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const { db } = spawnBroker();
  const joao = new BusSession(db, db.registerBroker(process.pid), { owner: 'joao', namePrefix: 'joao' });
  const add = db.db.prepare("INSERT INTO agents (name, owner, status, broker_id, registered_at, last_seen_at) VALUES (?, 'joao', ?, ?, 0, ?)");
  add.run('joao-run-1', 'offline', null, 0); // seria o primeiro a sair
  db.db.exec("INSERT INTO runs (launcher, caller, agent_name, token_hash, status, created_at, log_path) VALUES ('l', 'c', 'joao-run-1', 'h', 'done', 0, '')");
  const count = db.db.prepare("SELECT COUNT(*) AS n FROM agents WHERE owner = 'joao'");
  const [dead, silent] = [deadPid(), process.pid].map((pid) => db.registerBroker(pid).broker_id);
  for (const [brokerId, silence] of [[dead, 0], [null, 0], [silent, DEFAULT_HEARTBEAT_TTL_MS + 1]]) {
    db.db.exec("DELETE FROM agents WHERE name LIKE 'joao-n%'");
    for (let i = 0; i < MAX_NAMES_PER_OWNER; i++) add.run(`joao-n${i}`, 'online', brokerId, 1);
    clock.advance(silence);
    await joao.call('register_agent', { name: 'novo' });
    assert.equal(count.get().n, MAX_NAMES_PER_OWNER + 1);
    assert.ok(db.getAgent('joao-run-1'));
  }
});

test('na vaga de nomes, quem acabou de cair com o processo sai por último: ao voltar, acha o nome dele', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const { db } = spawnBroker();
  const joao = new BusSession(db, db.registerBroker(process.pid), { owner: 'joao', namePrefix: 'joao' });
  const add = db.db.prepare("INSERT INTO agents (name, owner, status, broker_id, registered_at, last_seen_at) VALUES (?, 'joao', ?, ?, 0, ?)");
  for (let i = 0; i < MAX_NAMES_PER_OWNER - 1; i++) {
    add.run(`joao-velho${i}`, 'offline', null, i);
    db.sendMessageTx({ from: 'human', to: `joao-velho${i}`, body: 'por ler' });
  }
  add.run('joao-em-uso', 'online', db.registerBroker(deadPid()).broker_id, clock.now());
  await joao.call('register_agent', { name: 'novo' });
  assert.equal(await regName({ session: joao }, 'joao-em-uso'), 'joao-em-uso');

  add.run('joao-sumido', 'online', db.registerBroker(deadPid()).broker_id, clock.now());
  clock.advance(DEFAULT_HEARTBEAT_TTL_MS + 1);
  await joao.call('register_agent', { name: 'outro' });
  assert.equal(db.getAgent('joao-sumido'), undefined, 'caiu há mais tempo: vale a ordem de sempre');
});

test('hint do timeout aponta resposta na mesma thread a outra pergunta', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(a, 'bob');
  const q1 = (await a.session.call('send_message', { from: alice, to: bob, body: 'q1' })).sent_message;
  const w = a.session.call('send_message', { from: alice, to: bob, thread_id: q1.thread_id, body: 'q2', wait_for_reply: true, timeout_seconds: 1 });
  await delay(30);
  await a.session.call('send_message', { from: bob, reply_to: q1.id, body: 'resposta a q1' });
  const r = await w;
  assert.equal(r.reply, null);
  assert.match(r.hint, /nesta thread/);
});

// ---------- regressões: cota de nomes, sufixos, participantes, paginação ----------

test('cota cheia não libera nome que está em espera', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const names = [];
  for (let i = 0; i < MAX_NAMES_PER_BROKER; i++) {
    names.push(await regName(a, `n${i}`));
    clock.advance(5);
  }
  const ctl = new AbortController();
  const w = a.session.call('read_inbox', { agent_name: names[0], wait_seconds: 3 }, { signal: ctl.signal });
  await delay(30);
  const r = await a.session.call('register_agent', { name: 'novo' });
  assert.equal(r.released_name, names[1], 'n0 está esperando: libera o próximo mais ocioso');
  ctl.abort();
  await assert.rejects(w, { name: 'AbortError' });
});

test('thread antiga fora do charset continua acessível; reply_hint inteiro é aceito', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(a, 'bob');
  a.db.db
    .prepare("INSERT INTO messages (thread_id, from_agent, to_agent, body, created_at) VALUES ('revisão auth', ?, ?, 'antiga', ?)")
    .run(alice, bob, a.db.now());
  const m = (await a.session.call('read_inbox', { agent_name: bob })).messages[0];
  const r = await a.session.call('send_message', { from: bob, body: 'ok', ...m.reply_hint });
  assert.equal(r.sent_message.thread_id, 'revisão auth');
  assert.equal((await a.session.call('get_thread', { agent_name: bob, thread_id: 'revisão auth' })).messages.length, 2);
  // thread que já existe: quem participa entra sem reply_to, mesmo fora do charset (o dashboard faz isso)
  const again = await a.session.call('send_message', { from: bob, to: alice, body: 'x', thread_id: 'revisão auth' });
  assert.equal(again.sent_message.thread_id, 'revisão auth');
  await assert.rejects(a.session.call('send_message', { from: bob, to: alice, body: 'x', thread_id: 'nova thread' }), busCode('invalid_argument'), 'thread NOVA segue o charset');
});

test('dono novo gravado por versão antiga (sem claim_token) ganha token novo pelo gatilho', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const alice = await regName(a, 'alice');
  const before = a.db.getAgent(alice).claim_token;
  // UPDATE como o de um processo da versão anterior (não conhece claim_token)
  openDb().db.prepare('UPDATE agents SET broker_id = ? WHERE name = ?').run(b.broker.broker_id, alice);
  assert.notEqual(a.db.getAgent(alice).claim_token, before);
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(b.broker.broker_id);
  await assert.rejects(a.session.call('read_inbox', { agent_name: alice }), busCode('name_taken_over'));
});

test('trabalhar renova o heartbeat do broker, mesmo antes do próximo tick', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const x = await regName(a, 'x');
  a.db.db.prepare('UPDATE brokers SET heartbeat_at = ? WHERE broker_id = ?').run(a.db.now() - 120_000, a.broker.broker_id);
  await a.session.call('read_inbox', { agent_name: x });
  assert.equal(a.db.getBroker(a.broker.broker_id).heartbeat_at, a.db.now());
});

test('colisão no sorteio de sufixo retenta até achar sufixo virgem; re-registro do effective_name mantém o nome', async (t) => {
  const { spawnBroker } = setup(t);
  const p1 = spawnBroker();
  const p2 = spawnBroker();
  const seq1 = ['a1b2'];
  p1.session.suffixGenerator = () => seq1.shift() ?? 'z9z9';
  const seq2 = ['a1b2', 'c3d4']; // 1º colide com p1, 2º está livre
  p2.session.suffixGenerator = () => seq2.shift() ?? 'y8y8';

  assert.equal((await p1.session.call('register_agent', { name: 'alice' })).effective_name, 'alice-a1b2');
  const r2 = await p2.session.call('register_agent', { name: 'alice' });
  assert.equal(r2.effective_name, 'alice-c3d4');
  p1.db.shutdownBroker(p1.broker.broker_id);
  const again = await p2.session.call('register_agent', { name: r2.effective_name });
  assert.equal(again.effective_name, 'alice-c3d4');
  assert.deepEqual(again.session_agents, ['alice-c3d4']);
});

test('reply_to só para participantes; follow-up sem `to` não vai para si mesmo; get_thread exige participação', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(a, 'bob');
  const eve = await regName(a, 'eve');
  const m = (await a.session.call('send_message', { from: alice, to: bob, body: 'privada' })).sent_message;
  await assert.rejects(a.session.call('send_message', { from: eve, to: eve, reply_to: m.id, body: '.' }), busCode('not_participant'));
  await assert.rejects(a.session.call('get_thread', { agent_name: eve, thread_id: m.thread_id }), busCode('not_participant'));
  await assert.rejects(a.session.call('get_thread', { thread_id: m.thread_id }), busCode('missing_identity'));
  const follow = (await a.session.call('send_message', { from: alice, reply_to: m.id, body: 'e mais isto' })).sent_message;
  assert.equal(follow.to, bob);
  assert.equal((await a.session.call('get_thread', { agent_name: bob, thread_id: m.thread_id })).messages.length, 2);
});

test('espera com a linha do broker sumida reata o nome e mostra waiting', async (t) => {
  const { spawnBroker, openDb } = setup(t);
  const a = spawnBroker();
  const x = await regName(a, 'x');
  openDb().db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(a.broker.broker_id);
  const ctl = new AbortController();
  const w = a.session.call('read_inbox', { agent_name: x, wait_seconds: 3, mark_as_read: false }, { signal: ctl.signal });
  await delay(40);
  assert.equal(statusIn(a.session, x).status, 'waiting');
  ctl.abort();
  await assert.rejects(w, { name: 'AbortError' });
  assert.equal(statusIn(a.session, x).status, 'online');
});

test('session_agents some com o nome perdido por takeover', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const x = await regName(a, 'x');
  const y = await regName(a, 'y');
  await b.session.call('register_agent', { name: x, takeover: true });
  assert.deepEqual(a.session.listAgents({}).session_agents, [y]);
});

test('get_thread pagina para trás com before_id', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const tx = await regName(a, 'tx');
  const rx = await regName(a, 'rx');
  let thread;
  for (let i = 0; i < 5; i++) {
    const r = await a.session.call('send_message', { from: tx, to: rx, body: `m${i}`, ...(thread ? { thread_id: thread } : {}) });
    thread = r.sent_message.thread_id;
  }
  const p1 = await a.session.call('get_thread', { agent_name: tx, thread_id: thread, limit: 2 });
  assert.deepEqual(p1.messages.map((m) => m.body), ['m3', 'm4']);
  assert.equal(p1.has_older, true);
  const p2 = await a.session.call('get_thread', { agent_name: tx, thread_id: thread, limit: 2, before_id: p1.next_before_id });
  assert.deepEqual(p2.messages.map((m) => m.body), ['m1', 'm2']);
  const p3 = await a.session.call('get_thread', { agent_name: tx, thread_id: thread, limit: 2, before_id: p2.next_before_id });
  assert.deepEqual(p3.messages.map((m) => m.body), ['m0']);
  assert.equal(p3.has_older, undefined);
});

test('códigos estendidos de busy; NUL recusado no perfil', async (t) => {
  assert.equal(isBusyError({ errcode: 517 }), true, 'SQLITE_BUSY_SNAPSHOT');
  assert.equal(isBusyError({ errcode: 262 }), true, 'SQLITE_LOCKED_SHAREDCACHE');
  assert.equal(isBusyError({ errcode: 19 }), false);
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  await assert.rejects(a.session.call('register_agent', { name: 'x', role: 'a\u0000b' }), busCode('invalid_argument'));
});

// ---------- regressões: thread alheia, rollback, status waiting ----------

test('mensagem com thread_id alheio não torna o remetente participante', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const m = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(a, 'bob');
  const mallory = await regName(m, 'mallory');
  await a.session.call('send_message', { from: alice, to: bob, body: 'segredo', thread_id: 'revisao-auth' });
  for (const to of [mallory, 'human', alice]) {
    await assert.rejects(m.session.call('send_message', { from: mallory, to, body: 'oi', thread_id: 'revisao-auth' }), busCode('not_participant'));
  }
  await assert.rejects(m.session.call('get_thread', { agent_name: mallory, thread_id: 'revisao-auth' }), busCode('not_participant'));
  // quem participa continua usando a thread sem reply_to; o humano pode intervir
  await a.session.call('send_message', { from: bob, to: alice, body: 'ok', thread_id: 'revisao-auth' });
  await a.db.sendMessage({ from: 'human', to: alice, body: 'oi', threadId: 'revisao-auth', via: 'dashboard' });
  assert.equal((await a.session.call('get_thread', { agent_name: alice, thread_id: 'revisao-auth' })).messages.length, 3);
});

test('ROLLBACK depois de reatar não deixa token fantasma na memória', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  const alice = await regName(a, 'alice');
  const bob = await regName(b, 'bob');
  b.db.db.prepare('DELETE FROM brokers WHERE broker_id = ?').run(a.broker.broker_id); // retenção de outro processo
  assert.equal(a.db.getAgent(alice).broker_id, null);
  await assert.rejects(a.session.call('send_message', { from: alice, to: 'ninguem', body: 'x' }), busCode('unknown_recipient'));
  assert.equal(a.db.getAgent(alice).broker_id, null, 'o reatamento foi desfeito junto');
  const ok = await a.session.call('send_message', { from: alice, to: bob, body: 'oi' });
  assert.equal(ok.sent_message.from, alice);
  assert.equal(a.db.getAgent(alice).broker_id, a.broker.broker_id);
});

test('perfil inválido com a cota cheia não libera nome', async (t) => {
  const { spawnBroker, clock } = setup(t);
  const a = spawnBroker();
  const names = [];
  for (let i = 0; i < MAX_NAMES_PER_BROKER; i++) {
    names.push(await regName(a, `n${i}`));
    clock.advance(10);
  }
  await assert.rejects(a.session.call('register_agent', { name: 'novo', role: 'x'.repeat(201) }), busCode('too_large'));
  assert.equal(a.db.getAgent(names[0]).broker_id, a.broker.broker_id);
  assert.equal((await a.session.call('read_inbox', { agent_name: names[0] })).count, 0, 'n0 continua desta sessão');
});

test('waiting gravado no meio da espera é restaurado mesmo se a entrada deu busy', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const wName = await regName(a, 'w');
  const real = a.session.ownedTx.bind(a.session);
  let first = true;
  a.session.ownedTx = (...args) => {
    if (first) {
      first = false;
      return Promise.reject(new BusError('Banco ocupado por outro processo; tente de novo.', 'busy'));
    }
    return real(...args);
  };
  const waiting = a.session.call('read_inbox', { agent_name: wName, wait_seconds: 1, mark_as_read: false });
  await delay(100);
  assert.equal(a.db.getAgent(wName).status, 'online', 'entrada deu busy: não marcou');
  await a.session.call('register_agent', { name: wName }); // re-registro no meio da espera grava waiting
  assert.equal(a.db.getAgent(wName).status, 'waiting');
  const r = await waiting;
  assert.equal(r.timed_out, true);
  await delay(100);
  assert.equal(a.db.getAgent(wName).status, 'online');
});

test('sufixo offline antigo nunca é reaproveitado por novo registro (só com takeover explícito)', async (t) => {
  const { spawnBroker } = setup(t);
  const a = spawnBroker();
  const b = spawnBroker();
  a.session.suffixGenerator = () => 'a1b2';
  const seqB = ['a1b2', 'c3d4'];
  b.session.suffixGenerator = () => seqB.shift() ?? 'e5f6';

  const oldName = await regName(a, 'x');
  assert.equal(oldName, 'x-a1b2');
  a.db.shutdownBroker(a.broker.broker_id); // o dono de x-a1b2 sai (offline)
  const fresh = await b.session.call('register_agent', { name: 'x' });
  assert.equal(fresh.effective_name, 'x-c3d4', 'pula nome offline antigo e sorteia sufixo virgem');
  const forced = await b.session.call('register_agent', { name: oldName, takeover: true });
  assert.equal(forced.effective_name, oldName, 'takeover assume o effective_name explícito');
});

test('índice read_at: contagens de não lidas e assinatura sem varrer a tabela; caixa de entrada indexada', (t) => {
  const { spawnBroker } = setup(t);
  const { db } = spawnBroker();
  const plan = (sql, ...args) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((r) => r.detail).join('; ');
  for (const sql of [
    'SELECT COUNT(*) FROM messages WHERE read_at IS NULL',
    'SELECT MAX(read_at) FROM messages',
    'SELECT to_agent, COUNT(*) AS n FROM messages WHERE read_at IS NULL GROUP BY to_agent',
  ]) {
    assert.match(plan(sql), /^SEARCH messages USING COVERING INDEX idx_messages_read_at/, sql);
    assert.doesNotMatch(plan(sql), /TEMP B-TREE/, sql);
  }
  // não lidas de um agente: o SQLite escolhe o índice novo (as duas colunas por igualdade, id em ordem de rowid);
  // idx_messages_inbox serviria igual, o que importa é as duas colunas filtrarem e não haver ordenação à parte
  const unread = plan('SELECT id FROM messages WHERE to_agent = ? AND read_at IS NULL ORDER BY id ASC LIMIT 1', 'x');
  assert.match(unread, /^SEARCH messages USING COVERING INDEX idx_messages_(read_at|inbox) \((read_at=\? AND to_agent=\?|to_agent=\? AND read_at=\?)\)$/);
  // histórico do agente (unread_only: false): só o idx_messages_inbox começa por to_agent
  assert.match(plan('SELECT id FROM messages WHERE to_agent = ? ORDER BY id DESC LIMIT 20', 'x'), /^SEARCH messages USING COVERING INDEX idx_messages_inbox \(to_agent=\?\)/);
});

test('o que roda a cada volta de uma espera ou do painel, e a busca numa conversa, não lê o texto dos agentes nem das mensagens', (t) => {
  const { spawnBroker, openDb } = setup(t);
  openDb().db.exec(`DROP INDEX idx_messages_thread; CREATE INDEX idx_messages_thread ON messages(thread_id, id);
    DROP INDEX idx_messages_inbox; CREATE INDEX idx_messages_inbox ON messages(to_agent, read_at, id)`); // como na versão anterior
  const { db } = spawnBroker();
  const prepare = t.mock.method(db.db, 'prepare');
  const stmt = t.mock.method(db, 'stmt');
  for (const target of [{ provider: 'claude-code' }, { agent: 'x' }]) readUnread(db.db, target, { owner: 'joao', includeNotes: false });
  db.firstMatchingId({ toAgent: 'x', fromAgent: 'y', sinceId: 1 });
  db.agentsSignature();
  db.isThreadParticipant('t', 'x');
  const queries = [...prepare.mock.calls, ...stmt.mock.calls].map((c) => c.arguments[0]).filter((sql) => /FROM (agents|messages)/.test(sql));
  assert.ok(queries.length >= 6, `${queries.length} consultas`);
  for (const sql of new Set(queries)) {
    const plan = db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('; ');
    assert.doesNotMatch(plan, /SCAN (a|agents|messages)\b(?! USING COVERING)/, sql);
    if (/kind != 'note'/.test(sql)) assert.match(plan, /idx_messages_wake \(read_at=\? AND to_agent=\?/, sql);
    if (/provider = \?/.test(sql)) assert.match(plan, /COVERING INDEX idx_agents_light \(owner=\? AND provider=\?/, sql);
    if (/thread_id = \?/.test(sql)) assert.match(plan, /COVERING INDEX idx_messages_thread/, sql);
  }
});
