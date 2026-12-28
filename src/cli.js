#!/usr/bin/env node
// Ponto de entrada: stdio MCP (padrão), dashboard (--web) ou snippets (--print-config).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentBusDB } from './db.js';
import { McpServer } from './mcp-core.js';
import { runStdio } from './transport-stdio.js';
import { BusSession, RUN_REFUSED_TOOLS, RUN_TOOL_DEFINITIONS, TOOL_DEFINITIONS, buildInstructions, buildRunInstructions, takeCallerKeyFromEnv } from './tools.js';
import { watchCommand } from './config-snippets.js';
import { logText } from './untrusted-text.js';
import { EXIT, FORMATS, checkTarget, readHookInput, runCheck, runRemoteCheck, runRemoteWatch, runWatch } from './notify.js';
import { LOCAL_PREFIX_ENV, PEER_TOKEN_ENV, resolveLocalPrefix } from './peers.js';
import { keepExpiring } from './retention.js';
import { logSharedFolders, sharedFolderWarnings } from './shared-folder.js';
import { dashboardShortcutFile, dashboardUrlFile, isShortcutFor, openInBrowser, removeIfOwned, writeTokenFile } from './browser.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'));

// stderr num pipe fechado (o cliente morreu e levou os 3 pipes) lança EPIPE de forma síncrona no Windows:
// sem isto, o 1º log derrubava o processo antes do shutdown (sem offline, sem desfazer claims).
let stderrBroken = false;
process.stderr.on('error', () => {
  stderrBroken = true;
});
const log = (...a) => {
  if (stderrBroken) return;
  try {
    process.stderr.write(`[agent-bus ${process.pid}] ${a.map(logText).join(' ')}\n`);
  } catch {
    stderrBroken = true;
  }
};

const HELP = `agent-bus ${pkg.version} — MCP broker local 1:1 entre agentes

Uso:
  node src/cli.js [--db <arquivo>]                  servidor MCP em stdio (o que os clientes locais executam)
  node src/cli.js --http [--port 8766] [--host 127.0.0.1] [--session-ttl 1800] [--db <arquivo>]
                                                    servidor MCP Streamable HTTP (/mcp) + /api/watch + /api/check
                                                    para Claude Code Cloud e outros PCs (exige peers.json; dashboard
                                                    continua separado em --web e só em loopback)
  node src/cli.js --web [--port 8765] [--open] [--db <arquivo>]
                                                    dashboard local, só nesta máquina, em 127.0.0.1 e ::1 (--host não
                                                    muda isso). O endereço é outro a cada execução: abra pela URL
                                                    impressa, que leva o token e fica também em dashboard-url.txt, ao
                                                    lado do banco. --open abre o navegador: no Windows por um atalho
                                                    dashboard.url na mesma pasta, nos outros por um link que vale uma
                                                    vez e por 1 minuto
  node src/cli.js --open-web [--db <arquivo>]       abre no navegador, do mesmo jeito, o dashboard que já está no ar
  node src/cli.js --print-config [--db <arquivo>]   snippets de configuração dos clientes (locais e remotos)
  node src/cli.js --watch (--agent <nome> | --provider <p>) [--timeout <s>] [--debounce-ms <ms>]
                  [--parent-pid <pid>] [--after-id <id>] [--db <arquivo> | --url <http(s)://...>]
                                                    espera em segundo plano e SAI quando chega mensagem
                                                    não lida (exceto kind=note) com id > --after-id; imprime
                                                    só metadados e o --after-id para rearmar; não marca nada
                                                    como lido. Saída: 0 mensagem, 3 timeout (padrão 1800 s),
                                                    4 processo pai morreu, 2 uso, 1 erro
  node src/cli.js --check (--agent <nome> | --provider <p>) [--format plain|claude-hook|antigravity-hook]
                  [--db <arquivo> | --url <http(s)://...>]
                                                    aviso de não lidas para hooks (somente leitura; sai
                                                    sempre com 0; antigravity-hook lê o JSON do stdin)
  node src/cli.js --run <id> [--db <arquivo>]       runner destacado de um run do start_agent (uso interno)
  node src/cli.js --worker --url <http(s)://servidor> [--worker-dir <pasta>] [--takeover] [--allow-insecure-http]
                                                    roda nesta máquina os agentes pedidos no servidor (start_agent com
                                                    worker), pelas regras do worker.json. Só conexões de saída;
                                                    a pasta padrão é ~/.agent-bus/worker/<servidor>
  node src/cli.js --check-worker --url <http(s)://servidor> [--worker-dir <pasta>] [--allow-insecure-http]
                                                    confere worker.json, login do CLI, chave e conexão, sem rodar nada
  node src/cli.js --run-remote <id>                 runner destacado de um run do worker (uso interno)
  node src/cli.js --new-peer-key [<nome>]           gera uma chave Bearer individual para peers.json (--http)
  node src/cli.js --check-peers [--db <arquivo>]    valida o peers.json ao lado do banco
  node src/cli.js --new-caller-key                  gera uma chave de chamador para caller_keys do launchers.json
                                                    (imprime a chave, para o env do cliente, e o hash, para o launcher)
  node src/cli.js --check-launchers [--db <arquivo>] valida o launchers.json ao lado do banco e mostra o motivo
                                                    exato de um erro (os agentes só veem "inválido")

Ambiente:
  AGENT_BUS_DB               caminho do banco (padrão ~/.agent-bus/bus.db)
  AGENT_BUS_PREFIX           prefixo opcional dos agentes registrados neste stdio local (ex.: seu nome)
  AGENT_BUS_TOKEN            chave Bearer usada por --watch/--check quando chamados com --url
  AGENT_BUS_RETENTION_DAYS   dias de retenção de mensagens e agentes mortos (padrão 14; 0 desativa). O último
                             valor definido fica gravado no banco e vale para todos os processos; para
                             voltar ao padrão, defina 14 uma vez (tirar a variável não desfaz)
  AGENT_BUS_CALLER_KEY       chave que o start_agent deste servidor MCP apresenta aos launchers com caller_keys
  AGENT_BUS_WORKER_TOKEN     chave deste worker no servidor (--worker e --check-worker)
`;

// O dashboard sempre escuta em 127.0.0.1 e ::1, seja qual for o --host. Um endereço da rede é recusado para ninguém achar
// que ele atende outra máquina.
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** Inteiro de argumento dentro de [min, max]. */
function argInt(flag, v, min, max) {
  const n = /^\d+$/.test(v) ? Number(v) : NaN;
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(`${flag} inválido: ${v} (use um inteiro de ${min} a ${max})`);
  return n;
}

const MODE_FLAGS = {
  '--web': 'web',
  '--http': 'http',
  '--print-config': 'print-config',
  '--open-web': 'open-web',
  '--watch': 'watch',
  '--check': 'check',
  '--new-caller-key': 'new-caller-key',
  '--check-launchers': 'check-launchers',
  '--new-peer-key': 'new-peer-key',
  '--check-peers': 'check-peers',
  '--worker': 'worker',
  '--check-worker': 'check-worker',
};
/** Modos que levam o id de um run. */
const RUN_FLAGS = { '--run': 'run', '--run-remote': 'run-remote' };
const WORKER_MODES = ['worker', 'check-worker', 'run-remote'];

function parseArgs(argv) {
  const out = { mode: 'stdio' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`faltou o valor de ${a}`);
      return v;
    };
    if (a === '--db') out.db = next();
    else if (MODE_FLAGS[a]) {
      if (out.mode !== 'stdio' && out.mode !== 'help' && out.mode !== MODE_FLAGS[a]) throw new Error(`${a} não combina com --${out.mode}`);
      if (out.mode !== 'help') out.mode = MODE_FLAGS[a];
      if (a === '--new-peer-key' && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) {
        out.peerName = argv[++i];
      }
    } else if (RUN_FLAGS[a]) {
      if (out.mode !== 'stdio' && out.mode !== 'help' && out.mode !== RUN_FLAGS[a]) throw new Error(`${a} não combina com --${out.mode}`);
      if (out.mode !== 'help') out.mode = RUN_FLAGS[a];
      out.runId = argInt(a, next(), 1, Number.MAX_SAFE_INTEGER);
    } else if (a === '--agent') out.agent = next();
    else if (a === '--provider') out.provider = next();
    else if (a === '--format') out.format = next();
    else if (a === '--url') out.url = next();
    else if (a === '--timeout') out.timeoutS = argInt(a, next(), 1, 86_400);
    else if (a === '--session-ttl') out.sessionTtlS = argInt(a, next(), 30, 86_400);
    else if (a === '--debounce-ms') out.debounceMs = argInt(a, next(), 0, 60_000);
    else if (a === '--parent-pid') out.parentPid = argInt(a, next(), 1, 2 ** 31 - 1);
    else if (a === '--after-id') out.afterId = argInt(a, next(), 0, Number.MAX_SAFE_INTEGER);
    else if (a === '--open') out.open = true;
    else if (a === '--worker-dir') out.workerDir = next();
    else if (a === '--takeover') out.takeover = true;
    else if (a === '--allow-insecure-http') out.allowInsecureHttp = true;
    else if (a === '--port') {
      const v = next();
      const n = Number(v);
      if (!/^\d+$/.test(v) || n > 65_535) throw new Error(`--port inválida: ${v} (use um inteiro de 0 a 65535)`);
      out.port = n;
    } else if (a === '--host') {
      const v = next().trim();
      if (!v || /[\s\0]/.test(v)) throw new Error('--host inválido');
      out.host = /^localhost\.?$/i.test(v) ? '127.0.0.1' : v; // o mesmo endereço que a --url dá a ele
    }
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else throw new Error(`argumento desconhecido: ${a}`);
  }
  if (out.mode !== 'help') {
    if (out.host !== undefined && out.mode !== 'http' && !LOOPBACK_HOSTS.has(out.host.toLowerCase())) {
      throw new Error(`--host ${out.host} recusado: o dashboard só escuta em loopback (${[...LOOPBACK_HOSTS].join(', ')}).`);
    }
    if (out.sessionTtlS !== undefined && out.mode !== 'http') {
      throw new Error('--session-ttl é só do --http');
    }
    if (out.open && out.mode !== 'web') {
      throw new Error('--open é só do --web');
    }
    if ((out.workerDir !== undefined || out.takeover || out.allowInsecureHttp) && !WORKER_MODES.includes(out.mode)) {
      throw new Error('--worker-dir, --takeover e --allow-insecure-http são só do --worker');
    }
  }
  const notifyOnly = ['agent', 'provider', 'format', 'url', 'timeoutS', 'debounceMs', 'parentPid', 'afterId'].filter((k) => out[k] !== undefined);
  if (out.mode === 'watch' || out.mode === 'check') {
    out.target = checkTarget(out);
    if (out.mode === 'check') {
      out.format ??= 'plain';
      if (!FORMATS.includes(out.format)) throw new Error(`--format inválido: ${out.format} (use ${FORMATS.join(', ')})`);
      const bad = ['timeoutS', 'debounceMs', 'parentPid', 'afterId'].filter((k) => out[k] !== undefined);
      if (bad.length) throw new Error('--timeout, --debounce-ms, --parent-pid e --after-id são só do --watch');
    } else if (out.format !== undefined) throw new Error('--format é só do --check');
  } else if (notifyOnly.some((k) => k !== 'url' || !WORKER_MODES.includes(out.mode)) && out.mode !== 'help') {
    throw new Error('--agent, --provider, --format, --url, --timeout, --debounce-ms, --parent-pid e --after-id são só de --watch/--check');
  }
  return out;
}

/** Inteiro do ambiente; valor inválido ou abaixo do mínimo vira o padrão (com aviso no stderr). */
const MAX_TIMER_MS = 2_147_483_647; // acima disso o Node troca o timer por 1 ms

/** Inteiro do ambiente dentro de [min, max]; vazio, só espaços ou inválido vira o padrão (com aviso). */
const envInt = (name, def, min = 0, max = MAX_TIMER_MS, defText = def) => {
  const raw = process.env[name];
  if (raw === undefined) return def;
  const v = raw.trim();
  if (v === '') return def; // Number('   ') === 0 desligaria a retenção sem ninguém pedir
  const n = /^-?\d+$/.test(v) ? Number(v) : NaN;
  if (Number.isSafeInteger(n) && n >= min && n <= max) return n;
  log(`${name}=${raw} ignorado (esperado inteiro entre ${min} e ${max}); usando ${defText}`);
  return def;
};

export function defaultDbPath() {
  return process.env.AGENT_BUS_DB || path.join(os.homedir(), '.agent-bus', 'bus.db');
}

/** `ephemeral`: processo de vida curta (MCP de um run), que não aplica nem grava retenção. */
function openDb(dbPath, { ephemeral = false } = {}) {
  return new AgentBusDB({
    path: dbPath,
    // sem a variável (ou inválida), vale a retenção gravada no banco por quem a definiu
    retentionDays: ephemeral ? undefined : envInt('AGENT_BUS_RETENTION_DAYS', undefined, 0, 3650, 'a gravada no banco'),
    // TTL nunca abaixo do padrão e intervalo nunca acima dele: o TTL é lido por processo, e um processo
    // com TTL curto veria os outros (intervalo padrão de 10 s) como mortos e tomaria os nomes deles.
    heartbeatTtlMs: envInt('AGENT_BUS_HEARTBEAT_TTL_MS', 30_000, 30_000, 86_400_000),
  });
}

function runMcpStdio(dbPath) {
  const runToken = process.env.AGENT_BUS_RUN_TOKEN || undefined;
  // sem o token é o MCP comum do usuário, que o programa do agente iniciado carregou por conta própria
  const isInRun = Boolean(runToken || process.env.AGENT_BUS_IN_RUN);
  // MCP de um agente de run: efêmero, não aplica retenção (ela fica com os processos de longa duração,
  // como os MCPs dos clientes e o dashboard)
  const db = openDb(dbPath, { ephemeral: Boolean(runToken) });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker, {
    runToken,
    namePrefix: runToken ? null : resolveLocalPrefix(dbPath, { log }),
    pollMs: envInt('AGENT_BUS_POLL_MS', 150, 10, 60_000),
    progressIntervalMs: envInt('AGENT_BUS_PROGRESS_INTERVAL_MS', 10_000, 100, 3_600_000),
    // a chave sai do ambiente deste processo (nenhum spawn futuro a herda); a sessão guarda só o hash
    callerKey: takeCallerKeyFromEnv() ?? null,
    log,
  });
  const heartbeat = setInterval(() => {
    try {
      if (session.heartbeat() === 'revived') log('linha do broker tinha sumido (retenção de outro processo); recriada');
    } catch (err) {
      log('falha no heartbeat:', err);
    }
    session.reconcileRuns().catch((err) => log('falha ao reconciliar runs:', err?.message ?? err));
  }, envInt('AGENT_BUS_HEARTBEAT_INTERVAL_MS', 10_000, 100, 10_000));
  heartbeat.unref();
  const stopExpiring = runToken ? () => {} : keepExpiring(db, { log });

  let server;
  let stopping = false;
  let stdoutBroken = false;
  const shutdown = async (why) => {
    if (stopping) return;
    stopping = true;
    log(`encerrando (${why})`);
    clearInterval(heartbeat);
    stopExpiring();
    server?.abortAll();
    // as chamadas abortadas desfazem seus claims antes de o banco fechar. O teto cobre a espera máxima
    // de uma transação (5 s com o banco disputado); sem disputa, o drain termina na hora.
    try {
      await server?.drain(6_000);
    } catch {
      /* nada */
    }
    try {
      db.shutdownBroker(broker.broker_id);
    } catch (err) {
      log('falha ao marcar offline:', err);
    }
    try {
      db.close();
    } catch (err) {
      log('falha ao fechar o banco:', err);
    }
    const exit = () => process.exit(0);
    setTimeout(exit, 1_000).unref(); // stdout entupido não segura o processo
    if (stdoutBroken) exit();
    else process.stdout.write('', exit);
  };

  const transport = runStdio({
    onMessage: (msg) => {
      server.handle(msg).catch((err) => log('erro inesperado:', err));
    },
    onClose: () => shutdown('stdin fechado'),
    onOutputError: (err) => {
      stdoutBroken = true;
      shutdown(`stdout fechado (${err.code ?? err.message})`);
    },
  });
  server = new McpServer({
    serverInfo: { name: 'agent-bus', version: pkg.version },
    instructions: runToken
      ? buildRunInstructions()
      : buildInstructions({ watchCommand: watchCommand({ nodePath: process.execPath, cliPath: fileURLToPath(import.meta.url), dbPath }) }),
    tools: isInRun ? RUN_TOOL_DEFINITIONS : TOOL_DEFINITIONS,
    refused: isInRun ? RUN_REFUSED_TOOLS : undefined,
    callTool: (name, args, ctx) => session.call(name, args, ctx),
    send: transport.write,
    log,
  });
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  log(`pronto: db=${dbPath} broker=${broker.broker_id}`);
}

async function runOpenWeb(dbPath) {
  let url;
  try {
    url = fs.readFileSync(dashboardUrlFile(dbPath), 'utf8').trim();
  } catch {
    process.stderr.write('Nenhum dashboard no ar para este banco. Suba um com: node src/cli.js --web --open\n');
    process.exit(1);
  }
  if (!/^http:\/\/[^\s]+\/\?t=[0-9a-f]+$/.test(url)) {
    process.stderr.write(`dashboard-url.txt com conteúdo inesperado; suba o dashboard de novo.\n`);
    process.exit(1);
  }
  // o motivo já sai no stderr pelo log; quem roda por um gerenciador de processos não vê nem o código de saída
  if (!(await openInBrowser(url, dbPath, { log }))) process.exitCode = 1;
}

async function runWeb(dbPath, { port = 8765, open = false }) {
  const { createWebServer } = await import('./web-server.js');
  const db = openDb(dbPath);
  const web = await createWebServer({ db, port, log });
  const stopExpiring = keepExpiring(db, { log });
  const urlFile = dashboardUrlFile(dbPath);
  let stopping = false;
  const stop = async () => {
    if (stopping) return; // 2º Ctrl+C não fecha o banco duas vezes
    stopping = true;
    removeIfOwned(urlFile, (content) => content.trim() === web.loginUrl);
    removeIfOwned(dashboardShortcutFile(dbPath), (content) => isShortcutFor(content, web.loginUrl));
    stopExpiring();
    await web.close();
    db.close();
    process.exit(0);
  };
  // Os handlers entram ANTES de a URL sair no stdout: quem a lê (um gerenciador de processos, os testes) pode mandar parar
  // logo em seguida, e um sinal que chegasse antes do process.on matava o processo sem a limpeza.
  // SIGHUP: terminal fechado (no Windows, a janela do console); SIGBREAK: Ctrl+Break, só no Windows.
  // SIGTERM vindo de outro processo no Windows é TerminateProcess e não passa por aqui.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, stop);
  // grava antes de imprimir: quem lê a URL no stdout (um gerenciador de processos, os testes) já encontra o arquivo
  try {
    writeTokenFile(urlFile, `${web.loginUrl}\n`);
  } catch (err) {
    log('não consegui gravar dashboard-url.txt:', err.message);
  }
  // fora do Windows, o clique passa a URL pela linha de comando do navegador, que outras contas leem
  const how = process.platform === 'win32' ? 'abra este link' : 'copie e cole no navegador: clicar pode mostrar a chave a outras contas deste computador';
  process.stdout.write(`agent-bus dashboard: ${web.loginUrl}\n(${how}; o endereço e a chave valem só para esta execução)\n`);
  // falha só vai ao log: o dashboard segue no ar
  if (open) await openInBrowser(web.loginUrl, dbPath, { log });
  logSharedFolders(path.dirname(dbPath), log);
}

async function runHttp(dbPath, { port = 8766, host = '127.0.0.1', sessionTtlS = 1800 }) {
  const { createMcpHttpServer } = await import('./transport-http.js');
  const db = openDb(dbPath);
  let srv;
  try {
    srv = await createMcpHttpServer({
      db,
      port,
      host,
      sessionTtlMs: sessionTtlS * 1000,
      pollMs: envInt('AGENT_BUS_POLL_MS', 150, 10, 60_000),
      watchPollMs: envInt('AGENT_BUS_WATCH_POLL_MS', 400, 10, 60_000),
      progressIntervalMs: envInt('AGENT_BUS_PROGRESS_INTERVAL_MS', 10_000, 100, 3_600_000),
      heartbeatIntervalMs: envInt('AGENT_BUS_HEARTBEAT_INTERVAL_MS', 10_000, 100, 10_000),
      serverInfo: { name: 'agent-bus', version: pkg.version },
      callerKey: takeCallerKeyFromEnv() ?? null,
      log,
    });
  } catch (err) {
    db.close();
    throw err;
  }
  const stopExpiring = keepExpiring(db, { log });
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    stopExpiring();
    await srv.close();
    db.close();
    process.exit(0);
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, stop);
  process.stdout.write(`agent-bus MCP HTTP: ${srv.mcpUrl}\n(autenticação Bearer via peers.json; dashboard continua só local em --web)\n`);
  logSharedFolders(path.dirname(dbPath), log);
}

const heartbeatTtlMs = () => envInt('AGENT_BUS_HEARTBEAT_TTL_MS', 30_000, 30_000, 86_400_000);

/** `--provider` só avisa dos agentes desta máquina; `--agent` diz o nome, e serve também a quem entrou pelo --http. */
const localOwner = (target) => (target.provider ? 'local' : undefined);

async function runCheckMode(dbPath, args) {
  // dentro de um run (hook do Claude Code disparando no `claude -p` do start_agent): o aviso é da
  // sessão interativa, não do agente do run
  if (process.env.AGENT_BUS_IN_RUN) {
    process.stdout.write(args.format === 'antigravity-hook' ? '{}\n' : '');
    process.exitCode = 0;
    return;
  }
  const hookInput = args.format === 'antigravity-hook' ? await readHookInput() : {};
  const { output, error } = args.url
    ? await runRemoteCheck({
        baseUrl: args.url,
        token: process.env[PEER_TOKEN_ENV]?.trim() ?? '',
        target: args.target,
        format: args.format,
        hookInput,
      })
    : runCheck({ dbPath, target: args.target, format: args.format, hookInput, heartbeatTtlMs: heartbeatTtlMs(), owner: localOwner(args.target) });
  if (error) log('--check falhou (saída vazia para não bloquear o hook):', error.message);
  process.stdout.write(output);
  process.exitCode = 0;
  // uma conexão que não se completou (VPN fora do ar) seguraria o processo por 10 s, e o hook só tem 5
  if (error) setTimeout(() => process.exit(), 100).unref();
}

async function runWatchMode(dbPath, args) {
  const ac = new AbortController();
  const stop = () => ac.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  let result;
  try {
    result = args.url
      ? await runRemoteWatch({
          baseUrl: args.url,
          token: process.env[PEER_TOKEN_ENV]?.trim() ?? '',
          target: args.target,
          timeoutMs: (args.timeoutS ?? 1800) * 1000,
          debounceMs: args.debounceMs ?? 1500,
          parentPid: args.parentPid,
          afterId: args.afterId ?? 0,
          signal: ac.signal,
        })
      : await runWatch({
          dbPath,
          target: args.target,
          timeoutMs: (args.timeoutS ?? 1800) * 1000,
          debounceMs: args.debounceMs ?? 1500,
          parentPid: args.parentPid,
          afterId: args.afterId ?? 0,
          pollMs: envInt('AGENT_BUS_WATCH_POLL_MS', 750, 10, 60_000),
          heartbeatTtlMs: heartbeatTtlMs(),
          owner: localOwner(args.target),
          signal: ac.signal,
        });
  } catch (err) {
    if (ac.signal.aborted) process.exit(EXIT.ERROR);
    throw err;
  }
  const source = args.url ? 'o servidor remoto' : 'o banco';
  if (result.code === EXIT.ERROR) log(`--watch: ${source} falhou e não voltou:`, result.error?.message);
  else if (result.error) log(`--watch: ${source} falhou durante a espera:`, result.error.message);
  if (result.code === EXIT.TIMEOUT) log(`--watch: nenhuma mensagem no prazo (código ${EXIT.TIMEOUT}).`);
  if (result.code === EXIT.PARENT_GONE) log(`--watch: processo pai ${args.parentPid} não existe mais (código ${EXIT.PARENT_GONE}).`);
  process.stdout.write(result.output);
  process.exitCode = result.code;
}

async function runRunMode(dbPath, args) {
  const { runRun } = await import('./runner.js');
  const res = await runRun({
    dbPath,
    runId: args.runId,
    cliPath: fileURLToPath(import.meta.url),
    nodePath: process.execPath,
    pollMs: envInt('AGENT_BUS_RUNNER_POLL_MS', 500, 20, 10_000),
  });
  process.exitCode = res.status === 'done' ? 0 : 1;
}

async function runWorkerModes(args) {
  const { runCheckWorkerMode, runRemoteMode, runWorkerMode } = await import('./worker-cli.js');
  try {
    if (args.mode === 'worker') await runWorkerMode(args, { version: pkg.version, log });
    else if (args.mode === 'run-remote') process.exitCode = await runRemoteMode(args);
    else process.exitCode = await runCheckWorkerMode(args, { out: (s) => process.stdout.write(s) });
  } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exitCode = EXIT.ERROR;
  }
}

/** Só avisa: o código de saída continua o da conferência do arquivo. */
async function warnSharedFolders(dbPath) {
  for (const w of await sharedFolderWarnings(path.dirname(dbPath))) process.stderr.write(`${w}\n`);
}

async function main() {
  let args;
  const argv = process.argv.slice(2);
  try {
    args = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${HELP}`);
    // --check roda como hook: código != 0 pode bloquear o turno (no Claude Code, 2 bloqueia o prompt)
    if (argv.includes('--check') && !argv.includes('--watch')) {
      if (argv.includes('antigravity-hook')) process.stdout.write('{}\n');
      process.exit(0);
    }
    process.exit(EXIT.USAGE);
  }
  const dbPath = path.resolve(args.db || defaultDbPath());
  if (args.mode === 'help') return process.stdout.write(HELP);
  if (args.mode === 'print-config') {
    const { renderConfigSnippets } = await import('./config-snippets.js');
    return process.stdout.write(renderConfigSnippets({ dbPath, cliPath: fileURLToPath(import.meta.url), nodePath: process.execPath }));
  }
  if (args.mode === 'new-caller-key') {
    const { CALLER_KEY_ENV, hashCallerKey, newCallerKey } = await import('./launchers.js');
    const key = newCallerKey();
    return process.stdout.write(`Chave (vai no "env" do servidor agent-bus do cliente que pode chamar; não a cole em outro lugar):
  ${CALLER_KEY_ENV}=${key}

Hash (vai em caller_keys do launcher, com um rótulo seu):
  "caller_keys": { "<rotulo>": "${hashCallerKey(key)}" }

Reinicie o cliente depois de pôr a chave no env dele.
`);
  }
  if (args.mode === 'check-launchers') {
    const { loadLaunchers } = await import('./launchers.js');
    await warnSharedFolders(dbPath);
    try {
      const cfg = loadLaunchers(dbPath);
      const names = [...cfg.launchers.keys()];
      process.stdout.write(names.length ? `${cfg.file}: OK (${names.join(', ')})\n` : `${cfg.file}: não existe (nenhum launcher)\n`);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = EXIT.ERROR;
    }
    return;
  }
  if (args.mode === 'new-peer-key') {
    const { hashPeerKey, newPeerKey, peersPath, validatePeerId } = await import('./peers.js');
    const { renderNewPeerKeyGuide } = await import('./config-snippets.js');
    let label = '<nome>';
    if (args.peerName !== undefined) {
      try {
        label = validatePeerId(args.peerName, 'nome do peer');
      } catch (err) {
        process.stderr.write(`${err.message}\n`);
        process.exit(EXIT.USAGE);
      }
    }
    const key = newPeerKey();
    return process.stdout.write(renderNewPeerKeyGuide({ peersFile: peersPath(dbPath), label, key, hash: hashPeerKey(key) }));
  }
  if (args.mode === 'check-peers') {
    const { loadPeers } = await import('./peers.js');
    await warnSharedFolders(dbPath);
    try {
      const cfg = loadPeers(dbPath);
      if (!cfg.exists) {
        process.stdout.write(`${cfg.file}: não existe (nenhum peer remoto configurado)\n`);
        return;
      }
      const names = [...cfg.peers.keys()];
      const local = cfg.localPrefix ? `local_prefix=${cfg.localPrefix}; ` : '';
      process.stdout.write(`${cfg.file}: OK (${local}peers: ${names.length ? names.join(', ') : 'nenhum'})\n`);
    } catch (err) {
      process.stderr.write(`${err.message}\n`);
      process.exitCode = EXIT.ERROR;
    }
    return;
  }
  if (WORKER_MODES.includes(args.mode)) return runWorkerModes(args);
  if (args.mode === 'http') return runHttp(dbPath, args);
  if (args.mode === 'web') return runWeb(dbPath, args);
  if (args.mode === 'open-web') return runOpenWeb(dbPath);
  if (args.mode === 'check') return runCheckMode(dbPath, args);
  if (args.mode === 'watch') return runWatchMode(dbPath, args);
  if (args.mode === 'run') return runRunMode(dbPath, args);
  return runMcpStdio(dbPath);
}

main().catch((err) => {
  log('falha fatal:', err);
  const hook = process.argv.includes('--check') && !process.argv.includes('--watch');
  if (hook && process.argv.includes('antigravity-hook')) {
    try {
      process.stdout.write('{}\n'); // o PreInvocation espera JSON (protojson estrito), mesmo na falha
    } catch {
      /* stdout fechado */
    }
  }
  process.exit(hook ? 0 : EXIT.ERROR);
});
