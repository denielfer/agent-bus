// Sessões e códigos de login do painel (web-sessions.js), sem rede.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSessions } from '../src/web-sessions.js';

function setup(opts) {
  const clock = { now: 0 };
  const ended = [];
  const sessions = new WebSessions({ onEnd: (s) => ended.push(s), now: () => clock.now, ...opts });
  return { sessions, clock, ended };
}

test('o código vale por um minuto; vencido, não abre sessão', () => {
  const { sessions, clock } = setup();
  const [inTime, late] = [sessions.newCode(), sessions.newCode()];
  clock.now = 60_000;
  assert.ok(sessions.has(sessions.redeem(inTime).session));
  clock.now = 60_001;
  assert.deepEqual(sessions.redeem(late), {});
  assert.deepEqual(sessions.redeem(inTime), { isUsed: true, hasEnded: true }, 'o segundo uso é notado mesmo depois do prazo');
});

test('sessões e códigos não crescem sem fim: sai o mais antigo, e o código que sai leva a sessão que abriu', () => {
  const { sessions, ended } = setup({ maxKept: 2 });
  const [a, b, c] = [sessions.open(), sessions.open(), sessions.open()];
  assert.deepEqual([a, b, c].map((s) => sessions.has(s)), [false, true, true]);
  assert.deepEqual(ended, [a]);

  const { session } = sessions.redeem(sessions.newCode()); // no lugar de b
  sessions.newCode();
  assert.ok(sessions.has(session));
  sessions.newCode();
  assert.ok(!sessions.has(session), 'sem o código guardado, um segundo uso não a derrubaria');
});
