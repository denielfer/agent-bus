// Limpeza do que venceu: em levas, para ninguém esperar, até o fim, e com o processo ligado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { AgentBusDB } from '../src/db.js';
import { hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { RETENTION_BATCH, expireTx, keepExpiring } from '../src/retention.js';
import { CLI, delay, expireAll, makeClock, tempDir } from './helpers.js';

const DAY = 86_400_000;

function setup(t) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clock = makeClock();
  const conns = [];
  const open = (opts) => {
    const db = new AgentBusDB({ path: dbPath, now: clock.now, ...opts });
    conns.push(db);
    return db;
  };
  t.after(() => {
    conns.forEach((db) => db.close());
    cleanup();
  });
  /** Grava `n` mensagens direto no banco, com estes dias de idade, e devolve o id da última. */
  const fill = (db, n, { days, body = 'x', replyTo = null }) => {
    db.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO messages (thread_id, from_agent, to_agent, body, reply_to, created_at) SELECT 't', 'a', 'b', ?, ?, ? FROM n`,
      )
      .run(n, body, replyTo, db.now() - days * DAY);
    return db.lastMessageId();
  };
  const count = (db, where = '1 = 1') => db.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE ${where}`).get().n;
  const step = (db, gapMs = 0) => db.withTransactionAsync(() => expireTx(db, { gapMs }));
  return { dbPath, clock, open, fill, count, step };
}

test('o temporizador limpa em levas até o fim, e o que vence com o processo ligado também sai', async (t) => {
  const { clock, open, fill, count, step } = setup(t);
  const db = open();
  fill(db, 2 * RETENTION_BATCH + 10, { days: 20 });
  fill(db, 3, { days: 1 });
  assert.equal(await step(db), true);
  assert.equal(count(db), RETENTION_BATCH + 13, 'uma leva por vez');

  t.after(keepExpiring(db, { stepMs: 1, restMs: 20 }));
  for (let i = 0; i < 200 && count(db) > 3; i++) await delay(20);
  assert.equal(count(db), 3);
  clock.advance(14 * DAY);
  for (let i = 0; i < 200 && count(db); i++) await delay(20);
  assert.equal(count(db), 0);
});

test('a leva também para pelo tamanho do texto, e a mensagem muito respondida sai aos poucos', async (t) => {
  const { open, fill, count, step } = setup(t);
  const db = open();
  fill(db, 40, { days: 20, body: 'x'.repeat(1024 * 1024) });
  assert.equal(await step(db), true);
  assert.equal(count(db), 36, '4 MiB por leva');
  await expireAll(db);
  assert.equal(count(db), 0);

  // apagar uma mensagem solta as respostas a ela, e cada uma é regravada
  const asked = fill(db, 1, { days: 20 });
  fill(db, RETENTION_BATCH + 10, { days: 1, replyTo: asked });
  assert.equal(await step(db), true);
  assert.equal(count(db, 'reply_to IS NOT NULL'), 10);
  assert.ok(db.getMessage(asked), 'sai só depois da última resposta');
  await expireAll(db);
  assert.equal(db.getMessage(asked), undefined);
  assert.equal(count(db), RETENTION_BATCH + 10, 'as respostas, que não venceram, ficam');
});

test('o texto vencido sai também dos bytes do arquivo e do -wal', async (t) => {
  const { dbPath, open, fill, count } = setup(t);
  const db = open();
  fill(db, 50, { days: 20, body: 'TEXTO-VENCIDO '.repeat(600) });
  const isOnDisk = () => ['', '-wal'].some((end) => fs.readFileSync(dbPath + end).includes('TEXTO-VENCIDO'));
  assert.ok(isOnDisk());
  t.after(keepExpiring(db, { stepMs: 1 }));
  for (let i = 0; i < 200 && (count(db) || isOnDisk()); i++) await delay(20);
  assert.equal(count(db), 0);
  assert.equal(isOnDisk(), false);
});

test('um processo por vez: se outro acabou de limpar, a leva espera a folga', async (t) => {
  const { open, fill, count, step } = setup(t);
  const [a, b] = [open(), open()];
  fill(a, 3 * RETENTION_BATCH, { days: 20 });
  await step(a);
  assert.equal(await step(b, 60_000), true, 'ainda há o que limpar');
  assert.equal(count(b), 2 * RETENTION_BATCH);
  await step(b);
  assert.equal(count(b), RETENTION_BATCH);
  b.saveSetting('last_expire_at', Date.now() + DAY); // o relógio desta máquina foi atrasado
  await step(b, 60_000);
  assert.equal(count(b), 0);
});

test('o temporizador insiste com o banco ocupado, sobrevive a um erro e para quando mandam', async () => {
  const outcomes = [Object.assign(new Error('ocupado'), { code: 'busy' }), new Error('disco cheio')];
  let calls = 0;
  const logged = [];
  const db = {
    checkpoint: () => {},
    withTransactionAsync: async () => {
      const outcome = outcomes[calls++];
      if (outcome) throw outcome;
      stop(); // no meio de uma leva
      return false;
    },
  };
  const stop = keepExpiring(db, { stepMs: 1, restMs: 5, log: (...a) => logged.push(a.join(' ')) });
  for (let i = 0; i < 100 && calls < 3; i++) await delay(10);
  await delay(40);
  assert.equal(calls, 3);
  assert.deepEqual(logged, ['falha na limpeza do banco: disco cheio'], 'banco ocupado é normal e não vai para o log');
});

for (const args of [[], ['--web', '--port', '0'], ['--http', '--port', '0']]) {
  test(`${args[0] ?? 'cliente MCP'}: limpa enquanto está ligado`, async (t) => {
    const { dbPath, open, fill } = setup(t);
    fs.writeFileSync(peersPath(dbPath), JSON.stringify({ peers: { ana: hashPeerKey(newPeerKey()) } }));
    const db = open({ now: Date.now });
    fill(db, 1, { days: 20 });
    const child = spawn(process.execPath, [CLI, ...args, '--db', dbPath], { stdio: ['pipe', 'ignore', 'ignore'] });
    const exited = once(child, 'exit');
    try {
      for (let i = 0; i < 150 && db.lastMessageId(); i++) await delay(100);
      assert.equal(db.lastMessageId(), 0);
    } finally {
      child.kill(); // antes do fim do teste: o banco aberto impede apagar a pasta no Windows
      await exited;
    }
  });
}
