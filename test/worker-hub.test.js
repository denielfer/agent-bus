// Hub do worker remoto: um worker simulado fala HTTP com o --http real, e quem pede o run usa a sessão do bus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { request } from 'node:http';
import path from 'node:path';
import { AgentBusDB, REMOTE_CLAIM_GRACE_MS, hashRunToken, runLogPath } from '../src/db.js';
import { hashPeerKey, newPeerKey, validatePeers } from '../src/peers.js';
import { LOG_CHUNK_BYTES, LOG_FILE_MAX_BYTES } from '../src/run-log.js';
import { normalizeCatalog } from '../src/worker-catalog.js';
import { WORKER_ONLINE_MS } from '../src/worker-runs.js';
import { delay, until } from './helpers.js';
import { setupHub } from './worker-helpers.js';

const LAUNCHER = { provider: 'claude-code', timeout_s: 60, max_concurrent: 2, max_per_day: 20, allowed_callers: ['@claude-code'], allowed_owners: ['local'] };
const catalogOf = (over = {}) => ({ max_concurrent: 2, max_per_day: 50, launchers: { claude: { ...LAUNCHER, ...over } } });
const code = (c) => (err) => {
  assert.equal(err.code, c, err.message);
  return true;
};

async function setup(t, opts) {
  const hub = await setupHub(t, opts);
  const { keys } = hub;

  const http = async (method, url, token, body) => {
    const res = await fetch(new URL(url, hub.baseUrl), {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const worker = (id = 'oficina') => {
    const instance_id = randomBytes(8).toString('hex');
    return {
      hello: (catalog = catalogOf(), extra = {}) => http('POST', '/api/worker/hello', keys[id], { protocol: 1, version: 'teste', instance_id, catalog, ...extra }),
      claim: (lease = randomBytes(32).toString('hex')) =>
        http('POST', '/api/worker/claim', keys[id], { instance_id, lease_hash: hashRunToken(lease) }).then((r) => ({ ...r, lease, id: r.body?.run_id })),
    };
  };
  const run = ({ id, lease }) => ({
    get: () => http('GET', `/api/run/${id}`, lease),
    post: (action, body = {}) => http('POST', `/api/run/${id}/${action}`, lease, body),
    log: (offset, text) => http('POST', `/api/run/${id}/log?offset=${offset}`, lease, Buffer.from(text)),
  });
  return { ...hub, http, worker, run };
}

test('ciclo completo: hello, pedido, claim, execução e resposta a quem pediu', async (t) => {
  const { worker, run, caller, db } = await setup(t);
  const w = worker();
  assert.equal((await w.hello()).status, 200);
  const c = await caller();

  const waiting = w.claim(); // o worker já espera quando o pedido chega
  const started = await c.start({ task: 'conte até 3' });
  assert.equal(started.worker, 'oficina');
  const got = await waiting;
  assert.equal(got.id, started.run_id);

  const r = run(got);
  const { body: job } = await r.get();
  assert.equal(job.task, 'conte até 3');
  assert.deepEqual(job.caller, { name: c.name, base_name: 'claude-code', provider: 'claude-code', owner: 'local' });
  assert.ok(job.remaining_ms > 50_000 && job.remaining_ms <= 60_000);

  assert.equal((await r.post('started')).body.status, 'running');
  assert.equal((await r.post('beat')).body.active, true);
  assert.equal((await r.post('finish', { status: 'done', exit_code: 0, reply: '1, 2, 3' })).body.already_finished, false);
  // a resposta do finish se perdeu e o runner repetiu
  assert.deepEqual((await r.post('finish', { status: 'done', exit_code: 0, reply: '1, 2, 3' })).body, { status: 'done', already_finished: true });

  const inbox = await c.inbox();
  assert.equal(inbox.length, 1, 'uma resposta só');
  assert.equal(inbox[0].body, '1, 2, 3');
  assert.equal(inbox[0].from, started.agent_name);
  assert.equal(inbox[0].reply_to, started.task_message_id);
  assert.equal(db.getRun(got.id).closed_by, 'worker');
});

test('a tarefa conta como lida quando o agente remoto começa ou responde, e só então', async (t) => {
  const { worker, run, caller, db } = await setup(t);
  const w = worker();
  await w.hello();
  const c = await caller();
  const next = async () => {
    const { task_message_id: taskId } = await c.start();
    return { r: run(await w.claim()), isRead: () => db.getMessage(taskId).read_at !== null };
  };

  const normal = await next();
  assert.equal(normal.isRead(), false, 'entregue ao worker, mas o agente ainda não subiu');
  await normal.r.post('started');
  assert.equal(normal.isRead(), true);

  const lostStart = await next(); // o aviso de início não chegou ao hub
  await lostStart.r.post('finish', { status: 'done', exit_code: 0, reply: 'pronto' });
  assert.equal(lostStart.isRead(), true);

  const neverRan = await next();
  await neverRan.r.post('finish', { status: 'failed' });
  assert.equal(neverRan.isRead(), false);
});

test('claim: cada run sai uma vez; repetir o lease devolve o mesmo; sem run, 204', async (t) => {
  const { worker, caller } = await setup(t);
  const w = worker();
  await w.hello();
  const c = await caller();
  const { run_id: id } = await c.start();
  const [a, b] = await Promise.all([w.claim(), w.claim()]);
  assert.deepEqual([a.status, b.status].sort(), [200, 204]);
  const won = a.status === 200 ? a : b;
  assert.equal(won.id, id);
  assert.equal((await w.claim(won.lease)).id, id, 'a resposta do claim pode ter se perdido');
});

test('cada credencial só abre as próprias rotas, e um lease não mexe em outro run', async (t) => {
  const { worker, run, caller, keys, http } = await setup(t);
  const w = worker();
  await w.hello();
  const other = worker('estudio');
  await other.hello();
  const c = await caller();
  await c.start();
  await c.start();
  assert.equal((await other.claim()).status, 204, 'run de outro worker não aparece');
  const one = await w.claim();
  const two = await w.claim();

  assert.equal((await http('POST', '/api/worker/hello', keys.ana, {})).status, 403);
  assert.equal((await http('POST', '/mcp', keys.oficina, {})).status, 403);
  assert.equal((await http('GET', '/api/check?provider=claude-code', keys.oficina)).status, 403);
  assert.equal((await http('POST', '/api/worker/claim', one.lease, {})).status, 401);
  assert.equal((await http('GET', `/api/run/${one.id}`, keys.oficina)).status, 401);
  assert.equal((await run({ id: two.id, lease: one.lease }).post('finish', { status: 'done' })).status, 401);
  assert.equal((await run(two).get()).body.active, true);
});

test('o tempo de uma recusa não diz quais runs existem: a busca é pelo hash do lease, com índice, também num banco antigo', async (t) => {
  const { db, http } = await setup(t);
  db.db.exec('DROP INDEX IF EXISTS idx_runs_lease; ALTER TABLE runs DROP COLUMN lease_hash'); // como numa versão anterior
  new AgentBusDB({ path: db.path }).close();
  const stmt = t.mock.method(db, 'stmt');
  assert.equal((await http('GET', '/api/run/1', 'x'.repeat(43))).status, 401);
  const queries = stmt.mock.calls.map((c) => c.arguments[0]).filter((sql) => !/status IN/.test(sql)); // fora as da manutenção periódica
  const plans = queries.map((sql) => db.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join('; '));
  assert.deepEqual(plans, ['SEARCH runs USING INDEX idx_runs_lease (lease_hash=?)']);
});

test('quem não pode usar recebe a mesma recusa para worker ligado, desligado ou inexistente', async (t) => {
  const { worker, caller, db } = await setup(t);
  await worker().hello();
  const allowed = await caller();
  const refusal = async (c, args) => {
    const err = await c.start(args).then(() => assert.fail('devia recusar'), (e) => e);
    return { code: err.code, message: err.message.replaceAll(args.worker, '<worker>'), extra: err.extra };
  };
  const ageWorker = () => db.db.prepare('UPDATE workers SET last_seen_at = last_seen_at - ?').run(WORKER_ONLINE_MS);

  const provider = await caller('antigravity');
  const owner = await caller('claude-code', { owner: 'ana', namePrefix: 'ana' });
  for (const c of [provider, owner]) {
    const online = await refusal(c, { worker: 'oficina' });
    assert.equal(online.code, 'unknown_launcher');
    assert.deepEqual(await refusal(c, { worker: 'nao-existe' }), online);
  }
  ageWorker();
  assert.equal((await refusal(provider, { worker: 'oficina' })).code, 'unknown_launcher');
  assert.equal((await refusal(allowed, { worker: 'oficina' })).code, 'worker_offline');
});

test('uma instância por chave: a segunda é recusada, e o takeover tira a primeira', async (t) => {
  const { worker } = await setup(t);
  const first = worker();
  const second = worker();
  await first.hello();
  assert.equal((await second.hello()).status, 409);
  assert.equal((await second.hello(catalogOf(), { takeover: true })).status, 200);
  assert.equal((await first.claim()).status, 409);
});

test('o motivo da falha chega a quem pediu, inclusive quando ninguém pega o run', async (t) => {
  const { worker, run, caller, db } = await setup(t);
  const w = worker();
  await w.hello();
  const c = await caller();
  await c.start();
  const refused = await w.claim();
  assert.equal((await run(refused).post('finish', { status: 'failed', reason: 'texto livre' })).status, 400);
  assert.equal((await run(refused).post('finish', { status: 'failed', reason: 'refused_by_worker' })).status, 200);

  const { run_id: lost } = await c.start();
  db.db.prepare('UPDATE runs SET created_at = created_at - ? WHERE id = ?').run(REMOTE_CLAIM_GRACE_MS, lost);
  await delay(5);
  db.reconcileRuns();

  const bodies = (await c.inbox()).map((m) => m.body);
  assert.equal(bodies.length, 2);
  assert.match(bodies[0], /recusou pelas regras dele/);
  assert.match(bodies[1], /não pegou o run a tempo/);
});

test('o runner vê o cancelamento na batida, e o run cancelado antes do claim não é entregue', async (t) => {
  const { worker, run, caller, db } = await setup(t);
  const w = worker();
  await w.hello();
  const c = await caller();
  await c.start();
  const got = await w.claim();
  await run(got).post('started');
  db.requestCancel(got.id);
  assert.equal((await run(got).post('beat')).body.cancel_requested, true);
  await run(got).post('finish', { status: 'cancelled' });

  db.requestCancel((await c.start()).run_id);
  assert.equal((await w.claim()).status, 204);
});

test('log: o hub junta os blocos em ordem, diz de onde continuar e só aceita com o run ativo', async (t) => {
  const { worker, run, caller, db, dir } = await setup(t);
  const w = worker();
  await w.hello();
  const file = runLogPath(path.join(dir, 'bus.db'), 1);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, 'run 1 de um banco que foi apagado');
  await (await caller()).start();
  const got = await w.claim();
  assert.equal(got.id, 1);
  const r = run(got);

  assert.deepEqual((await r.log(0, 'olá, ')).body, { size: 6 }, 'em bytes');
  assert.equal((await r.log(0, 'olá, ')).status, 200, 'o primeiro bloco pode vir de novo');
  const repeated = await r.log(3, 'x');
  assert.equal(repeated.status, 409);
  assert.deepEqual(repeated.body, { size: 6 });
  assert.equal((await r.log(6, 'mundo')).status, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), 'olá, mundo');

  for (const bad of ['', '-1', '1.5', 'x']) assert.equal((await r.log(bad, 'x')).status, 400, bad);
  assert.equal((await r.log(11, 'x'.repeat(LOG_CHUNK_BYTES + 1))).status, 413, 'bloco grande demais');
  assert.equal((await r.log(LOG_FILE_MAX_BYTES, 'x')).status, 413, 'teto do arquivo');
  assert.equal((await run({ id: got.id, lease: 'x'.repeat(43) }).log(11, 'x')).status, 401);

  await r.post('finish', { status: 'failed', exit_code: 1 });
  assert.equal((await r.log(11, 'depois do fim')).status, 409);
  assert.equal((await r.log(11, 'x'.repeat(LOG_CHUNK_BYTES + 1))).status, 409, 'recusa antes de ler');
  assert.equal(fs.readFileSync(file, 'utf8'), 'olá, mundo');
  const notice = db.recentMessages({ limit: 1 })[0].body;
  assert.match(notice, /O log fica no dashboard/);
});

test('chave revogada: o claim em espera cai e o run ativo é fechado', async (t) => {
  const { worker, run, caller, peers, writePeers, db } = await setup(t);
  const w = worker();
  await w.hello();
  const c = await caller();
  await c.start();
  const got = await w.claim();
  await run(got).post('started');
  const waiting = w.claim();
  await delay(50);
  writePeers({ ana: peers.ana, estudio: peers.estudio });

  assert.equal((await waiting).status, 401);
  assert.equal((await run(got).post('beat')).body.active, false, 'o runner fica sabendo e para o agente');
  assert.equal(db.getRun(got.id).reason, 'worker_revoked');
  assert.match((await c.inbox())[0].body, /permissão do worker foi retirada/);
});

/** Pedidos com o corpo pela metade: cada um só termina de chegar quando a função devolvida é chamada. */
async function halfSent({ srv, baseUrl }, ...requests) {
  let arrived = 0;
  srv.server.on('request', () => arrived++);
  const finishers = requests.map(([url, token, body]) => {
    const req = request(new URL(url, baseUrl), { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
    const text = JSON.stringify(body);
    req.write(text.slice(0, 5));
    return async () => {
      req.end(text.slice(5));
      const [res] = await once(req, 'response');
      return res.resume().statusCode;
    };
  });
  await until(() => arrived === requests.length);
  return finishers;
}

test('chave trocada com hello e claim pela metade: nenhum dos dois vale', async (t) => {
  const hub = await setup(t);
  const { http, caller, keys, peers, writePeers } = hub;
  const me = { instance_id: 'instancia-atual' };
  const helloBody = { protocol: 1, version: 'teste', catalog: catalogOf() };
  await http('POST', '/api/worker/hello', keys.oficina, { ...helloBody, ...me });
  const [finishClaim, finishHello] = await halfSent(
    hub,
    ['/api/worker/claim', keys.oficina, { ...me, lease_hash: hashRunToken('lease de quem tinha a chave') }],
    ['/api/worker/hello', keys.oficina, { ...helloBody, instance_id: 'outra-instancia', takeover: true }],
  );

  writePeers({ ...peers, oficina: { ...peers.oficina, hash: hashPeerKey(newPeerKey()) } });
  const c = await caller();
  await c.start();
  assert.equal(await finishClaim(), 401);
  assert.equal(await finishHello(), 401);
});

test('peers.json ausente por um instante não derruba o worker nem o run; retirado de verdade, nem a resposta a caminho entra', async (t) => {
  const hub = await setup(t, { heartbeatIntervalMs: 60_000 });
  const { worker, run, caller, peers, writePeers, removePeers, db } = hub;
  const w = worker();
  await w.hello();
  const c = await caller();
  await c.start();
  const got = await w.claim();
  const r = run(got);
  await r.post('started');

  removePeers(); // um editor entre apagar o arquivo e gravar o novo
  assert.deepEqual([(await r.post('beat')).status, (await w.claim()).status], [503, 503], 'o worker e o runner tentam de novo');
  writePeers(peers);
  assert.equal((await r.post('beat')).body.active, true);

  const [finish] = await halfSent(hub, [`/api/run/${got.id}/finish`, got.lease, { status: 'done', exit_code: 0, reply: 'DE QUEM JÁ SAIU' }]);
  writePeers({ ana: peers.ana, estudio: peers.estudio });
  await finish();
  assert.equal(db.getRun(got.id).reason, 'worker_revoked');
  assert.match((await c.inbox())[0].body, /permissão do worker foi retirada/);
});

test('o worker também tem teto de pedidos abertos e de itens por corpo', async (t) => {
  const { srv, worker, run, caller } = await setup(t, { limits: { maxOpen: 1 } });
  const w = worker();
  assert.equal((await w.hello()).status, 200);
  await (await caller()).start();
  const got = await w.claim();
  const arrived = once(srv.server, 'request');
  const waiting = w.claim(); // ocupa a única vaga
  await arrived;
  assert.equal((await w.hello()).status, 429);
  assert.equal((await run(got).post('beat')).status, 429, 'com o lease também');
  assert.equal((await waiting).status, 204);
  assert.equal((await w.hello(catalogOf(), { x: Array(20_000).fill(0) })).status, 400);
});

test('ritmo por chave vale para o worker, com a chave ou com o lease; o corpo que a rota não usa não é lido', async (t) => {
  const { srv, baseUrl, worker, run, caller } = await setup(t, { limits: { turnMs: 30, burstMs: 0 } });
  const w = worker();
  await w.hello();
  await (await caller()).start();
  const got = await w.claim();
  const asks = { hello: () => w.hello(), run: () => run(got).get(), beat: () => run(got).post('beat'), log: () => run(got).log(0, 'x') };
  for (const [name, ask] of Object.entries(asks)) {
    const start = performance.now();
    await Promise.all(Array.from({ length: 5 }, ask));
    assert.ok(performance.now() - start >= 100, name);
  }

  const size = 4 * 1024 * 1024;
  const read = once(srv.server, 'connection').then(async ([socket]) => {
    await once(socket, 'close');
    return socket.bytesRead;
  });
  const headers = { Authorization: `Bearer ${got.lease}`, 'Content-Length': size, Connection: 'keep-alive' };
  const beat = request(`${baseUrl}/api/run/${got.id}/beat`, { method: 'POST', agent: false, headers });
  beat.on('error', () => {});
  beat.write(Buffer.alloc(size));
  assert.ok((await read) < size / 4);
});

test('blocos cheios do log não gastam o ritmo do worker', async (t) => {
  const { worker, run, caller } = await setup(t, { limits: { turnMs: 1_000, burstMs: 10_000 } });
  const w = worker();
  await w.hello();
  await (await caller()).start();
  const r = run(await w.claim());
  const start = performance.now();
  for (let i = 0; i < 20; i++) assert.equal((await r.log(i * LOG_CHUNK_BYTES, 'x'.repeat(LOG_CHUNK_BYTES))).status, 200);
  assert.ok(performance.now() - start < 8_000, 'no ritmo, a segunda metade levaria dez segundos');
  const again = await r.log(0, 'x'.repeat(LOG_CHUNK_BYTES));
  assert.equal(again.status, 409, 'sem recomeçar o arquivo, ninguém grava no disco sem parar');
  assert.deepEqual(again.body, { size: 20 * LOG_CHUNK_BYTES });
});

test('a tarefa que o worker pede e não lê conta na memória da chave dele', async (t) => {
  const { baseUrl, db, worker, caller } = await setup(t, { limits: { heapLimit: 160 * 1024 * 1024 } }); // 40 MiB por chave
  const w = worker();
  await w.hello();
  await (await caller()).start();
  const got = await w.claim();
  db.db.prepare('UPDATE messages SET body = ? WHERE id = (SELECT task_message_id FROM runs WHERE id = ?)').run('\u0001'.repeat(2_000_000), got.id); // 12 MB no JSON: mais do que o sistema guarda de uma conexão que ninguém lê
  const headers = { Authorization: `Bearer ${got.lease}` };
  const reqs = Array.from({ length: 6 }, () => request(`${baseUrl}/api/run/${got.id}`, { agent: false, headers }));
  const statuses = await Promise.all(reqs.map(async (req) => {
    req.on('error', () => {}).end();
    return (await once(req, 'response'))[0].statusCode;
  }));
  for (const req of reqs) req.destroy();
  assert.deepEqual(statuses.sort(), [200, 200, 200, 429, 429, 429]);
});

test('mensagem para o agente remoto é recusada: ele não lê o bus', async (t) => {
  const { worker, caller } = await setup(t);
  await worker().hello();
  const c = await caller();
  const { agent_name: agent } = await c.start();
  await assert.rejects(() => c.send(agent), code('run_recipient_remote'));
});

test('catálogo e peers.json: recusa o que o worker não deve publicar e chave com as duas permissões', () => {
  assert.equal(normalizeCatalog(catalogOf()).launchers.claude.timeout_s, 60);
  for (const over of [{ command: 'C:\\x.exe' }, { timeout_s: 1 }, { allowed_owners: [] }, { allowed_callers: ['@inexistente'] }, { provider: undefined }]) {
    assert.throws(() => normalizeCatalog(catalogOf(over)), { code: 'invalid_catalog' });
  }
  const hash = hashPeerKey(newPeerKey());
  assert.throws(() => validatePeers({ peers: { oficina: { hash, allow_worker: true, allow_start_agent: true } } }), { code: 'invalid_peers' });
});
