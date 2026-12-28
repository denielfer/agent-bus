// A porta de entrada de cada chave no --http (peer-gate.js), sem rede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { jsonMemory } from '../src/json-limit.js';
import { PeerGate } from '../src/peer-gate.js';
import { delay, until } from './helpers.js';

function response(over) {
  const res = Object.assign(new EventEmitter(), { closed: false, destroyed: false, writableEnded: false, headersSent: false }, over);
  res.destroy = () => {
    res.closed = res.destroyed = true;
    res.emit('close');
  };
  return res;
}

test('quem cai enquanto espera a vez sai da fila na hora, com o corpo que já tinha mandado', { timeout: 5_000 }, async () => {
  const gate = new PeerGate({ send: () => {}, limits: { maxOpen: 2, turnMs: 60_000, burstMs: 0 } });
  await gate.turn('joao', response()); // daqui em diante, um por minuto
  const gone = [response(), response()];
  const turns = gone.map((res) => gate.turn('joao', res));
  for (const res of gone) res.destroy();
  for (const turn of turns) await assert.rejects(turn, { name: 'AbortError' });
  gate.close();
});

test('ler um corpo grande gasta a vez conforme ele chega, mesmo que não termine', async () => {
  const gate = new PeerGate({ send: () => {}, limits: { turnMs: 50, now: () => 0 } });
  const paid = async (expected, size, arrived, piece = 32 * 1024) => {
    const req = Object.assign(new PassThrough(), { headers: { 'content-length': String(size) } });
    const before = gate.turns.line('joao').paidUntil;
    const reading = gate.readBody('joao', req, response(), { maxBytes: 4 * 1024 * 1024, maxItems: 1_000 });
    for (let i = 0; i < arrived; i += piece) req.write(Buffer.alloc(piece));
    const turns = () => (gate.turns.line('joao').paidUntil - before) / 50;
    await until(() => turns() >= expected);
    await delay(30); // e não passa disso
    req.destroy();
    await assert.rejects(reading);
    assert.equal(turns(), expected);
  };
  await paid(0, 64 * 1024, 32 * 1024);
  await paid(4, 2 * 1024 * 1024, 1024 * 1024); // uma a cada 256 KiB, depois dos primeiros 64
  await paid(1, 60_000, 48_000, 60); // oitocentos pedaços pequenos dão o trabalho de 200 KiB
});

test('um corpo pequeno em partes reserva 64 KiB até chegar, e depois só o que ocupa', async () => {
  const gate = new PeerGate({ send: () => {} });
  const limits = { maxBytes: 4 * 1024 * 1024, maxItems: 1_000 };
  const req = Object.assign(new PassThrough(), { headers: {} });
  const reading = gate.readBody('joao', req, response(), limits);
  assert.equal(gate.budget.heldTotal, jsonMemory(64 * 1024, limits.maxItems));
  req.end(Buffer.alloc(100));
  await reading;
  assert.equal(gate.budget.heldTotal, jsonMemory(100, limits.maxItems));
});

test('resposta que não cabe com o stream já aberto derruba a conexão, e quem a mandou fica sabendo', async () => {
  const gate = new PeerGate({ send: () => assert.fail('o cabeçalho já saiu'), limits: { heapLimit: 4_000 } }); // mil bytes por chave
  const res = response({ headersSent: true });
  let isLost = false;
  await gate.deliver('joao', res, 200, Buffer.alloc(2_000), {}, () => (isLost = true));
  assert.equal(res.destroyed, true);
  assert.equal(isLost, true);
});

/** Uma resposta cuja conexão caiu antes de ela sair. */
const lose = (gate, who, onLost) => gate.deliver(who, response({ closed: true, destroyed: true }), 200, Buffer.alloc(512 * 1024), {}, onLost);

test('quem recebe mensagens e larga a resposta paga a regravação delas no próprio ritmo; quem só perdeu uma consulta, não', async () => {
  const gate = new PeerGate({ send: () => {}, limits: { turnMs: 50, burstMs: 0, now: () => 0 } });
  await lose(gate, 'ana', async () => 0);
  await lose(gate, 'joao', async () => 512 * 1024);
  const wait = (who) => gate.turns.line(who).readyAt;
  assert.equal(wait('ana'), 0);
  assert.ok(wait('joao') > 1_000, `${wait('joao')} ms por meio MiB`);
});

test('uma devolução não espera a dívida que a anterior criou', { timeout: 5_000 }, async (t) => {
  const gate = new PeerGate({ send: () => {}, limits: { turnMs: 60_000, burstMs: 600_000 } });
  t.after(() => gate.close());
  await lose(gate, 'joao', async () => 1024 ** 3); // daqui em diante, a chave só tem vez em semanas
  let isBack = false;
  await lose(gate, 'joao', async (turn) => {
    isBack = await turn();
    return 0;
  });
  assert.equal(isBack, true);
});

test('o encerramento espera a devolução do que ia numa resposta descartada', async () => {
  const gate = new PeerGate({ send: () => {} });
  let isBack = false;
  gate.discard('joao', async () => {
    await delay(20); // o banco preso por outro processo
    isBack = true;
    return 0;
  });
  await gate.drain(1_000);
  assert.equal(isBack, true);
});

test('o encerramento não espera para sempre por uma devolução, e avisa no log', async () => {
  const logged = [];
  const gate = new PeerGate({ send: () => {}, log: (line) => logged.push(line) });
  lose(gate, 'joao', () => new Promise(() => {})); // o banco nunca solta
  await gate.drain(10);
  assert.match(logged[0], /1 resposta.*ficaram como lidas/);
});

test('quem abre e fecha sessões sem parar não enche o log', () => {
  const logged = [];
  const gate = new PeerGate({ send: () => {}, log: (line) => logged.push(line) });
  for (let i = 0; i < 1_000; i++) gate.logOf('joao')('sessão nova');
  assert.ok(logged.length < 100, `${logged.length} linhas`);
  gate.logOf('ana')('sessão da ana');
  assert.equal(logged.at(-1), 'sessão da ana');
});
