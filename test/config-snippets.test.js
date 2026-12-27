// Testes dos snippets de configuração (MCP, hooks e watcher em background).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { makeBroker, tempDir } from './helpers.js';
import {
  antigravityFullAccessLauncher,
  antigravityHookConfig,
  checkCommand,
  claudeHookConfig,
  exampleLaunchersConfig,
  renderConfigSnippets,
  serverEntry,
  watchCommand,
} from '../src/config-snippets.js';
import { validateLaunchers } from '../src/launchers.js';
import { validateWorkerConfig } from '../src/worker-config.js';
import { exampleWorkerConfig } from '../src/worker-snippets.js';

const PATHS = {
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  cliPath: 'D:\\tools\\agent-bus\\src\\cli.js',
  dbPath: 'C:\\Users\\alice\\my docs\\.agent-bus\\bus.db',
};

test('serverEntry usa caminhos absolutos', () => {
  assert.deepEqual(serverEntry(PATHS), {
    command: PATHS.nodePath,
    args: [PATHS.cliPath, '--db', PATHS.dbPath],
  });
});

test('checkCommand e watchCommand citam caminhos com espaço; variantes cmd (call) e PowerShell (&)', () => {
  const claudeCmd = checkCommand({ ...PATHS, provider: 'claude-code', format: 'claude-hook' });
  assert.ok(claudeCmd.startsWith(`"${PATHS.nodePath}" "${PATHS.cliPath}" --check`));
  assert.ok(claudeCmd.includes(`--db "${PATHS.dbPath}"`));
  assert.ok(claudeCmd.endsWith('--provider claude-code --format claude-hook'));

  const agyCmd = checkCommand({ ...PATHS, provider: 'antigravity', format: 'antigravity-hook', shell: 'cmd' });
  assert.ok(agyCmd.startsWith(`call "${PATHS.nodePath}"`), 'cmd /c arrancaria as aspas de uma linha que começa com aspa');
  assert.ok(agyCmd.endsWith('--provider antigravity --format antigravity-hook'));

  const watch = watchCommand(PATHS);
  assert.ok(watch.startsWith(`"${PATHS.nodePath}" "${PATHS.cliPath}" --watch`));
  assert.ok(watch.endsWith('--agent <effective_name>'));
  assert.equal(watchCommand({ ...PATHS, shell: 'powershell' }), `& ${watch}`);
});

test('claudeHookConfig segue o formato UserPromptSubmit do Claude Code', () => {
  const cfg = claudeHookConfig(PATHS);
  assert.ok(Array.isArray(cfg.hooks.UserPromptSubmit));
  assert.equal(cfg.hooks.UserPromptSubmit.length, 1);
  const handler = cfg.hooks.UserPromptSubmit[0].hooks[0];
  assert.equal(handler.type, 'command');
  assert.equal(handler.timeout, 5);
  assert.ok(handler.command.includes('--format claude-hook'));
  assert.ok(handler.command.includes('--provider claude-code'));
});

test('antigravityHookConfig segue o formato flat de PreInvocation do Antigravity', () => {
  const cfg = antigravityHookConfig(PATHS);
  const pre = cfg['agent-bus-inbox'].PreInvocation;
  assert.ok(Array.isArray(pre));
  assert.equal(pre.length, 1);
  assert.equal(pre[0].type, 'command');
  assert.equal(pre[0].timeout, 5);
  assert.ok(pre[0].command.includes('--format antigravity-hook'));
  assert.ok(pre[0].command.includes('--provider antigravity'));
  assert.ok(pre[0].command.startsWith('call '));
  assert.equal('matcher' in pre[0], false);
  assert.equal('hooks' in pre[0], false);
});

test('renderConfigSnippets inclui MCP, hooks e watcher para Claude Code e Antigravity', () => {
  const out = renderConfigSnippets(PATHS);
  assert.ok(out.includes('== Claude Desktop =='));
  assert.ok(out.includes('== Claude Code =='));
  assert.ok(out.includes('== Google Antigravity (App, IDE e CLI agy) =='));
  assert.ok(out.includes('== Gemini CLI =='));
  assert.ok(out.includes('UserPromptSubmit'));
  assert.ok(out.includes('PreInvocation'));
  assert.ok(out.includes('--format claude-hook'));
  assert.ok(out.includes('--format antigravity-hook'));
  assert.ok(out.includes('--watch'));
  assert.ok(out.includes('timeoutSeconds'));
  assert.ok(out.includes(JSON.stringify(claudeHookConfig(PATHS), null, 2)));
  assert.ok(out.includes(JSON.stringify(antigravityHookConfig(PATHS), null, 2)));
  assert.ok(out.includes('== Launchers (start_agent) =='));
  assert.ok(out.includes('launchers.json'));
  // a receita de acesso total só aparece depois do aviso, fora do exemplo padrão
  const warning = out.indexOf('ATENÇÃO, leia antes de copiar');
  const recipe = out.indexOf(JSON.stringify({ antigravity: antigravityFullAccessLauncher() }, null, 2));
  assert.ok(out.indexOf(JSON.stringify(exampleLaunchersConfig(), null, 2)) < warning);
  assert.ok(warning > 0 && warning < recipe);
  assert.ok(out.indexOf('--dangerously-skip-permissions') > warning);
});

test('exampleLaunchersConfig passa em validateLaunchers e não libera wildcard nem start_agent nem {{task}}', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const cfg = exampleLaunchersConfig({ claudePath: process.execPath, cwd: dir });
  assert.equal(JSON.stringify(cfg).includes('dangerously-skip-permissions'), false, 'o exemplo padrão não libera tudo');
  const validated = validateLaunchers(cfg);
  assert.deepEqual([...validated.launchers.keys()], ['claude']);
  const claude = validated.launchers.get('claude');
  assert.ok(claude);
  assert.ok(claude.args.includes('{{mcp_config}}'));
  assert.equal(claude.args.includes('mcp__agent-bus__*'), false, 'nunca usar wildcard em --allowedTools');
  assert.equal(claude.args.some((a) => a.includes('start_agent')), false, 'start_agent deve ficar fora do filho');
  assert.equal(claude.prompt.includes('{{task}}'), false, 'a tarefa vai pelo bus, nunca pelo prompt');
  assert.match(claude.prompt, /task_message/);
});

test('antigravityFullAccessLauncher passa em validateLaunchers, sozinho e junto do exemplo padrão', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const cfg = exampleLaunchersConfig({ claudePath: process.execPath, cwd: dir });
  const antigravity = antigravityFullAccessLauncher({ agyPath: process.execPath, cwd: dir });
  assert.equal(validateLaunchers({ launchers: { antigravity } }).launchers.size, 1);
  const agy = validateLaunchers({ ...cfg, launchers: { ...cfg.launchers, antigravity } }).launchers.get('antigravity');
  assert.ok(agy);
  assert.ok(agy.args.includes('--dangerously-skip-permissions'), 'é o motivo do aviso no --print-config');
  assert.equal(agy.promptVia, 'arg');
  assert.equal(agy.maxConcurrent, 1);
  assert.ok(agy.args.includes('--no-server'));
  assert.ok(agy.args.includes('--model'));
  const ptIdx = agy.args.indexOf('--print-timeout');
  assert.ok(ptIdx >= 0 && parseInt(agy.args[ptIdx + 1], 10) < agy.timeoutS, '--print-timeout menor que timeout_s');
  assert.equal(agy.prompt.includes('{{task}}'), false);
  assert.match(agy.prompt, /task_message.*pending_unread/);
});

test('exampleWorkerConfig passa na validação do worker, só lê e não manda o log', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const { claude } = Object.fromEntries(validateWorkerConfig(exampleWorkerConfig({ claudePath: process.execPath, cwd: dir })).launchers);
  assert.equal(claude.args[claude.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
  assert.ok(claude.args.includes('--restricted'));
  assert.equal(claude.sendLog, false);
});

// Execução real dos snippets nos shells em que cada cliente os roda (Windows): caminho do banco com espaço.
test('snippets rodam de verdade: hook do Antigravity via cmd /c (com e sem /s) e watcher no PowerShell', { skip: process.platform !== 'win32' }, async (t) => {
  const { spawnSync } = await import('node:child_process');
  const fs = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dir, cleanup } = tempDir();
  const spaced = path.join(dir, 'pasta com espaço');
  fs.mkdirSync(spaced);
  const paths = { nodePath: process.execPath, cliPath: fileURLToPath(new URL('../src/cli.js', import.meta.url)), dbPath: path.join(spaced, 'bus.db') };
  const a = makeBroker(paths.dbPath, { now: () => Date.now() });
  const b = makeBroker(paths.dbPath, { now: () => Date.now() });
  t.after(() => {
    a.db.close();
    b.db.close();
    cleanup(); // depois de fechar: o Windows não apaga arquivo aberto
  });
  const aName = (await a.session.call('register_agent', { name: 'antigravity', provider: 'antigravity' })).effective_name;
  const bName = (await b.session.call('register_agent', { name: 'claude-code', provider: 'claude-code' })).effective_name;
  await b.session.call('send_message', { from: bName, to: aName, body: 'x', subject: 'oi' });

  const hook = antigravityHookConfig(paths)['agent-bus-inbox'].PreInvocation[0].command;
  const input = '{"invocationNum":0}';
  // cmd /c sem /s, linha passada como está (como um cliente que monta "cmd /c <comando>")
  const plain = spawnSync('cmd.exe', ['/d', '/c', hook], { input, encoding: 'utf8', windowsVerbatimArguments: true, timeout: 20_000 });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(JSON.parse(plain.stdout).injectSteps[0].systemMessage.systemMessage, /#\d+ de um agente claude-code /);
  // shell: true do Node = cmd /d /s /c "<comando>"
  const viaShell = spawnSync(hook, { shell: true, input, encoding: 'utf8', timeout: 20_000 });
  assert.equal(viaShell.status, 0, viaShell.stderr);
  assert.ok(JSON.parse(viaShell.stdout).injectSteps);

  const ps = watchCommand({ ...paths, agent: bName, shell: 'powershell' }).replace('--watch', '--watch --timeout 1');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `${ps}; exit $LASTEXITCODE`], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 3, `esperava timeout (3); stderr: ${r.stderr}`);
});
