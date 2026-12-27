// Abertura do dashboard no navegador: atalho .url, aspas para o explorer.exe e limpeza só do próprio arquivo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn as spawnProc, spawnSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { dashboardShortcutFile, dashboardUrlFile, isShortcutFor, openCommand, openInBrowser, removeIfOwned, shortcutContent, writeTokenFile } from '../src/browser.js';
import { AgentBusDB } from '../src/db.js';
import { createWebServer } from '../src/web-server.js';
import { CLI, NO_SPAWN, tempDir } from './helpers.js';

const URL_A = 'http://127.0.0.1:8765/?t=abc123';

/** spawn falso: registra as chamadas e não abre nada. */
function fakeSpawn() {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.unref = () => {};
    return child;
  };
  return { spawn, calls };
}

/** Chamadas que o spawn falso de no-spawn.mjs anotou no stderr do cli.js: [[cmd, ...args], ...]. */
const intercepted = (stderr) => [...stderr.matchAll(/^\[spawn interceptado\] (.*)$/gm)].map((m) => JSON.parse(m[1]));

/** Confere o que o --open pediu: o atalho entre aspas no Windows; fora dele, a URL com um código no lugar do token. */
function assertOpened([call, ...rest], url, dbPath, platform = process.platform) {
  const shortcut = dashboardShortcutFile(dbPath);
  assert.deepEqual(rest, []);
  if (platform === 'win32') return assert.deepEqual(call, [openCommand('win32', url, shortcut).cmd, `"${shortcut}"`]);
  const [origin, token] = url.split('/?t=');
  const [cmd, link] = call;
  assert.equal(cmd, platform === 'darwin' ? 'open' : 'xdg-open');
  assert.match(link.replace(origin, ''), /^\/\?t=[0-9a-f]{48}$/);
  assert.ok(!link.includes(token), 'outras contas leem a linha de comando');
}

/** Status de um GET no dashboard. Vai a 127.0.0.1 com o Host da URL: nem todo sistema resolve *.localhost. */
async function statusOf(url) {
  const { host, port, pathname, search } = new URL(url);
  const [res] = await once(http.get({ host: '127.0.0.1', port, path: pathname + search, headers: { host } }), 'response');
  res.resume();
  return res.statusCode;
}

async function waitFor(cond, what) {
  for (let i = 0; i < 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 100));
  assert.ok(cond(), what);
}

/**
 * Pasta temporária para um `cli.js --web --port 0` de verdade, com o spawn falso. Um hook só, nesta ordem:
 * matar, esperar sair e só então apagar (os hooks after rodam na ordem de registro, e o Windows não
 * apaga o banco aberto).
 */
function webSetup(t) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  let proc;
  let exited;
  t.after(async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) proc.kill();
    await exited;
    cleanup();
  });
  const start = async (extra = []) => {
    proc = spawnProc(process.execPath, [...NO_SPAWN, CLI, '--web', '--port', '0', '--db', dbPath, ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
    exited = new Promise((resolve) => proc.once('exit', (code, signal) => resolve({ code, signal })));
    let stderr = '';
    proc.stderr.on('data', (d) => (stderr += d));
    const url = await new Promise((resolve, reject) => {
      let out = '';
      proc.stdout.on('data', (d) => {
        out += d;
        const m = /dashboard: (\S+)/.exec(out);
        if (m) resolve(m[1]);
      });
      proc.once('exit', () => reject(new Error(`o dashboard saiu antes de imprimir a URL: ${stderr}`)));
    });
    return { proc, url, exited, stderr: () => stderr };
  };
  return { dir, dbPath, start };
}

function setup(t) {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  return { dir, dbPath: path.join(dir, 'bus.db') };
}

test('atalho .url: formato INI com CRLF e reconhecimento sem casar por prefixo', () => {
  const content = shortcutContent(URL_A);
  assert.equal(content, `[InternetShortcut]\r\nURL=${URL_A}\r\n`);
  assert.ok(isShortcutFor(content, URL_A));
  assert.ok(!isShortcutFor(content, 'http://127.0.0.1:8765/?t=abc'), 'token mais curto não é o mesmo atalho');
  assert.ok(!isShortcutFor(shortcutContent('http://127.0.0.1:87650/?t=abc123'), 'http://127.0.0.1:8765/?t=abc123'));
});

test('openCommand: no Windows o atalho vai entre aspas e literal (vírgula no caminho não quebra o explorer)', () => {
  const win = openCommand('win32', URL_A, 'C:\\dados,bus\\dashboard.url', 'C:\\WINDOWS');
  assert.deepEqual(win, { cmd: 'C:\\WINDOWS\\explorer.exe', args: ['"C:\\dados,bus\\dashboard.url"'], verbatim: true });
  // pelo caminho completo, nunca só o nome (que o spawn procuraria na pasta atual), nem com SystemRoot vazio ou relativo
  for (const root of ['', '.', 'Windows']) assert.equal(openCommand('win32', URL_A, 'x', root).cmd, 'C:\\Windows\\explorer.exe', `SystemRoot=${JSON.stringify(root)}`);
  assert.deepEqual(openCommand('darwin', URL_A, 'x'), { cmd: 'open', args: [URL_A], verbatim: false });
  assert.deepEqual(openCommand('linux', URL_A, 'x'), { cmd: 'xdg-open', args: [URL_A], verbatim: false });
});

test('openInBrowser no Windows grava o atalho, troca um antigo somente leitura e chama o explorer com ele', async (t) => {
  const { dbPath } = setup(t);
  const shortcut = dashboardShortcutFile(dbPath);
  fs.writeFileSync(shortcut, shortcutContent('http://127.0.0.1:1/?t=velho'));
  fs.chmodSync(shortcut, 0o444); // no Windows vira o atributo somente leitura, que recusaria gravar por cima
  const { spawn, calls } = fakeSpawn();
  assert.equal(await openInBrowser(URL_A, dbPath, { platform: 'win32', spawn }), true);
  assert.equal(fs.readFileSync(shortcut, 'utf8'), shortcutContent(URL_A));
  assert.equal(calls.length, 1);
  assert.match(calls[0].cmd, /\\explorer\.exe$/);
  assert.deepEqual(calls[0].args, [`"${shortcut}"`]);
  assert.equal(calls[0].opts.windowsVerbatimArguments, true);
  assert.equal(calls[0].opts.detached, true);
});

test('writeTokenFile troca um atalho oculto', { skip: process.platform !== 'win32' && 'atributo só no Windows' }, (t) => {
  const { dbPath } = setup(t);
  const shortcut = dashboardShortcutFile(dbPath);
  fs.writeFileSync(shortcut, shortcutContent('http://127.0.0.1:1/?t=velho'));
  execFileSync('attrib', ['+h', shortcut]); // gravar por cima de um oculto dá EPERM
  writeTokenFile(shortcut, shortcutContent(URL_A));
  assert.equal(fs.readFileSync(shortcut, 'utf8'), shortcutContent(URL_A));
});

/**
 * Segura `file` num PowerShell com o modo de compartilhamento `share` (o Node abre sempre
 * compartilhando tudo). Um hook só: soltar o arquivo, esperar o PowerShell sair e só então apagar a pasta.
 */
async function holdFile(t, share) {
  const { dir, cleanup } = tempDir();
  const file = dashboardShortcutFile(path.join(dir, 'bus.db'));
  fs.writeFileSync(file, shortcutContent('http://127.0.0.1:1/?t=velho'));
  const holder = spawnProc('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `$f = [IO.File]::Open('${file.replace(/'/g, "''")}', 'Open', 'Read', '${share}'); 'aberto'; [Console]::In.ReadLine() | Out-Null; $f.Close()`],
  { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = new Promise((resolve) => holder.once('exit', resolve));
  t.after(async () => {
    holder.stdin.end();
    await closed;
    cleanup();
  });
  await new Promise((resolve, reject) => {
    holder.stdout.on('data', (d) => String(d).includes('aberto') && resolve());
    holder.once('exit', (code) => reject(new Error(`o PowerShell saiu (${code}) antes de abrir o arquivo`)));
  });
  return file;
}

const winOnly = { skip: process.platform !== 'win32' && 'modos de compartilhamento só no Windows' };

test('writeTokenFile grava com o atalho aberto por quem compartilha escrita mas não exclusão', winOnly, async (t) => {
  const file = await holdFile(t, 'ReadWrite');
  assert.throws(() => fs.rmSync(file), { code: 'EPERM' }, 'sem compartilhar exclusão, apagar antes falharia');
  writeTokenFile(file, shortcutContent(URL_A));
  assert.equal(fs.readFileSync(file, 'utf8'), shortcutContent(URL_A));
});

test('writeTokenFile grava com o atalho aberto por quem compartilha exclusão mas não escrita (EBUSY)', winOnly, async (t) => {
  const file = await holdFile(t, 'Read, Delete');
  assert.throws(() => fs.writeFileSync(file, 'x'), { code: 'EBUSY' }, 'gravar por cima falharia');
  writeTokenFile(file, shortcutContent(URL_A));
  assert.equal(fs.readFileSync(file, 'utf8'), shortcutContent(URL_A));
});

test('writeTokenFile sem saída devolve o erro da gravação (EBUSY), não o do rm, e deixa o atalho antigo', winOnly, async (t) => {
  const file = await holdFile(t, 'Read');
  assert.throws(() => writeTokenFile(file, shortcutContent(URL_A)), { code: 'EBUSY' });
  assert.equal(fs.readFileSync(file, 'utf8'), shortcutContent('http://127.0.0.1:1/?t=velho'));
});

test('writeTokenFile não segue um symlink no lugar do atalho: troca o link, o alvo fica intacto', (t) => {
  const { dir, dbPath } = setup(t);
  const shortcut = dashboardShortcutFile(dbPath);
  const alvo = path.join(dir, 'alvo.txt');
  fs.writeFileSync(alvo, 'original');
  try {
    fs.symlinkSync(alvo, shortcut, 'file');
  } catch (err) {
    if (err.code === 'EPERM') return t.skip('sem privilégio para criar symlink');
    throw err;
  }
  writeTokenFile(shortcut, shortcutContent(URL_A));
  assert.equal(fs.readFileSync(alvo, 'utf8'), 'original');
  assert.ok(!fs.lstatSync(shortcut).isSymbolicLink());
  assert.equal(fs.readFileSync(shortcut, 'utf8'), shortcutContent(URL_A));
});

test('writeTokenFile não grava através de um hardlink: o outro nome fica intacto', (t) => {
  const { dir, dbPath } = setup(t);
  const shortcut = dashboardShortcutFile(dbPath);
  const alvo = path.join(dir, 'alvo.txt');
  fs.writeFileSync(alvo, 'original');
  fs.linkSync(alvo, shortcut); // hardlink não pede privilégio
  writeTokenFile(shortcut, shortcutContent(URL_A));
  assert.equal(fs.readFileSync(alvo, 'utf8'), 'original');
  assert.equal(fs.lstatSync(shortcut).nlink, 1);
  assert.equal(fs.readFileSync(shortcut, 'utf8'), shortcutContent(URL_A));
});

test('openInBrowser: sem conseguir gravar o atalho, devolve false, loga e não chama o explorer', async (t) => {
  const { dbPath } = setup(t);
  fs.mkdirSync(dashboardShortcutFile(dbPath)); // uma pasta no lugar do arquivo: nem apaga nem grava
  const { spawn, calls } = fakeSpawn();
  const logs = [];
  const ok = await openInBrowser(URL_A, dbPath, { platform: 'win32', spawn, log: (...a) => logs.push(a.join(' ')) });
  assert.equal(ok, false);
  assert.equal(calls.length, 0);
  assert.match(logs.join('\n'), /não consegui gravar dashboard\.url/);
});

test('openInBrowser fora do Windows passa um link de uso único, nunca o token, e não grava atalho', async (t) => {
  const { dbPath } = setup(t);
  const db = new AgentBusDB({ path: ':memory:' });
  const web = await createWebServer({ db, port: 0 });
  t.after(async () => {
    await web.close();
    db.close();
  });
  for (const platform of ['darwin', 'linux']) {
    const { spawn, calls } = fakeSpawn();
    assert.equal(await openInBrowser(web.loginUrl, dbPath, { platform, spawn }), true);
    assertOpened(calls.map((c) => [c.cmd, ...c.args]), web.loginUrl, dbPath, platform);
    assert.equal(calls[0].opts.windowsVerbatimArguments, false);
    assert.equal(await statusOf(calls[0].args[0]), 302, 'o link abre o dashboard');
  }
  assert.ok(!fs.existsSync(dashboardShortcutFile(dbPath)));
});

test('openInBrowser fora do Windows não abre nada se quem atende na porta não é um dashboard desta versão', async (t) => {
  const { dbPath } = setup(t);
  const asked = [];
  const other = http.createServer((req, res) => {
    asked.push(req.headers.authorization);
    res.end('{"code":"file:///Applications/Calculator.app"}');
  });
  await once(other.listen(0, '127.0.0.1'), 'listening');
  t.after(() => other.close());
  const { port } = other.address();
  const open = async (url) => {
    const { spawn, calls } = fakeSpawn();
    const logs = [];
    assert.equal(await openInBrowser(url, dbPath, { platform: 'darwin', spawn, log: (...a) => logs.push(a.join(' ')) }), false);
    assert.equal(calls.length, 0);
    return logs.join('\n');
  };
  assert.match(await open(`http://${'c'.repeat(24)}.localhost:${port}/?t=abc123`), /resposta inesperada/);
  assert.deepEqual(asked, ['Bearer abc123']);
  // só um dashboard antigo grava 127.0.0.1, e ele não sabe dar o código: o token nem sai daqui
  assert.match(await open(`http://127.0.0.1:${port}/?t=abc123`), /versão anterior/);
  assert.equal(asked.length, 1);
});

test('removeIfOwned apaga só o atalho desta execução; ausente não é erro', (t) => {
  const { dbPath } = setup(t);
  const shortcut = dashboardShortcutFile(dbPath);
  const ours = (content) => isShortcutFor(content, URL_A);
  fs.writeFileSync(shortcut, shortcutContent('http://127.0.0.1:9999/?t=outro'));
  removeIfOwned(shortcut, ours);
  assert.ok(fs.existsSync(shortcut), 'atalho de outro dashboard fica');
  fs.writeFileSync(shortcut, shortcutContent(URL_A));
  removeIfOwned(shortcut, ours);
  assert.ok(!fs.existsSync(shortcut), 'o nosso sai');
  removeIfOwned(shortcut, ours); // já não existe
});

test('--web --open pede a abertura e o --open-web pede de novo: com o atalho no Windows, com um link de uso único fora dele', async (t) => {
  const { dbPath, start } = webSetup(t);
  const { url, stderr } = await start(['--open']);
  await waitFor(() => intercepted(stderr()).length > 0, `o --open chama o spawn: ${stderr()}`);
  assertOpened(intercepted(stderr()), url, dbPath);
  if (process.platform === 'win32') assert.equal(fs.readFileSync(dashboardShortcutFile(dbPath), 'utf8'), shortcutContent(url));
  const r = spawnSync(process.execPath, [...NO_SPAWN, CLI, '--open-web', '--db', dbPath], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 0, r.stderr);
  assertOpened(intercepted(r.stderr), url, dbPath);
});

test('--open-web sai com 1 quando não consegue gravar dashboard.url', { skip: process.platform !== 'win32' && 'atalho só no Windows' }, (t) => {
  const { dir, dbPath } = setup(t);
  fs.writeFileSync(path.join(dir, 'dashboard-url.txt'), `${URL_A}\n`);
  fs.mkdirSync(dashboardShortcutFile(dbPath));
  const r = spawnSync(process.execPath, [...NO_SPAWN, CLI, '--open-web', '--db', dbPath], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(r.status, 1);
  assert.equal(r.stderr.match(/não consegui gravar dashboard\.url/gi)?.length, 1, `um aviso só: ${r.stderr}`);
  assert.deepEqual(intercepted(r.stderr), [], 'não chama o explorer');
});

test('--web --open sem conseguir gravar o atalho avisa e segue no ar', { skip: process.platform !== 'win32' && 'atalho só no Windows' }, async (t) => {
  const { dbPath, start } = webSetup(t);
  fs.mkdirSync(dashboardShortcutFile(dbPath));
  const { url, stderr } = await start(['--open']);
  // a gravação do atalho é síncrona e vem logo depois da URL no stdout; o aviso chega no mesmo tique
  await waitFor(() => /não consegui gravar dashboard\.url/.test(stderr()), 'avisa');
  assert.deepEqual(intercepted(stderr()), [], 'não chama o explorer');
  assert.equal(await statusOf(url), 302, 'o dashboard responde');
});

test('--web troca um dashboard-url.txt antigo e oculto', { skip: process.platform !== 'win32' && 'atributo só no Windows' }, async (t) => {
  const { dbPath, start } = webSetup(t);
  fs.writeFileSync(dashboardUrlFile(dbPath), 'http://127.0.0.1:1/?t=velho\n');
  execFileSync('attrib', ['+h', dashboardUrlFile(dbPath)]); // gravar por cima de um oculto dá EPERM
  const { url } = await start();
  assert.equal(fs.readFileSync(dashboardUrlFile(dbPath), 'utf8'), `${url}\n`);
});

// No Windows o kill é TerminateProcess e o handler de parada não roda; no Linux os sinais o disparam.
for (const signal of ['SIGTERM', 'SIGHUP']) {
  test(`parar o dashboard com ${signal} apaga dashboard-url.txt e o atalho desta execução`, { skip: process.platform === 'win32' && `${signal} de outro processo não chega ao handler no Windows` }, async (t) => {
    const { dbPath, start } = webSetup(t);
    const { proc, url, exited } = await start();
    fs.writeFileSync(dashboardShortcutFile(dbPath), shortcutContent(url));
    assert.ok(fs.existsSync(dashboardUrlFile(dbPath)));
    proc.kill(signal);
    assert.equal((await exited).code, 0);
    assert.ok(!fs.existsSync(dashboardUrlFile(dbPath)), 'dashboard-url.txt sai');
    assert.ok(!fs.existsSync(dashboardShortcutFile(dbPath)), 'dashboard.url sai');
  });
}
