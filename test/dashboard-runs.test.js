// Dashboard (painel Runs): /api/runs, /api/runs/:id/log, POST /api/runs/:id/stop, CSRF, SSE e o run na lista de conversas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { AgentBusDB, hashRunToken, runLogPath } from '../src/db.js';
import { BusSession } from '../src/tools.js';
import { createWebServer } from '../src/web-server.js';
import { activityHint, renderConversation, runHeadline } from '../src/dashboard-render.js';
import { delay, tempDir } from './helpers.js';

const TOKEN = 'b'.repeat(48);

async function setup(t) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const web = await createWebServer({ db, port: 0, token: TOKEN, sseIntervalMs: 40 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker, { pollMs: 10 });
  const callerName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  t.after(async () => {
    await web.close();
    db.close();
    cleanup();
  });
  const { host, origin } = web;
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const request = (opts = {}) =>
    new Promise((resolve, reject) => {
      const { method = 'GET', path: p = '/', headers = {}, body } = opts;
      const req = http.request({ host: '127.0.0.1', port: web.port, method, path: p, headers: { host, ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            /* texto puro */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  const cookie = (await request({ path: `/?t=${TOKEN}` })).headers['set-cookie'][0].split(';')[0];

  const makeRun = ({ launcher = 'claude', caller = callerName, status = 'running', wrapperPid = process.pid } = {}) =>
    db.txSync(() => {
      const r = db.createRunTx({
        launcher,
        caller,
        callerBrokerId: broker.broker_id,
        provider: 'claude-code',
        tokenHash: hashRunToken(`tok-${Math.random()}`),
      });
      const m = db.sendMessageTx({
        from: caller,
        to: r.agent_name,
        body: 'tarefa',
        kind: 'request',
        via: 'mcp',
        provider: 'antigravity',
      });
      db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
      if (status === 'running') db.markRunStarted(r.id, { wrapperPid, childPid: null });
      else if (status !== 'starting') db.finishRun(r.id, { status, exitCode: status === 'done' ? 0 : 1 });
      return db.getRun(r.id);
    });

  return { dir, dbPath, db, web, session, callerName, host, origin, cookie, bearer, request, makeRun };
}

test('/api/state e /api/runs listam runs sem vazar token_hash nem caller_broker_id e reconciliam wrapper morto', async (t) => {
  const { db, request, bearer, makeRun } = await setup(t);
  const aliveRun = makeRun({ status: 'running', wrapperPid: process.pid });
  const deadRun = makeRun({ status: 'running', wrapperPid: 999_999_999 });

  const st = await request({ path: '/api/state', headers: bearer });
  assert.equal(st.status, 200);
  assert.equal(st.json.runs.length, 2);
  for (const r of st.json.runs) {
    assert.equal('token_hash' in r, false);
    assert.equal('caller_broker_id' in r, false);
  }
  const byId = new Map(st.json.runs.map((r) => [r.id, r]));
  assert.equal(byId.get(aliveRun.id).status, 'running');
  assert.equal(byId.get(deadRun.id).status, 'failed', 'wrapper morto deve ser reconciliado para failed');
  assert.equal(db.getRun(deadRun.id).status, 'failed');

  const apiRuns = await request({ path: '/api/runs', headers: bearer });
  assert.equal(apiRuns.status, 200);
  assert.equal(apiRuns.json.runs.length, 2);
});

test('GET /api/runs/:id/log serve text/plain com nosniff, exige auth e bloqueia caminho fora de run-logs/', async (t) => {
  const { dir, dbPath, db, request, bearer, makeRun } = await setup(t);
  const run = makeRun({ status: 'done' });
  const lp = runLogPath(dbPath, run.id);
  fs.mkdirSync(path.dirname(lp), { recursive: true });
  fs.writeFileSync(lp, 'linha 1\n<script>alert(1)</script>\n', 'utf8');

  assert.equal((await request({ path: `/api/runs/${run.id}/log` })).status, 403, 'sem auth');

  const ok = await request({ path: `/api/runs/${run.id}/log`, headers: bearer });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(ok.headers['x-content-type-options'], 'nosniff');
  assert.equal(ok.text, 'linha 1\n<script>alert(1)</script>\n');

  assert.equal((await request({ path: '/api/runs/99999/log', headers: bearer })).status, 404);
  assert.equal((await request({ path: `/api/runs/${run.id}/log`, method: 'POST', headers: bearer })).status, 405);

  // Path traversal: adultera log_path no banco para um arquivo fora de run-logs/. O dashboard recalcula o
  // caminho pelo id (nunca lê o log_path gravado), então continua servindo o log de verdade.
  const outside = path.join(dir, 'segredo.txt');
  fs.writeFileSync(outside, 'SEGREDO', 'utf8');
  db.stmt('UPDATE runs SET log_path = ? WHERE id = ?').run(outside, run.id);
  const blocked = await request({ path: `/api/runs/${run.id}/log`, headers: bearer });
  assert.equal(blocked.status, 200);
  assert.ok(!blocked.text.includes('SEGREDO'), 'arquivo fora de run-logs/ nunca pode ser lido');
  // log_path gravado com outra grafia do caminho (outro processo abriu o banco como c:\... no Windows)
  db.stmt('UPDATE runs SET log_path = ? WHERE id = ?').run(lp.toUpperCase(), run.id);
  const runs = await request({ path: '/api/runs', headers: bearer });
  assert.equal(runs.json.runs.find((r) => r.id === run.id).has_log, true);
  // log_path gravado apontando para o log de OUTRO run (dentro de run-logs): serve o do próprio id
  const outro = runLogPath(dbPath, 99);
  fs.writeFileSync(outro, 'LOG DE OUTRO RUN', 'utf8');
  db.stmt('UPDATE runs SET log_path = ? WHERE id = ?').run(outro, run.id);
  assert.equal((await request({ path: `/api/runs/${run.id}/log`, headers: bearer })).text, 'linha 1\n<script>alert(1)</script>\n');
  // sem o arquivo do próprio id: has_log false e 404, mesmo com o do outro run existindo
  fs.unlinkSync(lp);
  const semLog = await request({ path: '/api/runs', headers: bearer });
  assert.equal(semLog.json.runs.find((r) => r.id === run.id).has_log, false);
  assert.equal((await request({ path: `/api/runs/${run.id}/log`, headers: bearer })).status, 404);
});

test('POST /api/runs/:id/stop exige CSRF (Origin/Sec-Fetch-Site), pede cancelamento e tem fallback para wrapper morto', async (t) => {
  const { db, session, callerName, request, cookie, origin, bearer, makeRun } = await setup(t);
  const active = makeRun({ status: 'running', wrapperPid: process.pid });

  assert.equal((await request({ method: 'GET', path: `/api/runs/${active.id}/stop`, headers: bearer })).status, 405);
  assert.equal((await request({ method: 'POST', path: `/api/runs/${active.id}/stop`, headers: { cookie } })).status, 403, 'cookie sem Origin');
  assert.equal(
    (await request({ method: 'POST', path: `/api/runs/${active.id}/stop`, headers: { cookie, origin: origin.replace(/\d+$/, '9999') } })).status,
    403,
    'Origin de outra porta',
  );
  assert.equal(
    (await request({ method: 'POST', path: `/api/runs/${active.id}/stop`, headers: { cookie, origin, 'sec-fetch-site': 'cross-site' } })).status,
    403,
  );

  const ok = await request({ method: 'POST', path: `/api/runs/${active.id}/stop`, headers: { cookie, origin, 'sec-fetch-site': 'same-origin' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.requested, true);
  assert.ok(db.getRun(active.id).cancel_requested_at > 0);

  // Fallback: wrapper já morreu → marca cancelled e grava resposta sintética.
  const dead = makeRun({ status: 'running', wrapperPid: 999_999_999 });
  const fb = await request({ method: 'POST', path: `/api/runs/${dead.id}/stop`, headers: bearer });
  assert.equal(fb.status, 200);
  assert.equal(fb.json.run.status, 'cancelled');
  const inbox = await session.call('read_inbox', { agent_name: callerName });
  assert.ok(inbox.messages.some((m) => m.reply_to === dead.task_message_id && m.via === 'broker' && /cancelled/.test(m.body)));

  // Run remoto que nenhum worker pegou: não há runner para avisar, fecha na hora.
  const remote = makeRun({ status: 'starting', wrapperPid: null });
  db.db.prepare("UPDATE runs SET worker_id = 'oficina' WHERE id = ?").run(remote.id);
  const rs = await request({ method: 'POST', path: `/api/runs/${remote.id}/stop`, headers: bearer });
  assert.equal(rs.json.run.status, 'cancelled');

  // Run já finalizado responde 200 com already_finished
  const again = await request({ method: 'POST', path: `/api/runs/${dead.id}/stop`, headers: bearer });
  assert.equal(again.status, 200);
  assert.equal(again.json.already_finished, true);
});

test('run cancelado só aparece como "parado por você" se você pediu a parada', async (t) => {
  const { request, bearer, makeRun } = await setup(t);
  const [asked, alone] = [makeRun({ wrapperPid: 999_999_999 }), makeRun({ status: 'cancelled' })];
  await request({ method: 'POST', path: `/api/runs/${asked.id}/stop`, headers: bearer });
  const { runs } = (await request({ path: '/api/state', headers: bearer })).json;
  const headline = ({ id }) => runHeadline(runs.find((r) => r.id === id));
  assert.match(headline(asked), /^parado por você depois de /);
  assert.match(headline(alone), /^interrompido depois de /);
});

test('run de outra máquina: mostra qual é e não usa o launcher local de mesmo nome', async (t) => {
  const { dir, db, request, bearer, makeRun } = await setup(t);
  const launcher = { provider: 'claude-code', command: process.execPath, args: ['--model', 'modelo-local'], cwd: dir, prompt_via: 'stdin', prompt: '{{agent_name}} {{message_id}}', timeout_s: 60, allowed_callers: ['@antigravity'] };
  fs.writeFileSync(path.join(dir, 'launchers.json'), JSON.stringify({ launchers: { claude: launcher } }));
  const [local, remote] = [makeRun(), makeRun()];
  db.db.prepare("UPDATE runs SET worker_id = 'oficina', heartbeat_at = ? WHERE id = ?").run(db.now(), remote.id);
  const activity = async (id) => (await request({ path: `/api/runs/${id}/activity`, headers: bearer })).json;

  const a = await activity(local.id);
  assert.deepEqual([a.run.worker, a.model, a.live_output], [null, 'modelo-local', false]);
  const b = await activity(remote.id);
  assert.deepEqual([b.run.worker, b.model, b.live_output], ['oficina', null, null]);
  assert.match(activityHint({ ...b, stepCount: 0 }), /"oficina".*send_log/);
});

test('SSE emite changed quando um run é criado ou encerrado', async (t) => {
  const { web, db, host, bearer, makeRun } = await setup(t);
  let events = 0;
  const req = http.request({ host: '127.0.0.1', port: web.port, path: '/api/events', headers: { host, ...bearer } });
  t.after(() => req.destroy());
  await new Promise((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      res.on('data', (chunk) => {
        const s = chunk.toString('utf8');
        if (s.includes('event: changed')) events++;
        if (events === 1) resolve();
      });
    });
    req.end();
  });
  // espera por condição (com teto), não por tempo fixo: CI lento não vira falha
  const until = async (cond, msg) => {
    const end = performance.now() + 5_000;
    while (!cond()) {
      if (performance.now() > end) assert.fail(msg);
      await delay(20);
    }
  };
  const run = makeRun({ status: 'running' });
  await until(() => events >= 2, 'criação do run deve disparar SSE');
  const before = events;
  db.finishRun(run.id, { status: 'done', exitCode: 0 });
  await until(() => events > before, 'mudança de status do run deve disparar SSE');
});

test('conversa com run: só o ativo mostra o que faz agora; falha aparece; nada vira HTML', () => {
  const doc = {
    createElement: (tag) => ({ tag, className: '', textContent: '', dataset: {}, childNodes: [], append(...n) { this.childNodes.push(...n); } }),
  };
  const walk = (n) => [n, ...n.childNodes.flatMap(walk)];
  const evil = '<img src=x onerror=alert(1)>';
  const thread = { thread_id: 't1', title: evil, participants: ['claude-code', 'antigravity-run-7'], last_at: 1000, last_to: 'claude-code' };
  const run = { id: 7, status: 'running', created_at: 1000, started_at: 1000, ended_at: null, cancel_requested_at: null, activity: { last_output_at: 1, now: { kind: 'text', state: 'active', label: evil } } };

  const live = walk(renderConversation(doc, thread, [run]));
  assert.ok(live.every((n) => n.tag !== 'img'));
  assert.ok(live.some((n) => n.className === 'conv-title' && n.textContent === evil));
  assert.ok(live.some((n) => n.className === 'conv-now' && n.textContent === evil && n.dataset.runId === '7'));
  assert.ok(live.some((n) => n.textContent === 'antigravity' && n.title === 'antigravity-run-7'), 'o nome do run vira detalhe');

  const failed = walk(renderConversation(doc, thread, [{ ...run, status: 'failed', ended_at: 5000 }]));
  assert.ok(failed.some((n) => n.textContent === 'Falhou'));
  assert.equal(failed.some((n) => n.className === 'conv-now'), false);

  assert.equal(runHeadline(run, 6000), 'trabalhando há 5 s');
  assert.equal(runHeadline({ ...run, cancel_requested_at: 2 }), 'parando…');
  assert.equal(runHeadline({ ...run, status: 'done', ended_at: 4000 }), 'trabalhou por 3 s');
  assert.equal(runHeadline({ ...run, status: 'timeout', ended_at: 61_000 }), 'parou no limite de tempo, 1 min');
});
