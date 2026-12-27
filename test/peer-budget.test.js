// Contas de cada chave no --http (peer-budget.js), sem rede: pedidos abertos, memória e envios.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PeerBudget, SEND_LIMITS } from '../src/peer-budget.js';

const MIB = 1024 * 1024;
const response = () => Object.assign(new EventEmitter(), { closed: false });
const close = (res) => {
  res.closed = true;
  res.emit('close');
};

test('pedidos abertos e memória têm teto por chave e voltam quando a resposta fecha', () => {
  const budget = new PeerBudget({ heapLimit: 64 * MIB, maxOpen: 2 }); // 16 MiB por chave, 32 no total e 1 garantido
  const [a, b] = [response(), response()];
  assert.equal(budget.open('joao', a), true);
  assert.equal(budget.open('joao', b), true);
  assert.equal(budget.open('joao', response()), false);
  assert.equal(budget.open('ana', response()), true, 'o teto é de cada chave');
  close(a);
  assert.equal(budget.open('joao', response()), true);

  const resize = budget.hold('joao', 15 * MIB, response());
  assert.equal(budget.hold('joao', 2 * MIB, response()), null);
  resize(1 * MIB); // o corpo era menor que o reservado
  const second = response();
  assert.ok(budget.hold('joao', 15 * MIB, second));
  assert.ok(budget.hold('ana', 16 * MIB, response()));
  assert.equal(budget.hold('bia', 2 * MIB, response()), null, 'todas as chaves juntas também têm teto');
  assert.ok(budget.hold('bia', MIB, response()), 'mas ele não para quem usa pouco');
  close(second);
  assert.ok(budget.hold('bia', 2 * MIB, response()));

  const large = new PeerBudget({ heapLimit: 8_192 * MIB });
  assert.equal(large.hold('joao', 257 * MIB, response()), null, 'com memória de sobra, o teto é fixo');
});

test('a cota de envio soma os nomes da chave, por mensagens e por bytes, e volta no fim da janela', () => {
  let now = 0;
  const budget = new PeerBudget({ now: () => now });
  const [short, day] = SEND_LIMITS;
  const refused = { code: 'quota_exceeded' };
  budget.countSend('joao', 10)(); // recusado depois: a conta é desfeita
  for (let i = 0; i < short.messages; i++) budget.countSend('joao', 10);
  assert.throws(() => budget.countSend('joao', 10), refused);
  budget.countSend('ana', 10);

  now += short.windowMs;
  budget.countSend('joao', short.bytes);
  assert.throws(() => budget.countSend('joao', 1), refused, 'poucas mensagens, mas grandes');

  // o teto do dia vale por cima do de cinco minutos
  let sent = short.bytes;
  for (; sent + short.bytes <= day.bytes; sent += short.bytes) {
    now += short.windowMs;
    budget.countSend('joao', short.bytes - 10 * short.messages);
  }
  now += short.windowMs;
  assert.throws(() => budget.countSend('joao', short.bytes), refused);
  now += day.windowMs;
  budget.countSend('joao', short.bytes);
});

test('guardar os envios para o fim de uma janela não dá o dobro na virada para a outra', () => {
  let now = 0;
  const budget = new PeerBudget({ now: () => now });
  const [{ windowMs, messages }] = SEND_LIMITS;
  const sendAll = () => {
    for (let n = 0; ; n++) {
      try {
        budget.countSend('joao', 1);
      } catch {
        return n;
      }
    }
  };
  budget.countSend('joao', 1);
  now += 0.9 * windowMs;
  assert.equal(sendAll(), messages - 1);
  now += 0.2 * windowMs;
  assert.equal(sendAll(), 1);
});
