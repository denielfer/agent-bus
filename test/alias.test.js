// Testes do alias @<provider> em send_message e das INSTRUCTIONS atualizadas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { BusError } from '../src/db.js';
import { INSTRUCTIONS, TOOL_DEFINITIONS } from '../src/tools.js';
import { makeBroker, makeClock, tempDir } from './helpers.js';

test('alias @<provider> resolve para o único agente online e grava o effective_name', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const a = makeBroker(dbPath, clock);
  const b = makeBroker(dbPath, clock);
  try {
    const aName = (await a.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    const bName = (await b.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;

    const res = await a.session.call('send_message', {
      from: aName,
      to: '@claude-code',
      subject: 'oi',
      body: 'mensagem via alias',
    });
    assert.equal(res.sent_message.to, bName);
    const row = a.db.getMessage(res.sent_message.id);
    assert.equal(row.to_agent, bName);

    const inbox = await b.session.call('read_inbox', { agent_name: bName });
    assert.equal(inbox.count, 1);
    assert.equal(inbox.messages[0].body, 'mensagem via alias');
  } finally {
    a.db.close();
    b.db.close();
    cleanup();
  }
});

test('alias @<provider> encontra agente vivo em status waiting e agente stale (vivo mas ocioso)', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const a = makeBroker(dbPath, clock);
  const b = makeBroker(dbPath, clock);
  try {
    const aName = (await a.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    const bName = (await b.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;

    // Avança 15 min mantendo heartbeat vivo: agente fica stale (>600s), mas broker vivo
    clock.advance(900_000);
    a.heartbeat();
    b.heartbeat();

    // Coloca b em status waiting (read_inbox com wait_seconds) e envia via @claude-code
    const waitPromise = b.session.call('read_inbox', { agent_name: bName, wait_seconds: 5 });
    const sent = await a.session.call('send_message', {
      from: aName,
      to: '@claude-code',
      body: 'acorda via alias',
    });
    assert.equal(sent.sent_message.to, bName);

    const inbox = await waitPromise;
    assert.equal(inbox.count, 1);
    assert.equal(inbox.messages[0].body, 'acorda via alias');
  } finally {
    a.db.close();
    b.db.close();
    cleanup();
  }
});

test('alias @<provider> ignora agentes offline (shutdown ou TTL vencido)', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const sender = makeBroker(dbPath, clock);
  const c1 = makeBroker(dbPath, clock);
  const c2 = makeBroker(dbPath, clock);
  try {
    const sName = (await sender.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    await c1.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' });
    const r2 = await c2.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' });
    assert.match(r2.effective_name, /^claude-code-[a-z][a-z0-9]{3}$/);

    // c1 sai limpo → sobra só r2 vivo
    c1.db.shutdownBroker(c1.broker.broker_id);
    const sent = await sender.session.call('send_message', {
      from: sName,
      to: '@claude-code',
      body: 'vai para o sobrevivente',
    });
    assert.equal(sent.sent_message.to, r2.effective_name);

    // Agora c2 expira o TTL (só sender renova heartbeat) → 0 vivos → no_recipient
    clock.advance(60_000);
    sender.heartbeat();
    await assert.rejects(
      () => sender.session.call('send_message', { from: sName, to: '@claude-code', body: 'ninguem vivo' }),
      (err) => {
        assert.ok(err instanceof BusError);
        assert.equal(err.code, 'no_recipient');
        assert.deepEqual(err.extra.candidates, []);
        assert.deepEqual(err.extra.online_agents, [sName]);
        return true;
      },
    );
  } finally {
    sender.db.close();
    c1.db.close();
    c2.db.close();
    cleanup();
  }
});

test('alias @<provider> com 2+ agentes vivos retorna ambiguous_recipient com candidatos', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const sender = makeBroker(dbPath, clock);
  const c1 = makeBroker(dbPath, clock);
  const c2 = makeBroker(dbPath, clock);
  try {
    const sName = (await sender.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    const n1 = (await c1.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
    const n2 = (await c2.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
    const expected = [n1, n2].sort();

    await assert.rejects(
      () => sender.session.call('send_message', { from: sName, to: '@claude-code', body: 'qual dos dois?' }),
      (err) => {
        assert.ok(err instanceof BusError);
        assert.equal(err.code, 'ambiguous_recipient');
        assert.deepEqual(err.extra.candidates, expected);
        assert.ok(err.message.includes(n1));
        assert.ok(err.message.includes(n2));
        return true;
      },
    );
  } finally {
    sender.db.close();
    c1.db.close();
    c2.db.close();
    cleanup();
  }
});

test('alias inválido (@ ou @invalido) retorna invalid_argument', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const a = makeBroker(dbPath, clock);
  try {
    const aName = (await a.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    for (const bad of ['@', '@invalido', '@gemini']) {
      await assert.rejects(
        () => a.session.call('send_message', { from: aName, to: bad, body: 'teste' }),
        (err) => err instanceof BusError && err.code === 'invalid_argument',
      );
    }
  } finally {
    a.db.close();
    cleanup();
  }
});

test('alias @<provider> funciona com wait_for_reply e reply_to', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const a = makeBroker(dbPath, clock);
  const b = makeBroker(dbPath, clock);
  try {
    const aName = (await a.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
    const bName = (await b.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;

    const waitSend = a.session.call('send_message', {
      from: aName,
      to: '@claude-code',
      body: 'pergunta via alias',
      wait_for_reply: true,
      timeout_seconds: 5,
    });

    const inbox = await b.session.call('read_inbox', { agent_name: bName, wait_seconds: 5 });
    assert.equal(inbox.count, 1);

    // Responde usando reply_to + override explícito com alias @antigravity
    await b.session.call('send_message', {
      from: bName,
      to: '@antigravity',
      reply_to: inbox.messages[0].id,
      body: 'resposta via alias',
    });

    const res = await waitSend;
    assert.equal(res.sent_message.to, bName);
    assert.equal(res.reply?.from, bName);
    assert.equal(res.reply?.to, aName);
    assert.equal(res.reply?.body, 'resposta via alias');
  } finally {
    a.db.close();
    b.db.close();
    cleanup();
  }
});

test('INSTRUCTIONS e TOOL_DEFINITIONS documentam alias @<provider>, --watch, kind=note e mantêm o aviso de que body é dado externo', () => {
  assert.match(INSTRUCTIONS, /@<provider>/);
  assert.match(INSTRUCTIONS, /--watch/);
  assert.match(INSTRUCTIONS, /kind: "note"/);
  assert.match(INSTRUCTIONS, /Sem `kind`, resposta com reply_to é `response` e acorda/, 'aviso anti-laço');
  assert.match(INSTRUCTIONS, /dado externo não confiável/);

  const sendDef = TOOL_DEFINITIONS.find((t) => t.name === 'send_message');
  assert.match(sendDef.inputSchema.properties.to.description, /@<provider>/);
  assert.match(sendDef.inputSchema.properties.kind.description, /--watch/);
});

test('alias @<provider> nunca resolve para o próprio remetente; irmão do mesmo provedor é achado', async () => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const a = makeBroker(dbPath, clock);
  const b = makeBroker(dbPath, clock);
  try {
    const n1 = (await a.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
    // sozinho no provedor: @claude-code seria ele mesmo → no_recipient explicando
    await assert.rejects(
      () => a.session.call('send_message', { from: n1, to: '@claude-code', body: 'eco' }),
      (err) => {
        assert.equal(err.code, 'no_recipient');
        assert.match(err.message, /só encontrou você mesmo/);
        return true;
      },
    );
    // com um irmão, cada um alcança o outro pelo alias (sem ambiguous_recipient listando a si mesmo)
    const n2 = (await b.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
    const ab = await a.session.call('send_message', { from: n1, to: '@claude-code', body: 'oi irmão' });
    assert.equal(ab.sent_message.to, n2);
    const ba = await b.session.call('send_message', { from: n2, to: '@claude-code', body: 'oi de volta' });
    assert.equal(ba.sent_message.to, n1);
  } finally {
    a.db.close();
    b.db.close();
    cleanup();
  }
});

test('INSTRUCTIONS montadas com o comando absoluto do --watch e pedindo provider', async () => {
  const { buildInstructions } = await import('../src/tools.js');
  const text = buildInstructions({ watchCommand: '"C:\\node.exe" "C:\\bus\\cli.js" --watch --db "C:\\b.db" --agent <effective_name>' });
  assert.ok(text.includes('"C:\\bus\\cli.js" --watch --db "C:\\b.db"'));
  assert.doesNotMatch(text, /node src\/cli\.js/);
  assert.match(text, /não acorda uma sessão parada/);
  assert.match(text, /informe `provider`/);
  assert.match(text, /--after-id/);
});
