// E2E com processos reais: cada StdioClient é um `node src/cli.js` independente no mesmo SQLite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentBusDB, hashRunToken } from '../src/db.js';
import { hashCallerKey, launchersPath } from '../src/launchers.js';
import { BusSession } from '../src/tools.js';
import { CLI, NO_SPAWN, StdioClient, delay, tempDir, until } from './helpers.js';

function setup(t, env) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const clients = [];
  const spawnRaw = (extraEnv) => {
    const c = new StdioClient(dbPath, { env: { ...env, ...extraEnv } });
    clients.push(c);
    return c;
  };
  const spawnClient = async (extraEnv) => {
    const c = spawnRaw(extraEnv);
    await c.init();
    return c;
  };
  t.after(async () => {
    // fecha todos os filhos antes de apagar a pasta (Windows não apaga arquivo aberto)
    await Promise.all(
      clients.map(async (c) => {
        if (c.proc.exitCode !== null || c.proc.signalCode !== null) return;
        const exited = await Promise.race([c.close().then(() => true), delay(5_000).then(() => false)]);
        if (!exited) await c.kill();
      }),
    );
    cleanup();
  });
  return { dbPath, spawnClient, spawnRaw };
}

test('handshake: negociação de versão, tools/list, ping, batch e parse error', async (t) => {
  const { spawnRaw } = setup(t);
  const c = spawnRaw();
  const init = await c.init('2025-11-25');
  assert.equal(init.result.protocolVersion, '2025-11-25');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'agent-bus');
  assert.match(init.result.instructions, /reply_to/);
  assert.equal((await c.request('initialize', { protocolVersion: '2024-11-05', capabilities: {} })).result.protocolVersion, '2024-11-05');
  assert.equal((await c.request('initialize', { protocolVersion: '2099-01-01', capabilities: {} })).result.protocolVersion, '2025-11-25');
  const list = await c.request('tools/list');
  assert.equal(list.result.tools.length, 6);
  assert.deepEqual((await c.request('ping')).result, {});
  assert.equal((await c.request('nao/existe')).error.code, -32601);
  assert.equal((await c.request('tools/call', { name: 'nao_existe', arguments: {} })).error.code, -32602);

  c.sendRaw('[{"jsonrpc":"2.0","id":99,"method":"ping"}]');
  c.sendRaw('{isto não é json');
  c.sendRaw('');
  c.sendRaw('{"jsonrpc":"2.0","id":100,"method":"ping"}\r');
  await delay(300);
  const codes = c.stray.map((m) => m.error?.code);
  assert.ok(codes.includes(-32600), 'batch rejeitado com -32600');
  assert.ok(codes.includes(-32700), 'parse error -32700');
});

test('dois processos: read_inbox com espera ↔ send_message com wait_for_reply via reply_to', async (t) => {
  const { spawnClient } = setup(t);
  const gem = await spawnClient();
  const cla = await spawnClient();
  const gemName = (await gem.call('register_agent', { name: 'gemini-cli', provider: 'gemini-cli' })).data.effective_name;
  const claName = (await cla.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).data.effective_name;
  assert.match(gemName, /^gemini-cli-[a-z][a-z0-9]{3}$/);
  assert.match(claName, /^claude-code-[a-z][a-z0-9]{3}$/);

  const gemWaiting = gem.call('read_inbox', { agent_name: gemName, wait_seconds: 10 });
  await delay(200);
  const claWaiting = cla.call('send_message', { from: claName, to: gemName, subject: 'revisão', body: 'revisa o db.js?', wait_for_reply: true, timeout_seconds: 10 });
  const inbox = await gemWaiting;
  assert.equal(inbox.isError, false);
  assert.equal(inbox.data.messages[0].body, 'revisa o db.js?');
  const hint = inbox.data.messages[0].reply_hint;
  await gem.call('send_message', { from: gemName, reply_to: hint.reply_to, body: 'revisado: ok' });
  const res = await claWaiting;
  assert.equal(res.data.reply.body, 'revisado: ok');
  assert.equal(res.data.reply.from, gemName);
  assert.equal(res.data.reply.thread_id, res.data.sent_message.thread_id);
});

test('mesmo processo com dois nomes (estilo Claude Desktop): from obrigatório e remetente certo', async (t) => {
  const { spawnClient } = setup(t);
  const desk = await spawnClient();
  const authName = (await desk.call('register_agent', { name: 'desk-auth', provider: 'claude-desktop' })).data.effective_name;
  const uiName = (await desk.call('register_agent', { name: 'desk-ui', provider: 'claude-desktop' })).data.effective_name;
  const noFrom = await desk.call('send_message', { to: uiName, body: 'x' });
  assert.equal(noFrom.isError, true);
  assert.equal(noFrom.data.code, 'missing_identity');
  const noName = await desk.call('read_inbox', {});
  assert.equal(noName.data.code, 'missing_identity');
  await desk.call('send_message', { from: authName, to: uiName, body: 'de auth para ui' });
  const ui = await desk.call('read_inbox', { agent_name: uiName });
  assert.equal(ui.data.messages[0].from, authName);
  assert.equal((await desk.call('read_inbox', { agent_name: authName })).data.count, 0);
});

test('takeover entre processos invalida o dono antigo', async (t) => {
  const { spawnClient } = setup(t);
  const p1 = await spawnClient();
  const p2 = await spawnClient();
  const n1 = (await p1.call('register_agent', { name: 'claude-code' })).data.effective_name;
  const n2 = (await p2.call('register_agent', { name: 'claude-code' })).data.effective_name;
  assert.notEqual(n1, n2);
  assert.equal((await p2.call('register_agent', { name: n1, takeover: true })).data.effective_name, n1);
  const r = await p1.call('read_inbox', { agent_name: n1 });
  assert.equal(r.data.code, 'name_taken_over');
});

test('cancelamento no meio da espera: sem resposta e a mensagem seguinte fica não lida', async (t) => {
  const { spawnClient } = setup(t);
  const p1 = await spawnClient();
  const p2 = await spawnClient();
  const gName = (await p1.call('register_agent', { name: 'gemini-cli' })).data.effective_name;
  const cName = (await p2.call('register_agent', { name: 'claude-code' })).data.effective_name;
  const id = 4242;
  let answered = false;
  p1.call('read_inbox', { agent_name: gName, wait_seconds: 20 }, { id, timeoutMs: 30_000 }).then(
    () => (answered = true),
    () => {},
  );
  await delay(300);
  p1.notify('notifications/cancelled', { requestId: id, reason: 'teste' });
  await delay(200);
  await p2.call('send_message', { from: cName, to: gName, body: 'depois do cancel' });
  await delay(400);
  assert.equal(answered, false, 'request cancelada não recebe resposta');
  const peek = await p1.call('read_inbox', { agent_name: gName, mark_as_read: false });
  assert.equal(peek.data.count, 1);
  assert.equal(peek.data.messages[0].read_at, null);
  p1.forget(id);
});

test('progresso: notifications/progress durante a espera quando há progressToken', async (t) => {
  const { spawnClient } = setup(t, { AGENT_BUS_PROGRESS_INTERVAL_MS: '200' });
  const p = await spawnClient();
  const gName = (await p.call('register_agent', { name: 'gemini-cli' })).data.effective_name;
  const res = await p.call('read_inbox', { agent_name: gName, wait_seconds: 1 }, { meta: { progressToken: 'tok-1' } });
  assert.equal(res.data.timed_out, true);
  const prog = p.notifications.filter((n) => n.method === 'notifications/progress');
  assert.ok(prog.length >= 2, `recebeu ${prog.length} progressos`);
  assert.ok(prog.every((n) => n.params.progressToken === 'tok-1'));
  const values = prog.map((n) => n.params.progress);
  assert.deepEqual(values, [...values].sort((a, b) => a - b), 'progress cresce');
  assert.equal(new Set(values).size, values.length);
  assert.ok(prog.every((n) => n.params.progress <= n.params.total), `progress nunca passa do total: ${JSON.stringify(prog.map((n) => n.params))}`);
});

test('kill forçado: ESRCH detecta processo morto na hora (sem esperar TTL de 30 s)', async (t) => {
  const { spawnClient } = setup(t);
  const p1 = await spawnClient();
  const zumbi = (await p1.call('register_agent', { name: 'zumbi' })).data.effective_name;
  await p1.kill();
  const p2 = await spawnClient();
  const defList = await p2.call('list_agents', {});
  assert.equal(defList.data.agents.some((a) => a.name === zumbi), false, 'offline sem não lidas fica oculto por padrão');
  const fullList = await p2.call('list_agents', { include_offline: true });
  assert.equal(fullList.data.agents.find((a) => a.name === zumbi).status, 'offline');
});

test('shutdown limpo (stdin fechado) marca os agentes do processo como offline', async (t) => {
  const { spawnClient } = setup(t);
  const p1 = await spawnClient();
  const p2 = await spawnClient();
  const tempName = (await p1.call('register_agent', { name: 'temporario' })).data.effective_name;
  assert.equal((await p2.call('list_agents', {})).data.agents.find((a) => a.name === tempName).status, 'online');
  const { code } = await p1.close();
  assert.equal(code, 0);
  assert.match(p1.stderr, /encerrando \(stdin fechado\)/);
  assert.equal((await p2.call('list_agents', { include_offline: true })).data.agents.find((a) => a.name === tempName).status, 'offline');
});

test('stdout só tem JSON-RPC (logs vão para o stderr)', async (t) => {
  const { spawnClient } = setup(t);
  const p = await spawnClient();
  await p.call('register_agent', { name: 'limpo' });
  await p.call('list_agents', {});
  assert.deepEqual(p.stray, [], 'nenhuma linha fora do protocolo');
  assert.match(p.stderr, /pronto: db=/);
});

// ---------- regressões: JSON-RPC, argumentos e encerramento ----------

test('id null é Invalid Request; id repetido em voo é recusado sem derrubar o original', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient();
  c.sendRaw('{"jsonrpc":"2.0","id":null,"method":"ping"}');
  const wName = (await c.call('register_agent', { name: 'w' })).data.effective_name;
  // original em voo com id "dup"
  const first = c.request('tools/call', { name: 'read_inbox', arguments: { agent_name: wName, wait_seconds: 1 } }, { id: 'dup' });
  await delay(150);
  c.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 'dup', method: 'tools/call', params: { name: 'list_agents', arguments: {} } }));
  const dupErr = await first; // a 1ª resposta com id "dup" é o erro do duplicado
  assert.equal(dupErr.error?.code, -32600, JSON.stringify(dupErr));
  await delay(1200);
  // o original não foi sobrescrito: responde normalmente no fim da espera (chega como "stray")
  const orig = c.stray.find((m) => m.id === 'dup' && m.result);
  assert.ok(orig, `original respondeu: ${JSON.stringify(c.stray)}`);
  assert.equal(JSON.parse(orig.result.content[0].text).timed_out, true);
  assert.ok(c.stray.some((m) => m.id === null && m.error?.code === -32600), 'id null → -32600');
});

test('nada de progresso depois do cancelamento; progressToken null é ignorado', async (t) => {
  const { spawnClient } = setup(t, { AGENT_BUS_PROGRESS_INTERVAL_MS: '100' });
  const c = await spawnClient();
  const wName = (await c.call('register_agent', { name: 'w' })).data.effective_name;
  c.request('tools/call', { name: 'read_inbox', arguments: { agent_name: wName, wait_seconds: 5 }, _meta: { progressToken: 'p' } }, { id: 'c1', timeoutMs: 20_000 }).catch(() => {});
  await until(() => c.notifications.some((n) => n.method === 'notifications/progress'));
  c.notify('notifications/cancelled', { requestId: 'c1' });
  await delay(50);
  const before = c.notifications.filter((n) => n.method === 'notifications/progress').length;
  await delay(400);
  const after = c.notifications.filter((n) => n.method === 'notifications/progress').length;
  c.forget('c1');
  assert.equal(after, before, 'nenhum progresso depois do cancel');

  const r = await c.call('read_inbox', { agent_name: wName, wait_seconds: 1 }, { meta: { progressToken: null } });
  assert.equal(r.data.timed_out, true);
  assert.equal(c.notifications.filter((n) => n.method === 'notifications/progress').length, after, 'token null não gera progresso');
});

test('linha acima do limite é descartada com -32600 e o servidor segue vivo', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient();
  c.proc.stdin.write(`{"jsonrpc":"2.0","id":1,"method":"ping","params":{"x":"${'a'.repeat(9 * 1024 * 1024)}"}}\n`);
  const pong = await c.request('ping', undefined, { timeoutMs: 20_000 });
  assert.deepEqual(pong.result, {});
  assert.ok(c.stray.some((m) => m.id === null && m.error?.code === -32600), JSON.stringify(c.stray).slice(0, 300));
});

test('--port e --host inválidos falham na hora com código 2', () => {
  for (const args of [['--web', '--port', 'abc'], ['--web', '--port', '70000'], ['--web', '--host', '192.168.0.5'], ['--web', '--host', '0.0.0.0']]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.status} ${r.stderr}`);
  }
});

test('mensagem com id e sem method (nem result/error) → -32600; resposta solta é ignorada', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient();
  c.sendRaw('{"jsonrpc":"2.0","id":501}');
  c.sendRaw('{"jsonrpc":"2.0","id":502,"params":{}}');
  c.sendRaw('{"jsonrpc":"2.0","id":503,"result":{}}');
  await c.request('ping');
  await delay(100);
  const errs = c.stray.filter((m) => m.error?.code === -32600).map((m) => m.id);
  assert.deepEqual(errs.sort(), [501, 502]);
  assert.ok(!c.stray.some((m) => m.id === 503), 'resposta do cliente não gera erro');
});

test('vários processos abrindo um banco da versão anterior ao mesmo tempo migram sem cair', async (t) => {
  const { dbPath, spawnRaw } = setup(t);
  const old = new DatabaseSync(dbPath);
  old.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE brokers (broker_id TEXT PRIMARY KEY, pid INTEGER NOT NULL, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL);
    CREATE TABLE agents (name TEXT PRIMARY KEY, provider TEXT NOT NULL DEFAULT 'other', role TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '', capabilities TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'online',
      broker_id TEXT REFERENCES brokers(broker_id) ON DELETE SET NULL, pid INTEGER, registered_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);`);
  old.exec('BEGIN IMMEDIATE'); // todos sobem enquanto alguém grava
  const clients = Array.from({ length: 4 }, () => spawnRaw());
  setTimeout(() => {
    old.exec('COMMIT');
    old.close();
  }, 400);
  const results = await Promise.all(
    clients.map(async (c, i) => {
      try {
        await c.init();
        return (await c.call('register_agent', { name: `m${i}` })).data.effective_name;
      } catch (err) {
        return `falhou: ${c.stderr.split('\n').find((l) => /duplicate|fatal/i.test(l)) ?? err.message.split('\n')[0]}`;
      }
    }),
  );
  results.forEach((r, i) => assert.match(r, new RegExp(`^m${i}-[a-z][a-z0-9]{3}$`)));
});

test('última linha sem \\n antes do EOF não perde mensagem; EPIPE encerra limpo e marca offline', async (t) => {
  const { spawnClient, dbPath } = setup(t);
  const a = await spawnClient();
  const b = await spawnClient();
  const rxName = (await a.call('register_agent', { name: 'rx' })).data.effective_name;
  const txName = (await b.call('register_agent', { name: 'tx' })).data.effective_name;
  const sent = (await b.call('send_message', { from: txName, to: rxName, body: 'importante' })).data.sent_message;
  a.proc.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 'last', method: 'tools/call', params: { name: 'read_inbox', arguments: { agent_name: rxName } } }));
  assert.equal((await a.exited).code, 0);
  await delay(100);
  const answer = a.stray.find((m) => m.id === 'last');
  const peek = new DatabaseSync(dbPath, { readOnly: true });
  const readAt = peek.prepare('SELECT read_at FROM messages WHERE id = ?').get(sent.id).read_at;
  peek.close();
  if (answer) assert.match(answer.result.content[0].text, /importante/, 'respondeu: a mensagem foi entregue');
  else assert.equal(readAt, null, 'sem resposta: a mensagem continua não lida');

  const c = await spawnClient();
  const pipeName = (await c.call('register_agent', { name: 'pipe' })).data.effective_name;
  c.proc.stdout.destroy(); // o cliente para de ler o stdout
  c.proc.stdin.on('error', () => {});
  for (let i = 0; i < 300 && c.proc.exitCode === null; i++) {
    c.sendRaw(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' })); // a primeira resposta pode sair antes de o stdout fechar
    await delay(50);
  }
  assert.equal(c.proc.exitCode, 0, c.stderr);
  const st = (await b.call('list_agents', { include_offline: true })).data.agents.find((x) => x.name === pipeName);
  assert.equal(st.status, 'offline');
});

test('no máximo 64 tool calls em andamento por processo', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient();
  const wName = (await c.call('register_agent', { name: 'w' })).data.effective_name;
  const waits = Array.from({ length: 64 }, (_, i) =>
    c.request('tools/call', { name: 'read_inbox', arguments: { agent_name: wName, wait_seconds: 2 } }, { id: `w${i}`, timeoutMs: 20_000 }),
  );
  await delay(300);
  const over = await c.call('list_agents', {});
  assert.equal(over.isError, true);
  assert.equal(over.data.code, 'too_many_requests');
  await Promise.all(waits);
  assert.equal((await c.call('list_agents', {})).isError, false, 'libera quando as esperas terminam');
});

test('variáveis de ambiente fora da faixa caem no padrão com aviso', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient({ AGENT_BUS_HEARTBEAT_INTERVAL_MS: '3000000000', AGENT_BUS_RETENTION_DAYS: '   ', AGENT_BUS_HEARTBEAT_TTL_MS: '1000' });
  await c.call('register_agent', { name: 'x' });
  assert.match(c.stderr, /AGENT_BUS_HEARTBEAT_INTERVAL_MS=3000000000 ignorado/);
  // TTL abaixo do padrão faria este processo ver os outros (intervalo de 10 s) como mortos
  assert.match(c.stderr, /AGENT_BUS_HEARTBEAT_TTL_MS=1000 ignorado/);
});

test('stderr fechado não derruba o processo; o shutdown marca offline e sai com 0', async (t) => {
  const { spawnClient } = setup(t);
  const obs = await spawnClient();
  const c = await spawnClient();
  const cegoName = (await c.call('register_agent', { name: 'cego' })).data.effective_name;
  c.proc.stderr.destroy(); // o cliente morreu: os pipes fecham
  c.proc.stdin.end(); // o shutdown loga "encerrando" no stderr fechado
  const ex = await Promise.race([c.exited, delay(8000).then(() => ({ code: 'não saiu' }))]);
  assert.equal(ex.code, 0);
  const st = (await obs.call('list_agents', { include_offline: true })).data.agents.find((x) => x.name === cegoName);
  assert.equal(st.status, 'offline');
});

test('dashboard grava a URL de login ao lado do banco; --open-web sem dashboard no ar falha com aviso', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const proc = spawn(process.execPath, [CLI, '--web', '--port', '0', '--db', dbPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  // um hook só, nesta ordem: matar, esperar sair (o Windows não apaga o banco aberto) e só então apagar.
  // Com a limpeza num hook separado e antes, a falha dela pulava o kill e o dashboard prendia o arquivo de teste.
  t.after(async () => {
    proc.kill();
    await exited;
    cleanup();
  });
  const url = await new Promise((resolve, reject) => {
    let out = '';
    proc.stdout.on('data', (d) => {
      out += d;
      const m = /dashboard: (\S+)/.exec(out);
      if (m) resolve(m[1]);
    });
    proc.on('exit', () => reject(new Error('o dashboard saiu antes de imprimir a URL')));
  });
  assert.match(url, /^http:\/\/[0-9a-f]{24}\.localhost:\d+\/\?t=[0-9a-f]{48}$/);
  assert.equal(fs.readFileSync(path.join(dir, 'dashboard-url.txt'), 'utf8').trim(), url);
  proc.kill();
  await exited;

  const other = path.join(dir, 'vazio', 'bus.db');
  fs.mkdirSync(path.dirname(other));
  const none = spawnSync(process.execPath, [...NO_SPAWN, CLI, '--open-web', '--db', other], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /Nenhum dashboard no ar/);
  fs.writeFileSync(path.join(dir, 'vazio', 'dashboard-url.txt'), 'file:///C:/Windows/System32/calc.exe');
  const bad = spawnSync(process.execPath, [...NO_SPAWN, CLI, '--open-web', '--db', other], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(bad.status, 1, 'só abre URL http com token');
  assert.doesNotMatch(bad.stderr, /spawn interceptado/, 'nem chega a chamar o navegador');
});

test('MCP de um run por stdio (token no env, como no arquivo de MCP): instruções próprias, sem start_agent, só o nome do run', async (t) => {
  const { dbPath, spawnRaw } = setup(t);
  const token = 'a'.repeat(64);
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  try {
    db.txSync(() => {
      const run = db.createRunTx({ launcher: 'claude', caller: 'antigravity', callerBrokerId: null, provider: 'claude-code', tokenHash: hashRunToken(token), timeoutS: 60 });
      const msg = db.sendMessageTx({ from: 'antigravity', to: run.agent_name, body: 'tarefa via stdio', kind: 'request', via: 'mcp', provider: 'antigravity' });
      db.setRunTaskTx(run.id, { taskMessageId: msg.id, threadId: msg.thread_id });
    });
  } finally {
    db.close();
  }
  const c = spawnRaw({ AGENT_BUS_RUN_TOKEN: token });
  const init = await c.init();
  assert.match(init.result.instructions, /iniciado por start_agent/);
  assert.match(init.result.instructions, /task_message/);
  assert.doesNotMatch(init.result.instructions, /claude-run-1/, 'instruções de run são estáticas entre runs');
  assert.doesNotMatch(init.result.instructions, /--watch/);
  const names = (await c.request('tools/list')).result.tools.map((x) => x.name);
  assert.equal(names.includes('start_agent'), false);
  assert.equal(names.length, 5);
  assert.equal((await c.request('tools/call', { name: 'start_agent', arguments: {} })).error.code, -32602);
  const other = await c.call('register_agent', { name: 'outro-nome', provider: 'claude-code' });
  assert.equal(other.isError, true);
  assert.equal(other.data.code, 'run_name_only');
  const ok = await c.call('register_agent', { name: 'claude-run-1' });
  assert.equal(ok.isError, false);
  assert.equal(ok.data.effective_name, 'claude-run-1');
  assert.equal(ok.data.task_message.body, 'tarefa via stdio');
});

test('o MCP comum aberto dentro de um run (AGENT_BUS_IN_RUN) não oferece start_agent, e recusa a chamada dizendo por quê', async (t) => {
  const { spawnClient } = setup(t);
  const c = await spawnClient({ AGENT_BUS_IN_RUN: '3' });
  const names = (await c.request('tools/list')).result.tools.map((x) => x.name);
  assert.deepEqual(names, ['register_agent', 'list_agents', 'send_message', 'read_inbox', 'get_thread']);
  const from = (await c.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).data.effective_name;
  const { error } = await c.request('tools/call', { name: 'start_agent', arguments: { from, launcher: 'claude', task: 'x' } });
  assert.equal(error.code, -32602);
  assert.match(error.message, /dentro de um run/);
});

test('--check fica calado dentro de um run (AGENT_BUS_IN_RUN): o aviso é da sessão interativa', async (t) => {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  t.after(() => {
    db.close();
    cleanup();
  });
  const session = new BusSession(db, db.registerBroker(), { pollMs: 10 });
  const ccName = (await session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
  const agyName = (await session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  await session.call('send_message', { from: agyName, to: ccName, body: 'oi', subject: 'pedido' });
  const check = (format, extraEnv = {}) =>
    spawnSync(process.execPath, [CLI, '--check', '--provider', 'claude-code', '--format', format, '--db', dbPath], {
      encoding: 'utf8',
      input: '{}',
      env: { ...process.env, ...extraEnv },
      timeout: 20_000,
    }).stdout;
  assert.match(check('claude-hook'), /não lida/, 'fora do run, avisa');
  assert.equal(check('claude-hook', { AGENT_BUS_IN_RUN: '3' }), '');
  assert.equal(check('antigravity-hook', { AGENT_BUS_IN_RUN: '3' }), '{}\n');
});

test('caller_keys por stdio: o servidor MCP lê AGENT_BUS_CALLER_KEY do próprio ambiente', async (t) => {
  const KEY = 'a-chave-certa-0123456789abcdef-0123456789';
  const { dbPath, spawnClient } = setup(t);
  const dir = path.dirname(dbPath);
  fs.writeFileSync(
    launchersPath(dbPath),
    JSON.stringify({
      launchers: {
        claude: {
          provider: 'claude-code',
          command: process.execPath,
          cwd: dir,
          prompt: 'Registre-se como {{agent_name}} e leia #{{message_id}}.',
          allowed_callers: ['@antigravity'],
          caller_keys: { agy: hashCallerKey(KEY) },
          // o filho termina na hora (ignora o prompt no stdin): só o caminho até o run importa aqui
          args: ['-e', 'process.exit(0)'],
        },
      },
    }),
  );
  const clients = {};
  const start = async (env, name) => {
    const c = await spawnClient(env);
    clients[name] = c;
    const eff = (await c.call('register_agent', { name, provider: 'antigravity' })).data.effective_name;
    return c.call('start_agent', { from: eff, launcher: 'claude', task: 'x' });
  };
  // sem chave: a mesma resposta de um launcher que não existe, com a dica sobre o ambiente
  const semChave = await start({}, 'agy-a');
  assert.equal(semChave.data.code, 'unknown_launcher');
  assert.match(semChave.data.error, /falta AGENT_BUS_CALLER_KEY válida/);
  // chave curta é ignorada (como se não houvesse)
  const curta = await start({ AGENT_BUS_CALLER_KEY: 'outra' }, 'agy-b');
  assert.match(curta.data.error, /falta AGENT_BUS_CALLER_KEY válida/);
  // chave errada: nada que diferencie de um launcher inexistente; o motivo vai para o stderr do servidor
  const errada = await start({ AGENT_BUS_CALLER_KEY: 'uma-chave-errada-mas-comprida-0123456789' }, 'agy-c');
  assert.equal(errada.data.code, 'unknown_launcher');
  assert.doesNotMatch(errada.data.error, /AGENT_BUS_CALLER_KEY|caller_keys/);
  await delay(50);
  assert.match(clients['agy-c'].stderr, /não está em caller_keys/);
  // chave certa vinda do ambiente real do processo (com espaço/quebra de linha de quem colou)
  const certa = await start({ AGENT_BUS_CALLER_KEY: ` ${KEY}\n` }, 'agy-d');
  assert.equal(certa.isError, false, JSON.stringify(certa.data));
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  try {
    assert.equal(db.getRun(certa.data.run_id).caller_key, 'agy');
    // espera o runner real terminar (o filho sai na hora) antes de a pasta ser apagada
    for (let i = 0; i < 200 && ['starting', 'running'].includes(db.getRun(certa.data.run_id).status); i++) await delay(50);
    assert.notEqual(db.getRun(certa.data.run_id).status, 'running');
  } finally {
    db.close();
  }
});

test('--check-launchers mostra o motivo exato; o agente só vê "inválido"', async (t) => {
  const { dbPath, spawnClient } = setup(t);
  const cli = () => spawnSync(process.execPath, [CLI, '--check-launchers', '--db', dbPath], { encoding: 'utf8', timeout: 10_000 });
  assert.match(cli().stdout, /não existe/);
  fs.writeFileSync(launchersPath(dbPath), JSON.stringify({ launchers: { claude: { command: process.execPath, cwd: path.join(path.dirname(dbPath), 'pasta-secreta'), prompt: 'x', allowed_callers: ['a'] } } }));
  const bad = cli();
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /pasta-secreta|prompt deve citar/);
  const c = await spawnClient();
  const agyName = (await c.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).data.effective_name;
  const r = await c.call('start_agent', { from: agyName, launcher: 'claude', task: 'x' });
  assert.equal(r.data.code, 'invalid_launchers');
  assert.doesNotMatch(r.data.error, /pasta-secreta|claude/);
  fs.writeFileSync(launchersPath(dbPath), JSON.stringify({ launchers: { claude: { command: process.execPath, cwd: path.dirname(dbPath), prompt: '{{agent_name}} {{message_id}}', allowed_callers: ['a'] } } }));
  assert.match(cli().stdout, /OK \(claude\)/);
});

test('--new-caller-key imprime a chave e o hash dela', () => {
  const r = spawnSync(process.execPath, [CLI, '--new-caller-key'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  const key = /AGENT_BUS_CALLER_KEY=(\S+)/.exec(r.stdout)?.[1];
  assert.match(key ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.ok(r.stdout.includes(`"${hashCallerKey(key)}"`));
});

test('banco com a tabela runs de antes de caller_key/model ganha as colunas ao abrir', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const dbPath = path.join(dir, 'bus.db');
  const fresh = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  fresh.db.exec('ALTER TABLE runs DROP COLUMN caller_key; ALTER TABLE runs DROP COLUMN model;');
  fresh.close();
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  try {
    const cols = db.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
    assert.ok(cols.includes('caller_key') && cols.includes('model'));
    const run = db.txSync(() => db.createRunTx({ launcher: 'x', caller: 'a', callerBrokerId: null, callerKey: 'agy', model: 'gemini-4-neon-high', provider: 'other', tokenHash: 'h', timeoutS: 60 }));
    assert.equal(run.caller_key, 'agy');
    assert.equal(run.model, 'gemini-4-neon-high');
  } finally {
    db.close();
  }
});

test('AGENT_BUS_RETENTION_DAYS fica gravada no banco; um cliente sem ela, ou com ela inválida, não muda nada', async (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const dbPath = path.join(dir, 'bus.db');
  const abre = async (value) => {
    const c = new StdioClient(dbPath, { env: { AGENT_BUS_RETENTION_DAYS: value } }); // undefined: não vai ao filho
    await c.init();
    await c.close();
    return c.stderr;
  };
  const gravada = () => {
    const db = new DatabaseSync(dbPath);
    try {
      return db.prepare("SELECT value FROM settings WHERE key = 'retention_days'").get().value;
    } finally {
      db.close();
    }
  };
  await abre('0');
  assert.equal(gravada(), '0');
  await abre(undefined);
  assert.equal(gravada(), '0');
  assert.match(await abre('abc'), /AGENT_BUS_RETENTION_DAYS=abc ignorado .* usando a gravada no banco/);
  assert.equal(gravada(), '0');
  await abre('14');
  assert.equal(gravada(), '14');
});
