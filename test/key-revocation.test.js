// Chave retirada ou trocada no peers.json com pedidos abertos no --http: cada um termina com o motivo, e nenhuma mensagem sai.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { KEY_REVOKED, hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { delay, until } from './helpers.js';
import { HttpMcpClient, setupServer } from './http-helpers.js';

/** João registrado, e um jeito de tirar, trocar e devolver a chave dele. */
async function setupRevocation(t, opts) {
  const { srv, db, dbPath, kAna, kJoao, writePeers } = await setupServer(t, opts);
  const joao = new HttpMcpClient(srv.mcpUrl, kJoao);
  await joao.init();
  const name = (await joao.call('register_agent', { name: 'cc' })).data.effective_name;
  const read = (args, init) => {
    const params = { name: 'read_inbox', arguments: { agent_name: name, ...args } };
    return joao.post({ jsonrpc: '2.0', id: joao.nextId++, method: 'tools/call', params }, init);
  };
  const { origin } = new URL(srv.mcpUrl);
  const headers = { Authorization: `Bearer ${kJoao}` };
  const watch = () => fetch(`${origin}/api/watch?agent=${name}&timeout=20&debounce_ms=0`, { headers });
  /** O corpo só termina de chegar quando `finish` é chamado. */
  const check = () => {
    const req = http.request(`${origin}/api/check?agent=${name}`, { method: 'POST', headers });
    req.write('{');
    return { finish: () => req.end('}'), status: once(req, 'response').then(([res]) => res.resume().statusCode) };
  };
  const send = () => db.sendMessageTx({ from: 'human', to: name, body: 'oi', via: 'dashboard' }).id;
  const ana = hashPeerKey(kAna);
  const revoke = () => writePeers({ peers: { ana } });
  const rotate = () => writePeers({ peers: { ana, joao: hashPeerKey(newPeerKey()) } });
  const restore = () => writePeers({ peers: { ana, joao: hashPeerKey(kJoao) } });
  return { srv, db, dbPath, joao, name, read, watch, check, send, revoke, rotate, restore };
}

for (const [change, by, heartbeatIntervalMs] of [['retirada', 'a próxima mensagem', 60_000], ['trocada', 'a manutenção', 50]]) {
  test(`chave ${change} com pedidos abertos: ${by} os encerra com o motivo, e nada sai`, async (t) => {
    const { srv, db, read, watch, check, send, revoke, rotate } = await setupRevocation(t, { heartbeatIntervalMs });
    let arrived = 0;
    srv.server.on('request', () => arrived++);
    const waiting = [read({ wait_seconds: 20 }), read({ wait_seconds: 20 }, { accept: 'application/json' }), watch()];
    const uploading = check();
    await until(() => arrived === 4);
    await delay(150); // o primeiro já virou SSE: não há mais status para mandar
    const start = performance.now();
    if (change === 'trocada') rotate();
    else revoke();
    const id = by === 'a manutenção' ? null : send();
    uploading.finish();
    const [stream, json, watched] = await Promise.all(waiting);
    assert.equal(stream.sse, true);
    assert.equal(stream.json.error.message, KEY_REVOKED);
    assert.deepEqual([json.status, json.json.error], [401, KEY_REVOKED]);
    assert.equal(watched.status, 401);
    assert.equal(await uploading.status, 401);
    assert.ok(performance.now() - start < 10_000, 'sem esperar o prazo de cada um');
    if (id) assert.equal(db.getMessage(id).read_at, null);
  });
}

test('peers.json apagado de vez: a manutenção encerra o que estava aberto', async (t) => {
  const { dbPath, read, watch } = await setupRevocation(t, { heartbeatIntervalMs: 50 });
  const waiting = [read({ wait_seconds: 20 }), watch()];
  await delay(150);
  fs.rmSync(peersPath(dbPath));
  const [reading, watched] = await Promise.all(waiting);
  assert.equal(reading.json.error.message, 'sessão encerrada');
  assert.equal(watched.status, 401);
});

test('chave retirada com um envio à espera do banco: ele não sai', async (t) => {
  const { db, dbPath, joao, name, revoke } = await setupRevocation(t, { heartbeatIntervalMs: 60_000 });
  const other = new DatabaseSync(dbPath);
  let sending;
  try {
    other.exec('BEGIN IMMEDIATE');
    sending = joao.post({ jsonrpc: '2.0', id: 90, method: 'tools/call', params: { name: 'send_message', arguments: { from: name, to: 'human', body: 'x' } } });
    await delay(150);
    revoke();
  } finally {
    other.close();
  }
  await sending;
  assert.equal(db.countMessages(), 0);
});

test('peers.json editado entre a leitura e a resposta: ilegível ou ausente, a mensagem sai; sem a chave, ela volta à caixa', async (t) => {
  const { db, dbPath, read, send, revoke, restore } = await setupRevocation(t, { heartbeatIntervalMs: 60_000 });
  const claim = db.claimInboxTx.bind(db);
  const readDuring = async (edit) => {
    const id = send();
    t.mock.method(db, 'claimInboxTx', (...args) => {
      const rows = claim(...args);
      edit();
      return rows;
    });
    const { status } = await read({});
    return { status, isRead: () => db.getMessage(id).read_at !== null };
  };
  // um editor no meio da gravação: alguns truncam o arquivo, outros o trocam de nome e criam outro
  for (const edit of [() => fs.writeFileSync(peersPath(dbPath), '{"peers":'), () => fs.rmSync(peersPath(dbPath))]) {
    const editing = await readDuring(edit);
    assert.deepEqual([editing.status, editing.isRead()], [200, true]);
    restore();
  }
  const revoked = await readDuring(revoke);
  assert.equal(revoked.status, 401);
  await until(() => !revoked.isRead());
});
