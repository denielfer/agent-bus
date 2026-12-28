// Testes do runner destacado (src/runner.js e cli.js --run): env allowlist, MCP config por run,
// fluxo fim a fim via start_agent, prompt por arg/stdin, falha/timeout/cancelamento, teto de log e token inválido.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentBusDB, hashRunToken, runLogPath } from '../src/db.js';
import { BusSession } from '../src/tools.js';
import { superviseChild } from '../src/run-child.js';
import { buildChildEnv, killProcessTree, runRun, spawnRunner } from '../src/runner.js';
import { delay, tempDir } from './helpers.js';

const CLI_PATH = fileURLToPath(new URL('../src/cli.js', import.meta.url));

function writeLaunchers(dir, launchers) {
  const file = path.join(dir, 'launchers.json');
  fs.writeFileSync(file, JSON.stringify({ launchers }, null, 2), { mode: 0o600 });
  return file;
}

async function waitFor(fn, { timeoutMs = 15_000, stepMs = 50 } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (performance.now() >= deadline) throw new Error('waitFor: timeout');
    await delay(stepMs);
  }
}

test('buildChildEnv aplica allowlist por plataforma, bloqueia AGENT_BUS_* e mescla launcher.env', () => {
  const winBase = {
    SystemRoot: 'C:\\Windows',
    Path: 'C:\\Windows\\System32',
    USERPROFILE: 'C:\\Users\\alice',
    SECRET_API_KEY: 'nao-deve-passar',
    AGENT_BUS_RUN_TOKEN: 'segredo-do-pai',
    agent_bus_db: 'C:\\bus.db',
  };
  const winOut = buildChildEnv({ MY_FLAG: '1', AGENT_BUS_FAKE: 'bloqueado' }, winBase, 'win32');
  assert.equal(winOut.SystemRoot, 'C:\\Windows');
  assert.equal(winOut.Path, 'C:\\Windows\\System32');
  assert.equal(winOut.USERPROFILE, 'C:\\Users\\alice');
  assert.equal(winOut.MY_FLAG, '1');
  assert.equal('SECRET_API_KEY' in winOut, false);
  assert.equal('AGENT_BUS_RUN_TOKEN' in winOut, false);
  assert.equal('agent_bus_db' in winOut, false);
  assert.equal('AGENT_BUS_FAKE' in winOut, false);

  const posixBase = {
    PATH: '/usr/bin',
    HOME: '/home/alice',
    XDG_CONFIG_HOME: '/home/alice/.config',
    AWS_SECRET_ACCESS_KEY: 'nao-deve-passar',
    AGENT_BUS_RUN_TOKEN: 'segredo-do-pai',
  };
  const posixOut = buildChildEnv({ CUSTOM: 'ok' }, posixBase, 'linux');
  assert.equal(posixOut.PATH, '/usr/bin');
  assert.equal(posixOut.HOME, '/home/alice');
  assert.equal(posixOut.XDG_CONFIG_HOME, '/home/alice/.config');
  assert.equal(posixOut.CUSTOM, 'ok');
  assert.equal('AWS_SECRET_ACCESS_KEY' in posixOut, false);
  assert.equal('AGENT_BUS_RUN_TOKEN' in posixOut, false);
});

test('fim a fim: start_agent -> spawnRunner -> cli.js --run -> filho com {{mcp_config}} responde e limpa temp', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker, { pollMs: 20 });
  t.after(() => {
    db.close();
    cleanup();
  });

  // Filho que faz o que o Claude Code faria com o arquivo {{mcp_config}}: sobe o servidor MCP com o
  // command/args/env de lá (o cli.js real, por stdio), registra o run, lê a tarefa e responde com reply_to.
  const childScript = path.join(dir, 'mock-mcp-child.mjs');
  fs.writeFileSync(
    childScript,
    `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const [mcpFile, agentName, msgIdStr] = process.argv.slice(2);
const srv = JSON.parse(fs.readFileSync(mcpFile, 'utf8')).mcpServers['agent-bus'];
if (process.env.AGENT_BUS_RUN_TOKEN) {
  console.error('ERRO: AGENT_BUS_RUN_TOKEN vazou no env do filho apesar de usar {{mcp_config}}');
  process.exit(9);
}
console.log('in_run=' + process.env.AGENT_BUS_IN_RUN);
const stdinText = fs.readFileSync(0, 'utf8');
console.log('stdin_ok=' + stdinText.includes(agentName));

const proc = spawn(srv.command, srv.args, { env: { ...process.env, ...srv.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const pending = new Map();
let next = 1;
readline.createInterface({ input: proc.stdout }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (pending.has(msg.id)) pending.get(msg.id)(msg);
});
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = next++;
    pending.set(id, resolve);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
  });
const call = async (name, args) => {
  const res = await rpc('tools/call', { name, arguments: args });
  const data = JSON.parse(res.result.content[0].text);
  if (res.result.isError) throw new Error(name + ': ' + JSON.stringify(data));
  return data;
};
await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'mock', version: '0' } });
proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n');
const tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name);
console.log('tem_start_agent=' + tools.includes('start_agent'));
const reg = await call('register_agent', { name: agentName, provider: 'claude-code' });
const taskMsg = reg.task_message;
if (!taskMsg || String(taskMsg.id) !== msgIdStr) throw new Error('task_message ausente no register_agent');
const inbox = await call('read_inbox', { agent_name: agentName });
if (inbox.count !== 0) throw new Error('a tarefa já deveria vir lida pelo register_agent');
await call('send_message', { from: agentName, reply_to: taskMsg.id, body: 'feito: ' + taskMsg.body });
proc.stdin.end();
await new Promise((r) => proc.once('exit', r));
`,
  );

  writeLaunchers(dir, {
    mock: {
      provider: 'claude-code',
      command: process.execPath,
      args: [childScript, '{{mcp_config}}', '{{agent_name}}', '{{message_id}}'],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: 'Execute {{agent_name}} tarefa #{{message_id}} pedida por {{caller}}',
      timeout_s: 30,
      max_concurrent: 1,
      max_per_day: 10,
      allowed_callers: ['@antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const started = await session.call('start_agent', {
    from: agyName,
    launcher: 'mock',
    task: 'calcular 2+2',
  });

  const finished = await waitFor(() => {
    const r = db.getRun(started.run_id);
    return r && !['starting', 'running'].includes(r.status) ? r : null;
  });
  assert.equal(finished.status, 'done', fs.readFileSync(runLogPath(dbPath, started.run_id), 'utf8'));
  assert.equal(finished.exit_code, 0);
  assert.ok(finished.started_at > 0);
  assert.ok(finished.ended_at >= finished.started_at);

  const inbox = await session.call('read_inbox', { agent_name: agyName });
  assert.equal(inbox.count, 1, 'não deve duplicar resposta sintética quando o filho respondeu');
  assert.equal(inbox.messages[0].from, started.agent_name);
  assert.equal(inbox.messages[0].reply_to, started.task_message_id);
  assert.equal(inbox.messages[0].body, 'feito: calcular 2+2');
  assert.equal(inbox.messages[0].via, 'mcp');

  // Arquivo de log existe e tem a saída do filho; pasta run-mcp não tem arquivos sobrando.
  const logText = fs.readFileSync(runLogPath(dbPath, started.run_id), 'utf8');
  assert.match(logText, /stdin_ok=true/);
  assert.match(logText, new RegExp(`in_run=${started.run_id}\\b`), 'o runner marca o ambiente do filho (o hook --check fica calado)');
  assert.match(logText, /tem_start_agent=false/, 'o MCP do run não oferece start_agent');
  const mcpDir = path.join(dir, 'run-mcp');
  assert.deepEqual(fs.existsSync(mcpDir) ? fs.readdirSync(mcpDir) : [], [], 'arquivo temporário de MCP deve ser apagado no fim');
});

test('launcher sem {{mcp_config}} com prompt_via="arg": entrega {{prompt}} e AGENT_BUS_RUN_TOKEN via env sem criar MCP config', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker, { pollMs: 20 });
  t.after(() => {
    db.close();
    cleanup();
  });

  const outFile = path.join(dir, 'captured.json');
  const childScript = path.join(dir, 'arg-child.mjs');
  fs.writeFileSync(
    childScript,
    `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  prompt: process.argv[2],
  hasToken: Boolean(process.env.AGENT_BUS_RUN_TOKEN),
  custom: process.env.CUSTOM_ENV,
}));
`,
  );

  writeLaunchers(dir, {
    argmock: {
      provider: 'other',
      command: process.execPath,
      args: [childScript, '{{prompt}}'],
      cwd: dir,
      env: { CUSTOM_ENV: 'presente' },
      prompt_via: 'arg',
      prompt: 'oi {{agent_name}} #{{message_id}} de {{caller}}',
      timeout_s: 30,
      max_concurrent: 1,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const runToken = 'token-arg-test-123';
  const created = db.txSync(() => {
    const r = db.createRunTx({
      launcher: 'argmock',
      caller: agyName,
      callerBrokerId: broker.broker_id,
      provider: 'other',
      tokenHash: hashRunToken(runToken),
    });
    const m = db.sendMessageTx({
      from: agyName,
      to: r.agent_name,
      body: 'tarefa',
      kind: 'request',
      via: 'mcp',
      provider: 'antigravity',
    });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });

  const res = await runRun({ dbPath, runId: created.id, runToken, cliPath: CLI_PATH });
  assert.equal(res.status, 'done');
  assert.equal(res.exitCode, 0);

  const captured = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(captured.prompt, `oi ${created.agent_name} #${created.task_message_id} de ${agyName}`);
  assert.equal(captured.hasToken, true);
  assert.equal(captured.custom, 'presente');
  assert.equal(fs.existsSync(path.join(dir, 'run-mcp')), false, 'não cria run-mcp quando {{mcp_config}} não é usado');

  // Como o filho saiu com 0 mas não respondeu, o runner grava resposta sintética.
  const inbox = await session.call('read_inbox', { agent_name: agyName });
  assert.equal(inbox.count, 1);
  assert.equal(inbox.messages[0].via, 'broker');
  assert.equal(inbox.messages[0].reply_to, created.task_message_id);
});

test('falha sem resposta: status failed, exit_code gravado e resposta sintética sem vazar stdout/stderr', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  t.after(() => {
    db.close();
    cleanup();
  });

  writeLaunchers(dir, {
    failer: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', 'console.log("SEGREDO_STDOUT"); console.error("SEGREDO_STDERR"); process.exit(2);'],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 30,
      max_concurrent: 1,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const runToken = 'token-fail-test';
  const run = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'failer', caller: agyName, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken(runToken) });
    const m = db.sendMessageTx({ from: agyName, to: r.agent_name, body: 'faz isso', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });

  // log_path gravado apontando para OUTRO arquivo de run-logs: o runner grava no caminho do próprio id
  const outro = runLogPath(dbPath, 999);
  db.stmt('UPDATE runs SET log_path = ? WHERE id = ?').run(outro, run.id);
  const res = await runRun({ dbPath, runId: run.id, runToken, cliPath: CLI_PATH });
  assert.equal(res.status, 'failed');
  assert.equal(res.exitCode, 2);
  assert.equal(res.logPath, runLogPath(dbPath, run.id));
  assert.match(fs.readFileSync(runLogPath(dbPath, run.id), 'utf8'), /SEGREDO_STDOUT/);
  assert.equal(fs.existsSync(outro), false);

  const inbox = await session.call('read_inbox', { agent_name: agyName });
  assert.equal(inbox.count, 1);
  assert.equal(inbox.messages[0].via, 'broker');
  assert.equal(inbox.messages[0].kind, 'response');
  assert.equal(inbox.messages[0].reply_to, run.task_message_id);
  assert.match(inbox.messages[0].body, /status=failed/);
  assert.match(inbox.messages[0].body, /exit_code=2/);
  assert.equal(inbox.messages[0].body.includes('SEGREDO_STDOUT'), false, 'stdout do filho não entra na resposta');
  assert.equal(inbox.messages[0].body.includes('SEGREDO_STDERR'), false, 'stderr do filho não entra na resposta');
});

test('timeout mata o processo filho, marca status timeout e envia resposta sintética', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  t.after(() => {
    db.close();
    cleanup();
  });

  writeLaunchers(dir, {
    sleeper: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 30,
      max_concurrent: 1,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const runToken = 'token-timeout-test';
  const run = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'sleeper', caller: agyName, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken(runToken) });
    const m = db.sendMessageTx({ from: agyName, to: r.agent_name, body: 'dorme', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });

  const res = await runRun({ dbPath, runId: run.id, runToken, cliPath: CLI_PATH, timeoutMs: 250, graceMs: 200 });
  assert.equal(res.status, 'timeout');
  assert.equal(db.getRun(run.id).status, 'timeout');

  const inbox = await session.call('read_inbox', { agent_name: agyName });
  assert.equal(inbox.count, 1);
  assert.match(inbox.messages[0].body, /status=timeout/);
});

test('cancelamento cooperativo: requestCancel encerra o filho via poll, marca cancelled e envia sintética', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  t.after(() => {
    db.close();
    cleanup();
  });

  writeLaunchers(dir, {
    sleeper: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 30,
      max_concurrent: 1,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const runToken = 'token-cancel-test';
  const run = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'sleeper', caller: agyName, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken(runToken) });
    const m = db.sendMessageTx({ from: agyName, to: r.agent_name, body: 'espera', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });

  const running = runRun({ dbPath, runId: run.id, runToken, cliPath: CLI_PATH, pollMs: 50, graceMs: 200 });
  await waitFor(() => db.getRun(run.id)?.status === 'running');
  assert.equal(db.requestCancel(run.id), true);

  const res = await running;
  assert.equal(res.status, 'cancelled');
  assert.equal(db.getRun(run.id).status, 'cancelled');

  const inbox = await session.call('read_inbox', { agent_name: agyName });
  assert.equal(inbox.count, 1);
  assert.match(inbox.messages[0].body, /status=cancelled/);
});

test('SIGHUP no runner encerra o filho e conta como cancelado', async () => {
  const store = { started: async () => true, poll: () => ({ active: true }), beat: () => true };
  const before = process.listenerCount('SIGHUP');
  const outcome = superviseChild({
    cmd: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], cwd: process.cwd(), stdin: null },
    env: process.env,
    store,
    logWriter: { write() {} },
    timeoutMs: 20_000,
    pollMs: 1_000,
    heartbeatMs: 1_000,
    graceMs: 200,
  });
  await waitFor(() => process.listenerCount('SIGHUP') > before);
  process.emit('SIGHUP');
  assert.equal((await outcome).reason, 'cancelled');
  assert.ok(process.listenerCount('SIGHUP'), 'um segundo sinal não mata o runner antes de ele gravar o desfecho');
});

test('teto de log trunca saída grande e token inválido recusa sem spawnar filho', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  t.after(() => {
    db.close();
    cleanup();
  });

  const markerFile = path.join(dir, 'should-not-exist');
  writeLaunchers(dir, {
    noisy: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(4096))'],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 30,
      max_concurrent: 2,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
    guarded: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')`],
      cwd: dir,
      prompt_via: 'stdin',
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 30,
      max_concurrent: 2,
      max_per_day: 10,
      allowed_callers: ['antigravity'],
    },
  });

  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;

  // 1) Teto de log
  const tok1 = 'token-noisy';
  const r1 = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'noisy', caller: agyName, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken(tok1) });
    const m = db.sendMessageTx({ from: agyName, to: r.agent_name, body: 'ruído', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });
  const res1 = await runRun({ dbPath, runId: r1.id, runToken: tok1, cliPath: CLI_PATH, maxLogBytes: 256 });
  assert.equal(res1.status, 'done');
  const log = fs.readFileSync(runLogPath(dbPath, r1.id), 'utf8');
  assert.ok(log.includes('[agent-bus: log truncado]'));
  assert.ok(Buffer.byteLength(log, 'utf8') < 400);

  // 2) Token inválido
  const r2 = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'guarded', caller: agyName, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken('certo') });
    const m = db.sendMessageTx({ from: agyName, to: r.agent_name, body: 'x', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });
  const res2 = await runRun({ dbPath, runId: r2.id, runToken: 'errado', cliPath: CLI_PATH });
  assert.equal(res2.status, 'unauthorized');
  assert.equal(fs.existsSync(markerFile), false, 'filho não pode subir quando o token não bate');
  // sem o token, nenhum efeito: o run segue ativo (vaga não é liberada), sem log nem sintética
  const after2 = db.getRun(r2.id);
  assert.equal(after2.status, 'starting');
  assert.equal(after2.heartbeat_at, null);
  assert.equal(fs.existsSync(runLogPath(dbPath, r2.id)), false);
  const res2b = await runRun({ dbPath, runId: r2.id, runToken: '', cliPath: CLI_PATH });
  assert.equal(res2b.status, 'unauthorized');
  assert.equal(db.getRun(r2.id).status, 'starting');

  // 3) spawnRunner valida argumentos
  await assert.rejects(() => spawnRunner({ dbPath: '', runId: 1, runToken: 'x' }));
  await assert.rejects(() => spawnRunner({ dbPath, runId: 0, runToken: 'x' }));
  await assert.rejects(() => spawnRunner({ dbPath, runId: 1, runToken: '' }));
});

function oneRun(db, broker, launcher, token, caller) {
  return db.txSync(() => {
    const r = db.createRunTx({ launcher, caller, callerBrokerId: broker.broker_id, provider: 'other', tokenHash: hashRunToken(token) });
    const m = db.sendMessageTx({ from: caller, to: r.agent_name, body: 'x', kind: 'request', via: 'mcp', provider: 'antigravity' });
    db.setRunTaskTx(r.id, { taskMessageId: m.id, threadId: m.thread_id });
    return db.getRun(r.id);
  });
}

test('neto que herda a saída não prende o runner: o filho sai e o run fecha', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  const afters = [];
  t.after(() => {
    afters.forEach((f) => f());
    db.close();
    cleanup();
  });
  // o filho deixa um neto destacado com o stdout herdado (vive 6 s) e sai na hora
  const script = path.join(dir, 'pai.mjs');
  fs.writeFileSync(
    script,
    `import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
const neto = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', detached: true, cwd: os.tmpdir() });
fs.writeFileSync(${JSON.stringify(path.join(dir, 'neto.pid'))}, String(neto.pid));
neto.unref();
process.exit(0);
`,
  );
  afters.push(() => {
    try {
      process.kill(Number(fs.readFileSync(path.join(dir, 'neto.pid'), 'utf8')));
    } catch {
      /* já saiu */
    }
  });
  writeLaunchers(dir, {
    pai: { provider: 'other', command: process.execPath, args: [script], cwd: dir, prompt: '{{agent_name}} #{{message_id}}', timeout_s: 30, allowed_callers: ['antigravity'] },
  });
  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const run = oneRun(db, broker, 'pai', 'tok-neto', agyName);
  const t0 = performance.now();
  const res = await runRun({ dbPath, runId: run.id, runToken: 'tok-neto', cliPath: CLI_PATH, graceMs: 300 });
  assert.equal(res.status, 'done');
  assert.ok(performance.now() - t0 < 5_000, `runner esperou o neto (${Math.round(performance.now() - t0)} ms)`);
  assert.equal(db.getRun(run.id).status, 'done');
});

test('run encerrado por fora (reconciliação) faz o runner parar o filho', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker);
  t.after(() => {
    db.close();
    cleanup();
  });
  writeLaunchers(dir, {
    sleeper: {
      provider: 'other',
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      cwd: dir,
      prompt: '{{agent_name}} #{{message_id}}',
      timeout_s: 60,
      allowed_callers: ['antigravity'],
    },
  });
  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const run = oneRun(db, broker, 'sleeper', 'tok-lost', agyName);
  const pending = runRun({ dbPath, runId: run.id, runToken: 'tok-lost', cliPath: CLI_PATH, pollMs: 50, graceMs: 200 });
  await waitFor(() => db.getRun(run.id).status === 'running');
  assert.equal(db.getRun(run.id).wrapper_pid, process.pid, 'o runner grava o próprio PID');
  db.txSync(() => db.finishRun(run.id, { status: 'failed' }));
  const res = await pending;
  assert.equal(res.status, 'failed');
  assert.match(fs.readFileSync(runLogPath(dbPath, run.id), 'utf8'), /encerrado por fora/);
});

test('runner: 2º --run do mesmo run não sobe outro filho; log que é hard link é recusado', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const broker = db.registerBroker();
  const tokens = [];
  const session = new BusSession(db, broker, {
    pollMs: 20,
    spawnRunner: async (a) => {
      tokens.push(a.runToken);
      return undefined;
    },
  });
  t.after(() => {
    db.close();
    cleanup();
  });
  writeLaunchers(dir, {
    mock: { provider: 'other', command: process.execPath, args: ['-e', ''], cwd: dir, prompt: '{{agent_name}} #{{message_id}}', allowed_callers: ['@antigravity'], max_concurrent: 2 },
  });
  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;

  await session.call('start_agent', { from: agyName, launcher: 'mock', task: 'a' });
  assert.equal(db.txSync(() => db.claimRun(1, 4242)), true, 'o 1º runner já assumiu');
  const again = await runRun({ dbPath, runId: 1, runToken: tokens[0] });
  assert.equal(again.status, 'already_claimed');
  assert.equal(fs.existsSync(runLogPath(dbPath, 1)), false, 'não abriu (nem truncou) o log');
  assert.equal(db.getRun(1).status, 'starting');

  await session.call('start_agent', { from: agyName, launcher: 'mock', task: 'b' });
  const fora = path.join(dir, 'fora.txt');
  fs.writeFileSync(fora, 'intacto');
  fs.mkdirSync(path.dirname(runLogPath(dbPath, 2)), { recursive: true });
  fs.linkSync(fora, runLogPath(dbPath, 2));
  const linked = await runRun({ dbPath, runId: 2, runToken: tokens[1] });
  assert.equal(linked.status, 'failed');
  assert.equal(fs.readFileSync(fora, 'utf8'), 'intacto', 'o alvo do hard link não foi truncado');
  assert.equal(db.getRun(2).status, 'failed');
});

test('spawnRunner não passa AGENT_BUS_CALLER_KEY ao runner (a chave fica no MCP de quem pediu)', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const out = path.join(dir, 'env.json');
  const fake = path.join(dir, 'fake-cli.js');
  fs.writeFileSync(fake, `require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env));`);
  const prev = process.env.AGENT_BUS_CALLER_KEY;
  process.env.AGENT_BUS_CALLER_KEY = 'segredo-do-chamador';
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_BUS_CALLER_KEY;
    else process.env.AGENT_BUS_CALLER_KEY = prev;
  });
  await spawnRunner({ dbPath: path.join(dir, 'bus.db'), runId: 1, runToken: 'tok', cliPath: fake });
  for (let i = 0; i < 100 && !fs.existsSync(out); i++) await delay(50);
  await delay(50); // termina de gravar
  const env = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(env.AGENT_BUS_RUN_TOKEN, 'tok');
  assert.ok(!Object.keys(env).some((k) => k.toUpperCase() === 'AGENT_BUS_CALLER_KEY'));
});

test('POSIX: killProcessTree só sinaliza o grupo; grupo sumido (ESRCH) não vira kill no PID solto', async (t) => {
  const calls = [];
  t.mock.method(process, 'kill', (pid, sig) => {
    calls.push([pid, sig]);
    if (pid < 0) {
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    }
    return true;
  });
  await killProcessTree(4242, { platform: 'linux', graceMs: 100 });
  assert.deepEqual(calls, [[-4242, 'SIGTERM']], 'sem o grupo, o filho já saiu: o PID 4242 pode ser de outro processo');

  // grupo vivo que ignora SIGTERM: espera a folga e manda SIGKILL ao grupo, nunca ao PID
  calls.length = 0;
  let alive = true;
  process.kill.mock.mockImplementation((pid, sig) => {
    calls.push([pid, sig]);
    if (pid > 0) return true;
    if (sig === 'SIGKILL') alive = false;
    if (!alive) {
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    }
    return true;
  });
  await killProcessTree(4242, { platform: 'linux', graceMs: 120 });
  assert.ok(calls.every(([pid]) => pid === -4242), JSON.stringify(calls));
  assert.ok(calls.some(([, sig]) => sig === 'SIGKILL'));

  // o grupo sai com o SIGTERM, e o PID 4242 já é de outro processo (vivo): nada de SIGKILL nem sondagem no PID
  calls.length = 0;
  let termed = false;
  process.kill.mock.mockImplementation((pid, sig) => {
    calls.push([pid, sig]);
    if (pid > 0) return true;
    if (termed) {
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    }
    if (sig === 'SIGTERM') termed = true;
    return true;
  });
  await killProcessTree(4242, { platform: 'linux', graceMs: 120 });
  assert.ok(calls.every(([pid]) => pid === -4242), JSON.stringify(calls));
  assert.ok(!calls.some(([, sig]) => sig === 'SIGKILL'), JSON.stringify(calls));
});
