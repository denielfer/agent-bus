// launchers.json: leitura, validação estrita e montagem do comando (sem a tarefa, nunca).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildCommand, getLauncher, hashCallerKey, launchersPath, loadLaunchers, newCallerKey, usesMcpConfig, validateLaunchers } from '../src/launchers.js';
import { tempDir } from './helpers.js';

function base(dir, over = {}) {
  return {
    provider: 'claude-code',
    command: process.execPath,
    args: ['-p', '--mcp-config', '{{mcp_config}}'],
    cwd: dir,
    prompt: 'Registre-se como {{agent_name}} e faça a tarefa da mensagem #{{message_id}} (de {{caller}}).',
    allowed_callers: ['@claude-code', 'antigravity'],
    ...over,
  };
}

function withFile(t, cfg) {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const dbPath = path.join(dir, 'bus.db');
  if (cfg !== undefined) fs.writeFileSync(launchersPath(dbPath), typeof cfg === 'string' ? cfg : JSON.stringify(typeof cfg === 'function' ? cfg(dir) : cfg));
  return { dir, dbPath };
}

const invalid = (re) => (err) => {
  assert.equal(err.code, 'invalid_launchers', err.message);
  assert.match(err.message, re);
  return true;
};

test('sem launchers.json: nenhum launcher, e getLauncher explica onde criar', (t) => {
  const { dbPath } = withFile(t);
  assert.equal(loadLaunchers(dbPath).launchers.size, 0);
  assert.throws(() => getLauncher(dbPath, 'claude'), (err) => err.code === 'unknown_launcher' && /Nenhum launcher configurado/.test(err.message));
});

test('launcher válido: padrões, camelCase e imutável', (t) => {
  const { dbPath, dir } = withFile(t, (d) => ({ global_max_concurrent: 3, launchers: { claude: base(d) } }));
  const cfg = loadLaunchers(dbPath);
  assert.equal(cfg.globalMaxConcurrent, 3);
  assert.equal(cfg.globalMaxPerDay, null);
  const l = getLauncher(dbPath, 'claude');
  assert.equal(l.cwd, dir);
  assert.equal(l.promptVia, 'stdin');
  assert.equal(l.timeoutS, 900);
  assert.equal(l.maxConcurrent, 1);
  assert.equal(l.maxPerDay, 20);
  assert.equal(l.callerCooldownS, 0);
  assert.ok(Object.isFrozen(l) && Object.isFrozen(l.args));
  assert.throws(() => getLauncher(dbPath, 'gemini'), (err) => err.code === 'unknown_launcher' && /Disponíveis: claude/.test(err.message));
});

test('BOM do Bloco de Notas é aceito; JSON quebrado é recusado com motivo', (t) => {
  const { dbPath } = withFile(t, (d) => ({ launchers: { claude: base(d) } }));
  fs.writeFileSync(launchersPath(dbPath), `\uFEFF${fs.readFileSync(launchersPath(dbPath), 'utf8')}`);
  assert.equal(loadLaunchers(dbPath).launchers.size, 1);
  fs.writeFileSync(launchersPath(dbPath), '{ "launchers": ');
  assert.throws(() => loadLaunchers(dbPath), invalid(/JSON inválido/));
});

test('validação estrita: cada erro de configuração vira recusa com motivo', (t) => {
  const { dir } = withFile(t);
  const cases = [
    [{ command: 'claude' }, /caminho absoluto/],
    [{ extra: 1 }, /chave desconhecida/],
    [{ prompt: 'faça {{task}} como {{agent_name}} #{{message_id}}' }, /\{\{task\}\} não permitido/],
    [{ prompt: 'faça a tarefa' }, /deve citar \{\{agent_name\}\} e \{\{message_id\}\}/],
    [{ args: ['--x', '{{task}}'] }, /\{\{task\}\} não permitido/],
    [{ prompt_via: 'arg' }, /exatamente uma vez/],
    [{ args: ['{{prompt}}'] }, /só com prompt_via "arg"/],
    [{ prompt_via: 'shell' }, /"stdin" ou "arg"/],
    [{ cwd: path.join(dir, 'nao-existe') }, /não existe/],
    [{ cwd: 'relativo' }, /absoluto/],
    [{ env: { AGENT_BUS_RUN_TOKEN: 'x' } }, /AGENT_BUS_\* são do broker/],
    [{ env: { 'BAD-NAME': 'x' } }, /nome de variável inválido/],
    [{ allowed_callers: [] }, /allowed_callers/],
    [{ allowed_callers: ['human'] }, /não é nome de agente/],
    [{ allowed_callers: ['@inexistente'] }, /não é nome de agente/],
    [{ timeout_s: 5 }, /timeout_s/],
    [{ max_concurrent: 0 }, /max_concurrent/],
    [{ provider: 'openai' }, /provider/],
    [{ args: 'não é lista' }, /args/],
    // quem pede escolhe thread_id e caller: nada disso vira argumento (um "--flag" injetaria opção)
    [{ args: ['--x', '{{thread_id}}'] }, /\{\{thread_id\}\} não permitido/],
    [{ args: ['--from', '{{caller}}'] }, /\{\{caller\}\} não permitido/],
    [{ prompt: 'thread {{thread_id}} {{agent_name}} #{{message_id}}' }, /\{\{thread_id\}\} não permitido/],
  ];
  for (const [over, re] of cases) {
    assert.throws(() => validateLaunchers({ launchers: { claude: base(dir, over) } }), invalid(re), JSON.stringify(over));
  }
  assert.throws(() => validateLaunchers({ launchers: { 'Nome Ruim': base(dir) } }), invalid(/nome de launcher/));
  assert.throws(() => validateLaunchers({ launchers: {}, extra: 1 }), invalid(/chave desconhecida no topo/));
  assert.throws(() => validateLaunchers({ global_max_per_day: 0, launchers: {} }), invalid(/global_max_per_day/));
});

test('buildCommand: prompt por stdin, placeholders trocados e a tarefa fora do comando', (t) => {
  const { dir } = withFile(t);
  const { launchers } = validateLaunchers({ launchers: { claude: base(dir, { env: { MODO: 'x' } }) } });
  const l = launchers.get('claude');
  assert.equal(usesMcpConfig(l), true);
  const vars = { agent_name: 'claude-run-7', message_id: 42, caller: 'antigravity', mcp_config: 'C:\\tmp\\run-7.json' };
  const c = buildCommand(l, vars);
  assert.equal(c.command, process.execPath);
  assert.deepEqual(c.args, ['-p', '--mcp-config', 'C:\\tmp\\run-7.json']);
  assert.equal(c.cwd, dir);
  assert.deepEqual(c.env, { MODO: 'x' });
  assert.match(c.stdin, /claude-run-7.*#42.*de antigravity/);
});

test('buildCommand: prompt_via "arg" põe o prompt renderizado no lugar de {{prompt}}', (t) => {
  const { dir } = withFile(t);
  const { launchers } = validateLaunchers({ launchers: { g: base(dir, { prompt_via: 'arg', args: ['-p', '{{prompt}}'] }) } });
  const l = launchers.get('g');
  assert.equal(usesMcpConfig(l), false);
  const c = buildCommand(l, { agent_name: 'g-run-1', message_id: 1, caller: 'c' });
  assert.equal(c.stdin, null);
  assert.equal(c.args[0], '-p');
  assert.match(c.args[1], /^Registre-se como g-run-1 .*#1/);
});

test('POSIX: launchers.json gravável por outros é recusado', { skip: process.platform === 'win32' }, (t) => {
  const { dbPath } = withFile(t, (d) => ({ launchers: { claude: base(d) } }));
  fs.chmodSync(launchersPath(dbPath), 0o666);
  assert.throws(() => loadLaunchers(dbPath), invalid(/outros usuários/));
  fs.chmodSync(launchersPath(dbPath), 0o600);
  assert.equal(loadLaunchers(dbPath).launchers.size, 1);
});

test('.cmd/.bat é recusado na validação no Windows (sem shell, o Node só falharia na hora do run)', { skip: process.platform !== 'win32' }, (t) => {
  const { dbPath } = withFile(t, (d) => ({ launchers: { claude: base(d, { command: 'C:\\npm\\claude.cmd' }) } }));
  assert.throws(() => loadLaunchers(dbPath), invalid(/\.cmd\/\.bat precisam de shell/));
  const { dbPath: bat } = withFile(t, (d) => ({ launchers: { claude: base(d, { command: 'C:\\x\\rodar.BAT' }) } }));
  assert.throws(() => loadLaunchers(bat), invalid(/\.cmd\/\.bat/));
  // o Windows ignora pontos e espaços no fim do nome; ':' depois do drive é fluxo alternativo
  for (const command of ['C:\\x\\a.cmd.', 'C:\\x\\a.cmd ', 'C:\\x\\a.cmd. .']) {
    assert.throws(() => validateLaunchers({ launchers: { claude: base(os.tmpdir(), { command }) } }), invalid(/\.cmd\/\.bat/), command);
  }
  assert.throws(() => validateLaunchers({ launchers: { claude: base(os.tmpdir(), { command: 'C:\\x\\a.cmd::$DATA' }) } }), invalid(/\.cmd\/\.bat|':'/));
  assert.throws(() => validateLaunchers({ launchers: { claude: base(os.tmpdir(), { command: 'C:\\x\\a.exe:fluxo' }) } }), invalid(/':'/));
  assert.throws(() => validateLaunchers({ launchers: { claude: base(os.tmpdir(), { command: '\\\\?\\C:\\x\\a.exe:fluxo' }) } }), invalid(/':'/));
  // caminho longo (\\?\C:\...) e de dispositivo (\\.\C:\...) são válidos
  for (const command of ['\\\\?\\C:\\x\\claude.exe', '\\\\.\\C:\\x\\claude.exe']) {
    assert.equal(validateLaunchers({ launchers: { claude: base(os.tmpdir(), { command }) } }).launchers.get('claude').command, command);
  }
});

test('caller_keys: rótulo → hash sha256 do --new-caller-key; formato estrito e sem repetir hash', (t) => {
  const { dir } = withFile(t);
  const key = newCallerKey();
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  const h = hashCallerKey(key);
  assert.match(h, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hashCallerKey(key), h, 'determinístico');
  const ok = validateLaunchers({ launchers: { claude: base(dir, { caller_keys: { antigravity: h } }) } }).launchers.get('claude');
  assert.deepEqual(ok.callerKeys.get(h), { label: 'antigravity', callers: null });
  // hash em maiúsculas (Get-FileHash/certutil) vale e é normalizado
  const upper = validateLaunchers({ launchers: { claude: base(dir, { caller_keys: { antigravity: h.toUpperCase() } }) } }).launchers.get('claude');
  assert.equal(upper.callerKeys.get(h).label, 'antigravity');
  // forma com callers: a chave só vale para esses nomes/provedores
  const amarrada = validateLaunchers({ launchers: { claude: base(dir, { caller_keys: { agy: { hash: h, callers: ['@antigravity'] } } }) } }).launchers.get('claude');
  assert.deepEqual(amarrada.callerKeys.get(h), { label: 'agy', callers: ['@antigravity'] });
  assert.equal(validateLaunchers({ launchers: { claude: base(dir) } }).launchers.get('claude').callerKeys, null, 'sem caller_keys = sem exigência');
  for (const [ck, re] of [
    [{}, /caller_keys deve ser objeto/],
    [[h], /caller_keys deve ser objeto/],
    [{ antigravity: key }, /sha256/], // a chave em si, no lugar do hash
    [{ 'Rótulo': h }, /rótulo/],
    [{ a: h, b: h }, /repete o hash/],
    [{ a: h, b: h.toUpperCase() }, /repete o hash/],
    [{ a: { hash: h, callers: [] } }, /callers deve listar/],
    [{ a: { hash: h, callers: ['human'] } }, /não é nome de agente/],
    [{ a: { hash: h, extra: 1 } }, /chave desconhecida/],
    [{ a: { callers: ['x'] } }, /sha256/],
    [{ a: 3 }, /deve ser "sha256:…" ou/],
  ]) {
    assert.throws(() => validateLaunchers({ launchers: { claude: base(dir, { caller_keys: ck }) } }), invalid(re));
  }
});
