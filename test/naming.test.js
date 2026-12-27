// Testes do novo esquema de nomes (<prefixo>-<nome>-<rand4>), isolamento por owner e include_offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentBusDB, RATE_LIMIT_MAX, RUN_NAME_RE } from '../src/db.js';
import { BusSession, RANDOM_SUFFIX_RE } from '../src/tools.js';
import { makeClock, tempDir } from './helpers.js';

function setup(t) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const conns = [];
  const make = (opts = {}) => {
    const db = new AgentBusDB({ path: dbPath, now: clock.now });
    conns.push(db);
    const broker = db.registerBroker(process.pid);
    const session = new BusSession(db, broker, { pollMs: 10, progressIntervalMs: 40, ...opts });
    return { db, broker, session };
  };
  t.after(() => {
    for (const db of conns) db.close();
    cleanup();
  });
  return { dbPath, clock, make };
}

test('duas conversas na MESMA BusSession registrando "antigravity" ganham nomes distintos; re-registrar o effective_name é idempotente', async (t) => {
  const { make } = setup(t);
  const app = make();

  const tab1 = await app.session.call('register_agent', { name: 'antigravity', provider: 'antigravity', role: 'aba-1' });
  const tab2 = await app.session.call('register_agent', { name: 'antigravity', provider: 'antigravity', role: 'aba-2' });

  assert.match(tab1.effective_name, /^antigravity-[a-z][a-z0-9]{3}$/);
  assert.match(tab2.effective_name, /^antigravity-[a-z][a-z0-9]{3}$/);
  assert.notEqual(tab1.effective_name, tab2.effective_name);
  assert.equal(tab1.renamed, true);
  assert.equal(tab1.original_name, 'antigravity');

  // sufixo começa com letra: mesmo base terminando em "-run" nunca vira nome reservado de run
  const tricky = await app.session.call('register_agent', { name: 'teste-run' });
  assert.equal(RUN_NAME_RE.test(tricky.effective_name), false);
  assert.ok(RANDOM_SUFFIX_RE.test(tricky.effective_name));

  // re-registro com o effective_name já recebido atualiza o perfil sem sortear outro sufixo
  const updated = await app.session.call('register_agent', { name: tab1.effective_name, role: 'revisor' });
  assert.equal(updated.effective_name, tab1.effective_name);
  assert.equal(updated.renamed, false);
  assert.equal(updated.agent.role, 'revisor');
  assert.equal(updated.agent.provider, 'antigravity');
});

test('prefixo por pessoa, bloqueio de takeover cruzado entre owners e permissão dentro do mesmo owner', async (t) => {
  const { make } = setup(t);
  const ana = make({ owner: 'ana', namePrefix: 'ana', allowStartAgent: false });
  const joao = make({ owner: 'joao', namePrefix: 'joao', allowStartAgent: false });
  const ana2 = make({ owner: 'ana', namePrefix: 'ana', allowStartAgent: false });

  const rAna = await ana.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' });
  assert.match(rAna.effective_name, /^ana-antigravity-[a-z][a-z0-9]{3}$/);
  assert.equal(rAna.owner, 'ana');

  // não duplica prefixo se o modelo já mandou "ana-claude"
  const rNoDup = await ana.session.call('register_agent', { name: 'ana-claude', provider: 'claude-code' });
  assert.match(rNoDup.effective_name, /^ana-claude-[a-z][a-z0-9]{3}$/);

  // tentativa de spoofing: joao pede "ana-antigravity" → vira "joao-ana-antigravity-xxxx"
  const rSpoof = await joao.session.call('register_agent', { name: 'ana-antigravity' });
  assert.match(rSpoof.effective_name, /^joao-ana-antigravity-[a-z][a-z0-9]{3}$/);

  // joao NÃO pode fazer takeover no agente da ana
  await assert.rejects(
    () => joao.session.call('register_agent', { name: rAna.effective_name, takeover: true }),
    { code: 'forbidden_takeover' },
  );

  // outra sessão da PRÓPRIA ana pode fazer takeover no agente dela
  const took = await ana2.session.call('register_agent', { name: rAna.effective_name, takeover: true });
  assert.equal(took.effective_name, rAna.effective_name);
  assert.equal(took.took_over, true);

  // start_agent bloqueado para sessão com allowStartAgent=false
  await assert.rejects(
    () => ana2.session.call('start_agent', { from: rAna.effective_name, launcher: 'claude', task: 'x' }),
    { code: 'start_agent_disabled' },
  );
});

test('com a chave retirada, a sessão que ficou aberta não assume nome, não envia e não marca mensagem como lida', async (t) => {
  const { make } = setup(t);
  let isRevoked = false;
  const old = make({ owner: 'joao', namePrefix: 'joao', isRevoked: () => isRevoked });
  const current = make({ owner: 'joao', namePrefix: 'joao' }); // a mesma pessoa, já com a chave nova
  const mine = (await old.session.call('register_agent', { name: 'agy' })).effective_name;
  const target = (await current.session.call('register_agent', { name: 'agy' })).effective_name;
  const { id } = old.db.sendMessageTx({ from: 'human', to: mine, body: 'oi', via: 'dashboard' });
  isRevoked = true;
  const start = performance.now();
  for (const [tool, args] of [
    ['register_agent', { name: target, takeover: true }],
    ['send_message', { from: mine, to: target, body: 'x' }],
    ['read_inbox', { agent_name: mine }],
    ['read_inbox', { agent_name: mine, mark_as_read: false, from_agent: target, wait_seconds: 5 }],
  ]) {
    await assert.rejects(() => old.session.call(tool, args), { code: 'revoked' }, tool);
  }
  assert.ok(performance.now() - start < 2_000, 'a espera nem começa');
  assert.equal(old.db.getAgent(target).broker_id, current.broker.broker_id);
  assert.equal(old.db.countMessages(), 1);
  assert.equal(old.db.getMessage(id).read_at, null);
});

test('list_agents oculta offline sem não lidas por padrão e mostra com include_offline=true ou unread_count > 0', async (t) => {
  const { make } = setup(t);
  const s1 = make();
  const s2 = make();
  const s3 = make();

  const a1 = (await s1.session.call('register_agent', { name: 'antigravity' })).effective_name;
  const a2 = (await s2.session.call('register_agent', { name: 'antigravity' })).effective_name;
  const alive = (await s3.session.call('register_agent', { name: 'claude-code' })).effective_name;

  // manda mensagem para a2 (fica não lida), depois a1 e a2 ficam offline
  await s3.session.call('send_message', { from: alive, to: a2, body: 'pendente' });
  s1.db.shutdownBroker(s1.broker.broker_id);
  s2.db.shutdownBroker(s2.broker.broker_id);

  const defList = (await s3.session.call('list_agents', {})).agents.map((a) => a.name);
  assert.equal(defList.includes(a1), false, 'offline sem não lidas sai da lista padrão');
  assert.equal(defList.includes(a2), true, 'offline com não lidas continua visível');
  assert.equal(defList.includes(alive), true);

  const fullList = (await s3.session.call('list_agents', { include_offline: true })).agents.map((a) => a.name);
  assert.equal(fullList.includes(a1), true, 'include_offline=true mostra todos');
});

test('reconexão: o effective_name exato de um dono morto é retomado com a inbox; vivo ou de outro owner, não', async (t) => {
  const { make } = setup(t);
  const old = make({ owner: 'joao', namePrefix: 'joao' });
  const peer = make();
  const name = (await old.session.call('register_agent', { name: 'agy', provider: 'antigravity' })).effective_name;
  const from = (await peer.session.call('register_agent', { name: 'cc' })).effective_name;
  await peer.session.call('send_message', { from, to: name, body: 'pendente' });

  const back = make({ owner: 'joao', namePrefix: 'joao' });
  const whileAlive = await back.session.call('register_agent', { name });
  assert.notEqual(whileAlive.effective_name, name, 'dono vivo: só com takeover');
  await assert.rejects(() => back.session.call('read_inbox', { agent_name: name }), (e) => e.code === 'not_registered' && /takeover: true/.test(e.message));

  old.db.shutdownBroker(old.broker.broker_id);
  const ana = make({ owner: 'ana', namePrefix: 'ana' });
  assert.notEqual((await ana.session.call('register_agent', { name })).effective_name, name, 'outro owner não retoma');

  const r = await back.session.call('register_agent', { name });
  assert.equal(r.effective_name, name);
  assert.equal(r.renamed, false);
  assert.equal((await back.session.call('read_inbox', { agent_name: name })).messages[0].body, 'pendente');
});

test('registrar a mesma base de novo avisa quais nomes a sessão já tem', async (t) => {
  const { make } = setup(t);
  const { session } = make();
  const first = await session.call('register_agent', { name: 'antigravity' });
  assert.equal(first.note, undefined);
  assert.equal((await session.call('register_agent', { name: 'outro' })).note, undefined);
  const again = await session.call('register_agent', { name: 'antigravity' });
  assert.ok(again.note.includes(`'${first.effective_name}'`));
  assert.equal(again.note.includes(again.effective_name), false);
});

test('takeover do próprio agente vale mesmo depois de trocar o prefixo', async (t) => {
  const { make } = setup(t);
  const before = make();
  const name = (await before.session.call('register_agent', { name: 'claude-code' })).effective_name;
  const after = make({ namePrefix: 'voce' });
  const r = await after.session.call('register_agent', { name, takeover: true });
  assert.equal(r.effective_name, name);
  assert.equal(r.took_over, true);
});

test('assumir o nome de um agente aberto avisa no painel, uma vez por troca; reconexão e agentes de outra pessoa, não', async (t) => {
  const { make } = setup(t);
  const register = async (s, args) => (await s.session.call('register_agent', args)).effective_name;
  const [first, second] = [make(), make()];
  const name = await register(first, { name: 'revisor' });
  const helper = await register(second, { name: 'ajudante' });
  const notes = () => first.db.db.prepare("SELECT kind, body FROM messages WHERE to_agent = 'human'").all();

  await register(second, { name, takeover: true });
  await register(second, { name, takeover: true }); // já é dele
  assert.equal(notes().length, 1);
  assert.equal(notes()[0].kind, 'note', 'não acorda ninguém');
  assert.match(notes()[0].body, new RegExp(`'${name}'.*${helper}`), 'diz qual nome, e quem o assumiu');

  second.db.shutdownBroker(second.broker.broker_id);
  await register(first, { name, takeover: true });
  const joao = { owner: 'joao', namePrefix: 'joao' };
  await register(make(joao), { name: await register(make(joao), { name: 'agy' }), takeover: true });
  assert.equal(notes().length, 1);

  const third = make();
  for (let i = 0; i < 2 * RATE_LIMIT_MAX; i++) await register(i % 2 ? first : third, { name, takeover: true });
  assert.equal(notes().length, RATE_LIMIT_MAX, 'um laço de trocas não enche o painel');

  const { id } = first.db.db.prepare('SELECT MAX(id) AS id FROM messages').get();
  await first.session.call('send_message', { from: name, reply_to: id, subject: 'revisão pronta', body: 'x' });
  const threads = first.db.listThreads();
  assert.equal(threads.length, 1, 'as notas de um nome ficam numa conversa só');
  assert.equal(threads[0].title, '', 'quem assumiu o nome não muda o da conversa');
  assert.equal(threads[0].is_notice, true);
  await first.session.call('send_message', { from: name, to: 'human', body: notes()[0].body });
  assert.equal(first.db.listThreads()[0].is_notice, false, 'o mesmo texto, escrito por um agente');
});

test('entre owners: alias não alcança o agente de outra pessoa e list_agents não mostra o workspace dela', async (t) => {
  const { make } = setup(t);
  const local = make();
  const joao = make({ owner: 'joao', namePrefix: 'joao' });
  const from = (await local.session.call('register_agent', { name: 'cc', provider: 'claude-code', workspace: 'X:\\cliente' })).effective_name;
  const remote = (await joao.session.call('register_agent', { name: 'agy', provider: 'antigravity', workspace: '/home/joao' })).effective_name;

  await assert.rejects(() => local.session.call('send_message', { from, to: '@antigravity', body: 'x' }), { code: 'no_recipient' });
  assert.equal((await local.session.call('send_message', { from, to: remote, body: 'x' })).sent_message.to, remote, 'nome exato segue valendo');
  const mine = make();
  const agy = (await mine.session.call('register_agent', { name: 'agy', provider: 'antigravity' })).effective_name;
  assert.equal((await local.session.call('send_message', { from, to: '@antigravity', body: 'x' })).sent_message.to, agy, 'o agente do João não torna o alias ambíguo');

  const seen = (await joao.session.call('list_agents', {})).agents;
  assert.equal('workspace' in seen.find((a) => a.name === from), false);
  assert.equal(seen.find((a) => a.name === remote).workspace, '/home/joao');
});

test('a mensagem diz de quem é o agente que a mandou, mesmo com o prefixo igual ao de outra pessoa ou depois que o nome some', async (t) => {
  const { make } = setup(t);
  const reader = make();
  const to = (await reader.session.call('register_agent', { name: 'leitor' })).effective_name;
  for (const opts of [{ namePrefix: 'dono' }, { owner: 'dono-cloud', namePrefix: 'dono' }, { owner: 'joao', namePrefix: 'joao' }]) {
    const { session } = make(opts);
    const from = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
    await session.call('send_message', { from, to, body: 'oi' });
  }
  reader.db.sendMessageTx({ from: 'human', to, body: 'oi', via: 'dashboard' });
  reader.db.db.exec("DELETE FROM agents WHERE owner = 'joao'"); // acontece no limite de nomes por pessoa, e quem manda pode forçar
  // sem marcar e marcando: são consultas diferentes
  for (const mark_as_read of [false, true]) {
    const { messages } = await reader.session.call('read_inbox', { agent_name: to, mark_as_read });
    assert.deepEqual(messages.map((m) => m.from_owner), ['local', 'dono-cloud', 'joao', 'local']);
  }

  reader.db.db.exec('ALTER TABLE messages DROP COLUMN from_owner'); // banco de versão anterior
  const old = make().db.rowsByIds([1, 2, 3, 4]);
  assert.deepEqual(old.map((m) => m.from_owner), ['local', 'dono-cloud', null, 'local']);
});

test('start_agent: allowed_callers sem o prefixo local vale; peer remoto não troca de sessão para zerar o cooldown', async (t) => {
  const { dbPath, make } = setup(t);
  const launcher = {
    provider: 'claude-code',
    command: process.execPath,
    args: ['-v'],
    cwd: path.dirname(dbPath),
    prompt_via: 'stdin',
    prompt: '{{agent_name}} {{message_id}}',
    timeout_s: 60,
    max_concurrent: 5,
    max_per_day: 9,
    caller_cooldown_s: 600,
  };
  fs.writeFileSync(
    path.join(path.dirname(dbPath), 'launchers.json'),
    JSON.stringify({ launchers: { nome: { ...launcher, allowed_callers: ['antigravity'] }, provedor: { ...launcher, allowed_callers: ['@antigravity'] } } }),
  );
  const opts = { spawnRunner: async () => undefined };
  const start = async (o, name) => {
    const { session } = make({ ...opts, ...o });
    const from = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    return session.call('start_agent', { from, launcher: name, task: 'x' });
  };
  assert.ok((await start({ namePrefix: 'voce' }, 'nome')).run_id);
  const joao = { owner: 'joao', namePrefix: 'joao' };
  await assert.rejects(() => start(joao, 'nome'), { code: 'unknown_launcher' }, 'o peer remoto precisa constar com o prefixo dele');
  assert.ok((await start(joao, 'provedor')).run_id);
  await assert.rejects(() => start(joao, 'provedor'), (e) => e.code === 'quota_exceeded' && e.extra.limit === 'caller_cooldown_s');
  assert.ok((await start({ owner: 'ana', namePrefix: 'ana' }, 'provedor')).run_id, 'o intervalo é por pessoa');
});
