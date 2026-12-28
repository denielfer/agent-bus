// Worker remoto de ponta a ponta: hub real, `cli.js --worker` em outro processo e um agente falso que lê o stdin
// e responde em stream-json, como o Claude Code. Mais as regras que só dá para conferir com relógio injetado.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { LIMITS } from '../src/db.js';
import { hubBaseUrl } from '../src/hub-client.js';
import { LogUploader } from '../src/log-uploader.js';
import { hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { ResultCollector } from '../src/run-result.js';
import { HUB_LOST_MS, RemoteRunStore } from '../src/run-store-remote.js';
import { validateWorkerConfig } from '../src/worker-config.js';
import { WorkerState } from '../src/worker-state.js';
import { CLI, delay, makeClock, tempDir } from './helpers.js';
import { setupHub } from './worker-helpers.js';

const FAKE_AGENT = `
import fs from 'node:fs';
const input = fs.readFileSync(0, 'utf8');
const say = (ev) => console.log(JSON.stringify(ev));
say({ type: 'system', subtype: 'init' });
const finish = (result, extra = {}) => say({ type: 'result', subtype: 'success', is_error: false, result, ...extra });
if (input.includes('ESPERE')) {
  fs.writeFileSync('esperando', String(process.pid));
  const t = setInterval(() => { if (fs.existsSync('pode-ir')) { clearInterval(t); finish('terminei'); } }, 20);
} else if (input.includes('FALHE')) finish('não consegui', { is_error: true });
else finish(JSON.stringify({ input, env: Object.keys(process.env).filter((k) => k.startsWith('AGENT_BUS_')) }));
`;

async function until(what, fn, ms = 15_000) {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) assert.fail(`não aconteceu a tempo: ${what}`);
    await delay(25);
  }
}

/** Hub + pasta do worker com o agente falso. `startWorker()` sobe o processo e espera ele se apresentar. */
async function setup(t) {
  const hub = await setupHub(t, { claimWaitMs: 5_000 });
  const { dir, cleanup } = tempDir();
  const cwd = path.join(dir, 'trabalho');
  fs.mkdirSync(cwd);
  const script = path.join(dir, 'agente.mjs');
  fs.writeFileSync(script, FAKE_AGENT);
  const writeConfig = (over = {}) =>
    fs.writeFileSync(
      path.join(dir, 'worker.json'),
      JSON.stringify({
        launchers: {
          claude: { provider: 'claude-code', command: process.execPath, args: [script, '--strict-mcp-config'], cwd, prompt: 'Faça a tarefa.', timeout_s: 60, allowed_callers: ['@claude-code'], allowed_owners: ['local'], ...over },
        },
      }),
      { mode: 0o600 },
    );
  writeConfig();
  const procs = [];
  const cli = (mode, token = hub.keys.oficina) => {
    const p = spawn(process.execPath, [CLI, mode, '--url', hub.baseUrl, '--worker-dir', dir], { env: { ...process.env, AGENT_BUS_WORKER_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'] });
    p.output = '';
    for (const s of [p.stdout, p.stderr]) s.on('data', (d) => (p.output += d));
    p.exited = new Promise((resolve) => p.on('exit', resolve));
    procs.push(p);
    return p;
  };
  t.after(async () => {
    fs.writeFileSync(path.join(cwd, 'pode-ir'), ''); // um teste que falhou no meio não deixa agente esperando
    for (const p of procs) p.kill();
    await Promise.all(procs.map((p) => p.exited));
    const state = new WorkerState(dir);
    await until('os runners saírem', () => state.active().length === 0);
    state.close();
    await delay(100);
    cleanup();
  });
  const startWorker = async () => {
    const p = cli('--worker');
    await until('worker ligado', () => /ligado a/.test(p.output) || (p.exitCode !== null && assert.fail(p.output)));
    return p;
  };
  const caller = await hub.caller();
  const reply = () => until('resposta', async () => (await caller.inbox())[0]);
  return { ...hub, workerDir: dir, cwd, writeConfig, cli, startWorker, caller, reply };
}

test('um agente no hub inicia outro nesta máquina e recebe a resposta dele', async (t) => {
  const { startWorker, caller, reply, dir, workerDir, db } = await setup(t);
  await startWorker();
  const run = await caller.start({ task: 'conte os arquivos' });
  const msg = await reply();
  assert.equal(msg.from, run.agent_name);
  assert.equal(msg.reply_to, run.task_message_id);

  const { input, env } = JSON.parse(msg.body);
  assert.ok(input.startsWith('Faça a tarefa.'), 'o prompt do usuário vem antes da tarefa');
  assert.match(input, /conte os arquivos/);
  assert.deepEqual(env, ['AGENT_BUS_IN_RUN'], 'o agente não recebe credencial nenhuma do bus');

  assert.equal(db.getRun(run.run_id).status, 'done');
  assert.ok(fs.existsSync(path.join(workerDir, 'run-logs', `run-${run.run_id}.log`)));
  assert.equal(fs.existsSync(path.join(dir, 'run-logs')), false, 'o log não sai desta máquina');
});

test('worker que cai não derruba o agente: o run termina e responde', async (t) => {
  const { startWorker, caller, reply, cwd } = await setup(t);
  const w = await startWorker();
  await caller.start({ task: 'ESPERE' });
  await until('agente trabalhando', () => fs.existsSync(path.join(cwd, 'esperando')));
  w.kill('SIGKILL');
  await w.exited;
  fs.writeFileSync(path.join(cwd, 'pode-ir'), '');
  assert.equal((await reply()).body, 'terminei');
});

test('send_log: o log aparece no hub durante o run e termina igual ao daqui', async (t) => {
  const { startWorker, caller, reply, cwd, dir, workerDir, writeConfig } = await setup(t);
  writeConfig({ send_log: true });
  await startWorker();
  const { run_id: id } = await caller.start({ task: 'ESPERE' });
  const name = path.join('run-logs', `run-${id}.log`);
  const onHub = () => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '');
  await until('começo do log no hub', () => onHub().includes('"init"'));
  assert.equal(onHub().includes('terminei'), false);
  fs.writeFileSync(path.join(cwd, 'pode-ir'), '');
  await reply();
  assert.match(onHub(), /terminei/, 'quem recebe a resposta já encontra o log inteiro');
  assert.equal(onHub(), fs.readFileSync(path.join(workerDir, name), 'utf8'));
});

test('cancelar no hub encerra o agente aqui; erro do agente chega como falha', async (t) => {
  const { startWorker, caller, reply, cwd, db } = await setup(t);
  await startWorker();
  const { run_id: id } = await caller.start({ task: 'ESPERE' });
  const pidFile = path.join(cwd, 'esperando');
  await until('agente trabalhando', () => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  db.requestCancel(id);
  assert.match((await reply()).body, /status=cancelled/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });

  await caller.start({ task: 'FALHE' });
  assert.match((await reply()).body, /status=failed/);
});

test('quem decide é o worker.json: pedido que o hub aprovou com o catálogo antigo é recusado aqui', async (t) => {
  const { startWorker, caller, reply, writeConfig } = await setup(t);
  await startWorker(); // já espera no claim: só relê o arquivo quando ele voltar
  await delay(200);
  writeConfig({ allowed_owners: ['ana'] });
  await caller.start();
  assert.match((await reply()).body, /recusou pelas regras dele/);
});

test('--check-worker confere configuração e chave sem tomar o lugar do worker', async (t) => {
  const { cli, writeConfig, keys, db } = await setup(t);
  writeConfig({ provider: 'other' }); // sem login do Claude para conferir
  const good = cli('--check-worker');
  assert.equal(await good.exited, 0, good.output);
  const agentKey = cli('--check-worker', keys.ana);
  assert.equal(await agentKey.exited, 1);
  assert.match(agentKey.output, /allow_worker/);
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
});

test('com localhost, o servidor escuta em 127.0.0.1, e o worker continua na pasta de sempre', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const db = path.join(dir, 'bus.db');
  fs.writeFileSync(peersPath(db), JSON.stringify({ peers: { ana: hashPeerKey(newPeerKey()) } }));
  const says = async (pattern, ...args) => {
    const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, HOME: dir, USERPROFILE: dir, AGENT_BUS_WORKER_TOKEN: 'x' } });
    const closed = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
    for (let i = 0; i < 200 && !pattern.test(output) && child.exitCode === null; i++) await delay(50);
    child.kill();
    await closed;
    assert.match(output, pattern);
  };
  await Promise.all([
    says(/http:\/\/127\.0\.0\.1:\d+\/mcp/, '--http', '--host', 'LOCALHOST', '--port', '0', '--db', db),
    says(/worker[\\/]localhost-1[\\/]worker\.json/, '--check-worker', '--url', 'http://localhost:1'),
  ]);
});

test('worker.json: recusa o que abriria brecha, e o catálogo não leva comando, pasta, ambiente nem prompt', () => {
  const base = { provider: 'claude-code', command: process.execPath, args: ['--strict-mcp-config', '--model', 'haiku'], cwd: process.cwd(), env: { SEGREDO: 'abc' }, prompt: 'PROMPT-LOCAL', allowed_callers: ['@claude-code'], allowed_owners: ['local'] };
  const of = (over = {}) => validateWorkerConfig({ launchers: { claude: { ...base, ...over } } });
  const { claude } = of().catalog.launchers;
  assert.equal(claude.model, 'haiku');
  const published = JSON.stringify(claude);
  for (const secret of [process.execPath, process.cwd(), 'SEGREDO', 'abc', 'PROMPT-LOCAL']) assert.equal(published.includes(JSON.stringify(secret).slice(1, -1)), false, secret);
  for (const bad of [{ args: [] }, { args: ['--strict-mcp-config', '{{prompt}}'] }, { allowed_owners: undefined }, { command: 'claude' }, { prompt_via: 'arg' }, { timeout_s: 1 }, { send_log: 'sim' }]) {
    assert.throws(() => of(bad), { code: 'invalid_worker_config' });
  }
});

test('cota local: vagas e limite diário valem depois de reabrir, e run encerrado libera a vaga', (t) => {
  const { dir, cleanup } = tempDir();
  const clock = makeClock();
  let state = new WorkerState(dir, { now: clock.now });
  t.after(() => {
    state.close();
    cleanup();
  });
  const cfg = { maxConcurrent: 5, maxPerDay: 3 };
  const launcher = { name: 'claude', timeoutS: 60, maxConcurrent: 1, maxPerDay: 2 };
  assert.equal(state.reserve(1, launcher, cfg), true);
  state.attach(1, process.pid);
  assert.equal(state.reserve(2, launcher, cfg), false, 'uma vaga por launcher');
  state.end(1);
  assert.equal(state.reserve(2, launcher, cfg), true);
  state.end(2);
  state.close();
  state = new WorkerState(dir, { now: clock.now });
  assert.equal(state.reserve(3, launcher, cfg), false, 'cota do dia do launcher');
  assert.equal(state.reserve(3, { ...launcher, name: 'outro' }, cfg), true);
  state.end(3);
  assert.equal(state.reserve(4, { ...launcher, name: 'outro' }, cfg), false, 'cota do dia no total');
  clock.advance(86_400_001);
  assert.equal(state.reserve(4, launcher, cfg), true);
});

test('sem contato com o hub o agente para em 60 s; falha passageira não para, e o resultado insiste', async () => {
  const clock = { t: 0 };
  const answers = [];
  const sent = [];
  const store = new RemoteRunStore({
    runId: 7,
    mono: () => clock.t,
    retryMs: 1,
    request: async (method, p, body) => {
      sent.push([p, body]);
      return answers.shift() ?? { status: 0, body: null };
    },
  });
  answers.push({ status: 200, body: { active: true, cancel_requested: false } });
  store.beat();
  await delay(1);
  clock.t = HUB_LOST_MS;
  assert.equal(store.beat(), true, 'ainda no prazo');
  await delay(1);
  clock.t++;
  assert.equal(store.poll().active, false);
  assert.equal(store.hubLost, true);

  // hub fora do ar, depois a resposta é recusada: o run fecha mesmo assim, sem ela
  answers.push({ status: 503, body: null }, { status: 400, body: null }, { status: 200, body: { status: 'done' } });
  assert.equal(await store.finish({ status: 'done', exitCode: 0, reply: 'x' }), true);
  assert.deepEqual(sent.slice(-3).map(([, b]) => b.reply), ['x', 'x', null]);
});

test('envio do log: retoma de onde o hub está e desiste sem erro quando ele recusa', async (t) => {
  const { dir, cleanup } = tempDir();
  const file = path.join(dir, 'run.log');
  fs.writeFileSync(file, '0123456789');
  const uploaders = [];
  t.after(() => {
    for (const u of uploaders) u.close();
    cleanup();
  });
  const start = (answers) => {
    const sent = [];
    const request = async (method, p, chunk) => {
      sent.push([Number(p.split('=')[1]), chunk.toString()]);
      return answers.shift() ?? { status: 200, body: { size: 10 } };
    };
    const u = new LogUploader({ request, runId: 7, file, intervalMs: 60_000 });
    uploaders.push(u);
    return { u, sent };
  };
  const lost = start([{ status: 0, body: null }, { status: 409, body: { size: 4 } }]);
  await lost.u.flush();
  assert.deepEqual(lost.sent, [[0, '0123456789'], [0, '0123456789'], [4, '456789']]);

  const oldHub = start([{ status: 401, body: { error: 'x' } }]); // hub sem a rota de log
  await oldHub.u.flush();
  await oldHub.u.send();
  assert.equal(oldHub.sent.length, 1);

  const down = start(Array.from({ length: 50 }, () => ({ status: 0, body: null })));
  const t0 = performance.now();
  await down.u.flush(300);
  assert.ok(performance.now() - t0 < 2_000, 'a resposta não espera o log para sempre');
});

test('resposta final: evento result do stream-json, texto puro e corte no limite', () => {
  const collect = (...chunks) => {
    const c = new ResultCollector();
    for (const x of chunks) c.feed(Buffer.isBuffer(x) ? x : Buffer.from(x));
    return c.end();
  };
  const line = Buffer.from(`{"type":"assistant"}\n${JSON.stringify({ type: 'result', result: 'Conclusão: não há' })}\n`);
  const middle = line.indexOf('ã') + 1; // corta no meio de um caractere
  assert.deepEqual(collect(line.subarray(0, middle), line.subarray(middle)), { reply: 'Conclusão: não há', isError: false });
  assert.deepEqual(collect('olá\nmundo\n'), { reply: 'olá\nmundo', isError: false });
  assert.deepEqual(collect('{"type":"assistant"}\n'), { reply: null, isError: false }, 'terminou sem responder');
  assert.equal(collect('x'.repeat(LIMITS.body + 10)).reply.length, LIMITS.body);
});

test('http sem criptografia só na própria máquina, ou com autorização explícita', () => {
  assert.equal(hubBaseUrl('http://127.0.0.1:8766/mcp'), 'http://127.0.0.1:8766');
  assert.throws(() => hubBaseUrl('http://192.0.2.10:8766'), /--allow-insecure-http/);
  assert.equal(hubBaseUrl('http://192.0.2.10:8766', { allowInsecureHttp: true }), 'http://192.0.2.10:8766');
  assert.equal(hubBaseUrl('https://hub.example'), 'https://hub.example');
  for (const host of ['localhost', 'LOCALHOST', 'localhost.']) assert.equal(hubBaseUrl(`http://${host}:8766`), 'http://127.0.0.1:8766', 'em ::1, outra conta poderia atender');
  assert.equal(hubBaseUrl('https://localhost:8766'), 'https://localhost:8766', 'o certificado é para este nome');
});
