// A vez de cada chave no --http (fair-turn.js), sem rede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FairTurn } from '../src/fair-turn.js';
import { delay } from './helpers.js';

/** Prende o laço de eventos, como um pedido pesado. */
const work = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};

test('a vez é de quem usa pouco, e quem fez um pedido pesado descansa', async () => {
  const turns = new FairTurn({ maxWaiting: 10, debtMs: 0, cpu: () => performance.now() }); // no Windows, o tempo de CPU anda de 16 em 16 ms
  const order = [];
  const ask = async (who, ms = 0) => {
    assert.equal(await turns.take(who), true);
    order.push(who);
    work(ms);
  };
  const start = performance.now();
  const flood = Array.from({ length: 4 }, () => ask('joao', 15));
  await flood[0];
  await ask('ana'); // chega com três do joao na fila
  assert.deepEqual(order, ['joao', 'ana']);
  await Promise.all(flood);
  assert.equal(order.length, 5, 'e nenhum se perde');
  assert.ok(performance.now() - start >= 4 * 15 + 3 * 30, 'descansa o dobro depois de cada um');
});

test('depois da rajada a chave segue no ritmo, e só ela; fila cheia e encerramento devolvem false', async () => {
  const turns = new FairTurn({ maxWaiting: 10, turnMs: 20, burstMs: 60 });
  const start = performance.now();
  const order = [];
  const ask = (who) => turns.take(who).then(() => order.push(who));
  const joao = Promise.all(Array.from({ length: 8 }, () => ask('joao')));
  await ask('ana');
  assert.deepEqual(order, ['joao', 'ana']);
  await joao;
  assert.ok(performance.now() - start > 80, 'três na rajada, cinco no ritmo de um a cada 20 ms');

  const full = new FairTurn({ maxWaiting: 2 });
  const [first, second, third, fourth] = Array.from({ length: 4 }, () => full.take('joao'));
  assert.equal(await fourth, false, 'um em serviço e dois na fila');
  full.close();
  assert.deepEqual(await Promise.all([first, second, third]), [true, false, false]);
  assert.equal(await full.take('ana'), false, 'quem chega depois do encerramento não fica esperando');
});

test('quem desiste sai da fila na hora, e um pedido urgente passa na frente dos outros da mesma chave', async () => {
  const turns = new FairTurn({ maxWaiting: 10, turnMs: 30, burstMs: 0 });
  await turns.take('joao'); // daqui em diante, um a cada 30 ms
  const order = [];
  const ask = (what, opts) => turns.take('joao', opts).then((isMine) => order.push([what, isMine]));
  const gone = new AbortController();
  const all = [ask('desistiu', { signal: gone.signal }), ask('comum'), ask('urgente', { isFirst: true })];
  gone.abort();
  await Promise.all(all);
  assert.deepEqual(order, [['desistiu', false], ['urgente', true], ['comum', true]]);
  assert.equal(await turns.take('joao', { signal: gone.signal }), false);
});

test('o descanso só conta o trabalho da própria chave, e o primeiro pedido pesado não faz esperar', async (t) => {
  let now = 0;
  let cpu = 0;
  const work = (ms) => {
    now += ms;
    cpu += ms;
  };
  const turns = new FairTurn({ maxWaiting: 10, debtMs: 60, now: () => now, cpu: () => cpu });
  t.after(() => turns.close());
  /** Quanto a Ana descansa depois de um pedido que faz isto. */
  const rest = async (request) => {
    await turns.take('ana').then(request);
    await delay(5); // a conta é feita logo depois do pedido
    const ms = turns.line('ana').readyAt - now;
    now += ms;
    return ms;
  };
  setImmediate(() => work(60)); // outra chave ocupa o laço enquanto a Ana espera
  assert.equal(await rest(() => {}), 0);
  assert.equal(await rest(() => work(30)), 0, 'deve os 60 ms');
  assert.equal(await rest(() => work(20)), 40);
  assert.equal(await rest(() => (now += 5_000)), 0, 'o tempo passou, mas o processo estava parado');

  turns.line('joao').readyAt = 1e9; // na fila, e longe da vez
  turns.take('joao');
  assert.equal(await rest(() => work(30)), 60, 'com outra chave na fila, o descanso dobra');
});

test('a chave parada recupera a rajada, e não mais do que ela', async () => {
  let now = 0;
  const turns = new FairTurn({ maxWaiting: 10, turnMs: 20, burstMs: 60, now: () => now });
  /** Quantos pedidos passam sem esperar. */
  const burst = async () => {
    for (let n = 0; ; n++) {
      if (turns.line('ana').readyAt > now) return n;
      await turns.take('ana');
      await delay(5); // a conta é feita logo depois do pedido
    }
  };
  const first = await burst();
  now += 3_600_000;
  assert.equal(await burst(), first);
});
