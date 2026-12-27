// Acompanhamento de runs: parser do stream-json (Claude Code e agy), leitura incremental do log, API e renderização.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ACTIVITY_LIMITS, ActivityParser, RunActivityStore } from '../src/activity.js';
import { AgentBusDB, hashRunToken, runLogPath } from '../src/db.js';
import { activityHint, describeNow, renderStep, toolLabel } from '../src/dashboard-render.js';
import { antigravityFullAccessLauncher, exampleLaunchersConfig } from '../src/config-snippets.js';
import { LAUNCHERS_FILE, configuredModel, streamsOutput, validateLaunchers } from '../src/launchers.js';
import { createWebServer } from '../src/web-server.js';
import { delay, tempDir } from './helpers.js';

const TOKEN = 'c'.repeat(48);
const lines = (...evs) => evs.map((e) => `${typeof e === 'string' ? e : JSON.stringify(e)}\n`).join('');
const parse = (text, { finish = true } = {}) => {
  const p = new ActivityParser();
  p.feed(Buffer.from(text));
  if (finish) p.finish();
  return p;
};
const steps = (p) => [...p.steps.values()];

// formatos capturados de agy 1.6 e claude -p (só os campos que importam)
const agy = {
  init: { event: 'init', conversation_id: 'c1', init: { cwd: 'x', tools: [] } },
  step: (i, state, type, extra = {}) => ({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: i, state, step_type: type, ...extra } }),
  tool: (i, state, name, parameters, extra = {}) => agy.step(i, state, 'tool', { tool_name: name, tool_info: { name, parameters, ...extra }, ...(state === 'DONE' ? { duration_seconds: 0.5 } : {}) }),
};
const claude = {
  init: { type: 'system', subtype: 'init', model: 'claude-x' },
  say: (...content) => ({ type: 'assistant', message: { content }, parent_tool_use_id: null, timestamp: '2026-01-01T00:00:00.000Z' }),
  done: (id, content, is_error = false) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] }, timestamp: '2026-01-01T00:00:01.500Z' }),
};

test('agy: ferramenta abre e fecha no mesmo passo, texto em pedaços vira uma fala e o fim traz os tokens', () => {
  const p = parse(
    lines(
      agy.init,
      agy.step(0, 'DONE', 'user_input'),
      agy.step(1, 'DONE', 'agent_response', { duration_seconds: 3 }), // só pensou: não vira passo
      agy.tool(2, 'ACTIVE', 'run_command', { CommandLine: 'echo oi' }),
    ),
    { finish: false },
  );
  assert.deepEqual(p.current(), { kind: 'tool', state: 'active', label: 'run_command: echo oi' });
  p.feed(
    Buffer.from(
      lines(
        agy.tool(2, 'DONE', 'run_command', { CommandLine: 'echo oi' }, { output: 'oi' }),
        agy.tool(3, 'DONE', 'call_mcp_tool', { ServerName: 'agent-bus', ToolName: 'read_inbox', Arguments: '{"agent_name":"a-run-1"}' }),
        agy.step(4, 'ACTIVE', 'agent_response', { text_delta: 'Olá, ' }),
        agy.step(4, 'DONE', 'agent_response', { text_delta: 'pronto.' }),
        { event: 'result', result: { status: 'SUCCESS', response: 'Olá, pronto.', duration_seconds: 10, usage: { total_tokens: 42 } } },
      ),
    ),
  );
  p.finish();
  const [cmd, mcp, text, end] = steps(p);
  assert.equal(steps(p).length, 4);
  assert.equal(p.streaming, true);
  assert.deepEqual([cmd.state, cmd.output, cmd.duration_ms], ['done', 'oi', 500]);
  assert.equal(mcp.title, 'agent-bus · read_inbox', 'mostra a tool MCP, não o invólucro');
  assert.match(mcp.input, /"agent_name": "a-run-1"/);
  assert.equal(text.text, 'Olá, pronto.');
  assert.deepEqual([end.kind, end.tokens, end.duration_ms, end.text], ['result', 42, 10_000, ''], 'a resposta já apareceu como fala');

  // No agy 1.6 real, total_tokens traz só input + output e deixa cache_read_tokens separado.
  const realUsage = parse(
    lines(agy.init, {
      event: 'result',
      result: { status: 'SUCCESS', response: 'ok', duration_seconds: 45.6, usage: { input_tokens: 31406, output_tokens: 2185, thinking_tokens: 1431, cache_read_tokens: 87859, total_tokens: 33591 } },
    }),
  );
  assert.equal(steps(realUsage)[0].tokens, 33591 + 87859);

  // Se versão futura do agy já incluir cache_read_tokens em total_tokens, Math.max evita duplicar.
  const futureUsage = parse(
    lines(agy.init, {
      event: 'result',
      result: { status: 'SUCCESS', response: 'ok', duration_seconds: 10, usage: { input_tokens: 31406, output_tokens: 2185, cache_read_tokens: 87859, total_tokens: 121450 } },
    }),
  );
  assert.equal(steps(futureUsage)[0].tokens, 121450);

  // Overflow adversarial não vira Infinity.
  const overflow = parse(lines(agy.init, { event: 'result', result: { status: 'SUCCESS', usage: { cache_read_tokens: 1e308, cache_creation_tokens: 1e308 } } }));
  assert.equal(steps(overflow)[0].tokens, null);
});

test('claude: tool_result casa com o tool_use, erro aparece como erro e o passo de sub-agente é marcado', () => {
  const p = parse(
    lines(
      claude.init,
      claude.say({ type: 'thinking', thinking: 'hm' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }),
      claude.say({ type: 'tool_use', id: 't2', name: 'mcp__agent-bus__send_message', input: { to: 'x' } }),
      claude.done('t2', [{ type: 'text', text: 'negado' }], true),
      claude.done('t1', 'a.txt'),
      { ...claude.say({ type: 'text', text: 'dentro' }), parent_tool_use_id: 't9' },
      { type: 'result', subtype: 'success', is_error: false, result: 'dentro', duration_ms: 1000, total_cost_usd: 0.5, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 } },
    ),
  );
  const [think, bash, send, text, end] = steps(p);
  assert.equal(p.model, 'claude-x');
  assert.equal(think.kind, 'thinking');
  assert.deepEqual([bash.summary, bash.state, bash.output, bash.duration_ms], ['ls', 'done', 'a.txt', 1500]);
  assert.deepEqual([send.title, send.state, send.output], ['agent-bus · send_message', 'error', 'negado']);
  assert.equal(text.nested, true);
  assert.deepEqual([end.tokens, end.cost_usd], [6, 0.5]);
});

test('log em texto ou json (sem stream): vira saída/resultado, sem dizer que transmite', () => {
  const p = parse('linha 1\n\u001b[31mlinha 2\u001b[0m\n{quebrado\n[agent-bus: timeout após 5 s]\n');
  assert.equal(p.streaming, false);
  assert.deepEqual(steps(p).map((s) => [s.kind, s.text]), [['output', 'linha 1\nlinha 2\n{quebrado'], ['notice', 'timeout após 5 s']]);
  const j = parse(JSON.stringify({ duration_ms: 5, type: 'result', result: 'feito', is_error: false })); // sem \n no fim
  assert.deepEqual(steps(j).map((s) => [s.kind, s.text]), [['result', 'feito']]);
  assert.equal(j.streaming, null);
});

test('plano do agente (update_steps, TodoWrite) sai dos passos e avisa quem acompanha', () => {
  const p = parse(lines(agy.init, agy.tool(1, 'DONE', 'update_steps', { steps: [{ status: 'done', title: 'ler' }, { status: 'in_progress', title: 'corrigir' }, null] })), { finish: false });
  assert.equal(p.steps.size, 0);
  assert.deepEqual(p.plan, [{ title: 'ler', status: 'done' }, { title: 'corrigir', status: 'active' }]);
  const { rev } = p;
  p.feed(Buffer.from(lines(claude.say({ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ status: 'completed', content: 'tudo' }] } }), claude.done('t1', 'ok'))));
  assert.deepEqual(p.plan, [{ title: 'tudo', status: 'done' }]);
  assert.ok(p.rev > rev);
  assert.equal(parse(lines(agy.tool(1, 'DONE', 'update_steps', { steps: 'x' }))).steps.size, 1, 'formato estranho continua um passo comum');
});

test('eventos com formato inesperado não derrubam o parser', () => {
  const p = parse(
    lines(
      '{"event":"step_update"}', '{"event":"result","result":null}', '{"event":"init"}', '{"event":"novo"}', '{"type":"assistant"}', '{"type":"assistant","message":{"content":[null,1,{"type":"tool_use"}]}}',
      '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"nada"}]}}', '{"type":"result","usage":[],"errors":["x"]}', '{"event":"step_update","step_update":{"step_type":"tool"}}', 'null', '[1]', '{}',
    ),
  );
  assert.ok(steps(p).length > 0);
  assert.equal(p.steps.has('__proto__'), false);
});

test('bytes em qualquer corte (inclusive no meio de um acento) dão os mesmos passos', () => {
  const text = lines(agy.init, agy.step(4, 'ACTIVE', 'agent_response', { text_delta: 'ação 🚀 ' }), agy.step(4, 'DONE', 'agent_response', { text_delta: 'é isso' }), 'fim é');
  const whole = steps(parse(text)).map((s) => s.text);
  const p = new ActivityParser();
  for (const b of Buffer.from(text)) p.feed(Buffer.from([b]));
  p.finish();
  assert.deepEqual(steps(p).map((s) => s.text), whole);
  assert.equal(whole[0], 'ação 🚀 é isso');
});

test('limites: textos cortados, passos antigos saem e a página avisa que há mais', () => {
  const big = 'x'.repeat(100_000);
  const p = parse(lines(agy.tool(1, 'DONE', 'run_command', { CommandLine: big }, { output: big })));
  const [s] = steps(p);
  assert.ok(s.input.length < ACTIVITY_LIMITS.input + 60 && s.output.length < ACTIVITY_LIMITS.output + 60 && s.summary.length <= ACTIVITY_LIMITS.summary + 1);

  const many = parse(lines(...Array.from({ length: ACTIVITY_LIMITS.steps + 5 }, (_, i) => agy.tool(i, 'DONE', 't', { n: i }))));
  assert.equal(many.steps.size, ACTIVITY_LIMITS.steps);
  assert.equal(many.dropped, 5);
  const seen = new Set();
  let rev = 0;
  let more = true;
  while (more) {
    const page = many.since(rev);
    assert.ok(page.steps.length <= ACTIVITY_LIMITS.page);
    for (const st of page.steps) seen.add(st.id);
    ({ rev, more } = page);
  }
  assert.equal(seen.size, ACTIVITY_LIMITS.steps, 'as páginas cobrem todos os passos');
});

test('store: lê só o que cresceu, fecha passos abertos quando o run acaba e recomeça se o log encolher', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const dbPath = path.join(dir, 'bus.db');
  const file = runLogPath(dbPath, 1);
  const store = new RunActivityStore(dbPath);
  const run = { id: 1, status: 'running' };
  assert.deepEqual(store.read(run).steps, [], 'sem log ainda');
  assert.equal(store.summary(run), null);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines(agy.init, agy.tool(1, 'DONE', 'a', {})));
  const first = store.read(run);
  assert.equal(first.reset, true);
  assert.equal(first.steps.length, 1);
  assert.deepEqual(store.read(run, first.cursor).steps, [], 'nada mudou');

  fs.appendFileSync(file, lines(agy.tool(2, 'ACTIVE', 'b', {})));
  const second = store.read(run, first.cursor);
  assert.deepEqual([second.reset, second.steps.map((s) => s.title)], [false, ['b']]);
  assert.equal(store.summary(run).now.label, 'b');

  const third = store.read({ ...run, status: 'cancelled' }, second.cursor);
  assert.deepEqual(third.steps.map((s) => [s.title, s.state]), [['b', 'interrupted']]);

  assert.equal(store.read(run, 'outro.99').reset, true, 'cursor de outro servidor recebe tudo');
  fs.writeFileSync(file, lines('novo'));
  const again = store.read(run, third.cursor);
  assert.deepEqual([again.reset, again.steps.map((s) => s.text)], [true, ['novo']]);
});

async function setup(t) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const db = new AgentBusDB({ path: dbPath, retentionDays: 0 });
  const web = await createWebServer({ db, port: 0, token: TOKEN, sseIntervalMs: 30 });
  t.after(async () => {
    await web.close();
    db.close();
    cleanup();
  });
  const headers = { host: `127.0.0.1:${web.port}`, authorization: `Bearer ${TOKEN}` };
  const open = (p, extra = {}) =>
    new Promise((resolve, reject) => {
      http.request({ host: '127.0.0.1', port: web.port, path: p, headers, ...extra }, resolve).on('error', reject).end();
    });
  const get = async (p, extra) => {
    const res = await open(p, extra);
    let text = '';
    for await (const c of res) text += c;
    return { status: res.statusCode, json: JSON.parse(text) };
  };
  const run = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'antigravity', caller: 'claude-code', callerBrokerId: 'b', provider: 'antigravity', tokenHash: hashRunToken('t') });
    db.markRunStarted(r.id, { wrapperPid: process.pid, childPid: null });
    return db.getRun(r.id);
  });
  const file = runLogPath(dbPath, run.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return { dir, db, run, file, open, get, headers };
}

test('GET /api/runs/:id/activity: autenticado, incremental, sem token, e /api/state resume o run ativo', async (t) => {
  const { dir, db, run, file, get, headers } = await setup(t);
  const url = `/api/runs/${run.id}/activity`;
  assert.equal((await get(url, { headers: { host: headers.host } })).status, 403);
  assert.equal((await get(url, { method: 'POST' })).status, 405);
  assert.equal((await get('/api/runs/999/activity')).status, 404);

  assert.equal((await get(url)).json.live_output, null, 'sem launchers.json não dá para saber');
  const cfg = exampleLaunchersConfig({ claudePath: process.execPath, cwd: dir });
  const base = Object.values(cfg.launchers)[0];
  fs.writeFileSync(path.join(dir, LAUNCHERS_FILE), JSON.stringify({ launchers: { antigravity: { ...base, args: base.args.map((a) => (a === 'stream-json' ? 'json' : a)) } } }), { mode: 0o600 });
  assert.equal((await get(url)).json.live_output, false);

  fs.writeFileSync(file, lines(agy.init, agy.tool(1, 'ACTIVE', 'run_command', { CommandLine: 'npm test' })));
  const a = (await get(url)).json;
  assert.equal(a.steps[0].summary, 'npm test');
  assert.equal(a.model, 'sonnet', 'run legado sem model gravado usa o --model do launcher');
  assert.equal(a.run.caller, 'claude-code');
  assert.equal('token_hash' in a.run, false);
  assert.ok(a.last_output_at > 0);
  const st = (await get('/api/state')).json;
  assert.equal(st.runs[0].activity.now.label, 'run_command: npm test');

  db.finishRun(run.id, { status: 'done', exitCode: 0 });
  const b = (await get(`${url}?cursor=${a.cursor}`)).json;
  assert.deepEqual([b.reset, b.run.status, b.steps[0].state], [false, 'done', 'interrupted']);
  assert.equal('activity' in (await get('/api/state')).json.runs[0], false, 'run encerrado não é relido a cada estado');

  // Run novo com model gravado no banco preserva o modelo original mesmo se launchers.json mudar depois.
  const pinned = db.txSync(() => {
    const r = db.createRunTx({ launcher: 'antigravity', caller: 'claude-code', callerBrokerId: 'b', model: 'gemini-4-neon-high', provider: 'antigravity', tokenHash: hashRunToken('t2') });
    db.markRunStarted(r.id, { wrapperPid: process.pid, childPid: null });
    return db.getRun(r.id);
  });
  fs.writeFileSync(runLogPath(path.join(dir, 'bus.db'), pinned.id), lines(agy.init, agy.tool(1, 'DONE', 'read_file', { Path: 'a.js' })));
  fs.writeFileSync(path.join(dir, LAUNCHERS_FILE), JSON.stringify({ launchers: { antigravity: { ...base, args: base.args.map((x) => (x === 'sonnet' ? 'outro-modelo' : x)) } } }), { mode: 0o600 });
  assert.equal((await get(`/api/runs/${pinned.id}/activity`)).json.model, 'gemini-4-neon-high');
  db.finishRun(pinned.id, { status: 'done', exitCode: 0 });
});

test('SSE avisa com `activity` quando o log de um run ativo cresce, sem disparar `changed`', async (t) => {
  const { file, open } = await setup(t);
  const res = await open('/api/events');
  t.after(() => res.destroy());
  let got = '';
  res.on('data', (c) => (got += c));
  const until = async (re, msg) => {
    const end = performance.now() + 5_000;
    while (!re.test(got)) {
      if (performance.now() > end) assert.fail(msg);
      await delay(10);
    }
  };
  await until(/event: changed/, 'estado inicial');
  await until(/event: activity/, 'resumo inicial');
  await delay(100);
  got = '';
  fs.writeFileSync(file, lines(agy.init, agy.tool(1, 'ACTIVE', 'run_command', { CommandLine: 'npm test' })));
  await until(/event: activity\ndata: .*npm test/, 'saída nova deve gerar um evento');
  assert.doesNotMatch(got, /event: changed/, 'a tela inteira não recarrega a cada linha de log');
});

test('renderStep só usa textContent; describeNow e activityHint explicam o estado', () => {
  const doc = {
    createElement: (tag) => ({ tag, className: '', textContent: '', dataset: {}, childNodes: [], append(...n) { this.childNodes.push(...n); } }),
  };
  const walk = (n) => [n, ...n.childNodes.flatMap(walk)];
  const evil = '<img src=x onerror=alert(1)>';
  const nodes = walk(renderStep(doc, { id: 1, kind: 'tool', state: 'error', title: evil, summary: evil, input: evil, output: evil, duration_ms: 2400 }));
  assert.equal(nodes.filter((n) => n.textContent === evil).length, 5);
  assert.ok(nodes.some((n) => n.textContent === 'erro · 2 s'));
  assert.ok(nodes.every((n) => !('innerHTML' in n)));

  assert.equal(describeNow(null), 'Sem saída ainda');
  assert.equal(describeNow({ last_output_at: 1, now: null }), 'Pensando…');
  assert.equal(describeNow({ now: { kind: 'tool', state: 'active', label: 'run_command: npm test' } }), 'Executando npm test');
  assert.equal(describeNow({ now: { kind: 'tool', state: 'active', label: 'Read: C:\\w\\soma.js' } }), 'Lendo soma.js');
  assert.equal(describeNow({ now: { kind: 'tool', state: 'done', label: 'x' } }), 'Pensando…');
  assert.deepEqual(toolLabel({ title: 'Edit', summary: '/a/b.js', state: 'done' }), { verb: 'Editou', target: 'b.js', full: '/a/b.js' });
  assert.deepEqual(toolLabel({ title: 'agent-bus · read_inbox', summary: '{}', state: 'done' }).target, '');
  assert.equal(toolLabel({ title: 'desconhecida', summary: 'x', state: 'done' }).verb, 'desconhecida');

  const active = { launcher: 'antigravity', status: 'running' };
  assert.match(activityHint({ run: active, streaming: null, live_output: false, stepCount: 0 }), /stream-json/);
  assert.match(activityHint({ run: active, streaming: null, live_output: true, stepCount: 0 }), /primeira saída/);
  assert.equal(activityHint({ run: active, streaming: true, live_output: false, stepCount: 3 }), '');
  assert.match(activityHint({ run: { status: 'done', has_log: true }, stepCount: 0 }), /sem escrever/);
});

test('streamsOutput e configuredModel reconhecem as grafias e os exemplos do --print-config já transmitem', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  assert.equal(streamsOutput({ args: ['-p', '--output-format', 'stream-json'] }), true);
  assert.equal(streamsOutput({ args: ['--output-format=stream-json'] }), true);
  assert.equal(streamsOutput({ args: ['--output-format', 'json', 'stream-json'] }), false);
  assert.equal(configuredModel({ args: ['-p', '--model', 'gemini-4-neon-high'] }), 'gemini-4-neon-high');
  assert.equal(configuredModel({ args: ['--model=gemini-4-hydrogen-medium'] }), 'gemini-4-hydrogen-medium');
  assert.equal(configuredModel({ args: ['--model=a', '--model', 'b'] }), 'b', 'última ocorrência vence');
  assert.equal(configuredModel({ args: ['--', '--model', 'x'] }), null, 'depois de -- é posicional');
  assert.equal(configuredModel({ args: ['--model', '{{prompt}}'] }), null, 'ignora placeholder');
  assert.equal(configuredModel({ args: ['-m', 'mensagem'] }), null, '-m não é --model fora do gemini-cli');
  assert.equal(configuredModel({ provider: 'gemini-cli', args: ['-m', 'gemini-2.5-pro'] }), 'gemini-2.5-pro');
  assert.equal(configuredModel({ provider: 'gemini-cli', args: ['-m', '{{prompt}}'] }), null);
  assert.equal(configuredModel({ args: ['--model', '--verbose'] }), null);
  const launchers = {
    ...exampleLaunchersConfig({ claudePath: process.execPath, cwd: dir }).launchers,
    antigravity: antigravityFullAccessLauncher({ agyPath: process.execPath, cwd: dir }),
  };
  for (const l of validateLaunchers({ launchers }).launchers.values()) {
    assert.equal(streamsOutput(l), true);
    assert.ok(configuredModel(l), `launcher ${l.name} deve fixar --model`);
  }
});
