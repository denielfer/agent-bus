// Comandos do worker remoto: --worker, --check-worker e --run-remote (uso interno).
import { execFile } from 'node:child_process';
import path from 'node:path';
import { createHubClient, hubBaseUrl } from './hub-client.js';
import { normalizeRemoteBaseUrl } from './notify.js';
import { LEASE_ENV, runRemote } from './remote-runner.js';
import { buildChildEnv } from './runner.js';
import { cleanText } from './untrusted-text.js';
import { defaultWorkerDir, loadWorkerConfig } from './worker-config.js';
import { Worker, explainStatus } from './worker-loop.js';
import { logSharedFolders, sharedFolderWarnings } from './shared-folder.js';

export const WORKER_TOKEN_ENV = 'AGENT_BUS_WORKER_TOKEN';

/** Lê um segredo do ambiente e o tira de lá: nenhum processo filho o herda. */
function takeEnv(name) {
  const value = process.env[name]?.trim();
  delete process.env[name];
  return value || null;
}

function hubOptions(args) {
  if (!args.url) throw new Error('informe o servidor com --url http(s)://...');
  const baseUrl = hubBaseUrl(args.url, args);
  return { baseUrl, dir: path.resolve(args.workerDir ?? defaultWorkerDir(args.url)), token: takeEnv(WORKER_TOKEN_ENV) };
}

export async function runWorkerMode(args, { version, log }) {
  const { baseUrl, dir, token } = hubOptions(args);
  if (!token) throw new Error(`defina ${WORKER_TOKEN_ENV} com a chave deste worker`);
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => ac.abort());
  logSharedFolders(dir, log, { signal: ac.signal });
  try {
    await new Worker({ baseUrl, token, dir, version, takeover: args.takeover, signal: ac.signal, log }).run();
  } finally {
    ac.abort(); // a conferência das pastas não segura um worker que já parou
  }
  log('worker encerrado; runs em andamento seguem até o fim');
}

export async function runRemoteMode(args) {
  const lease = takeEnv(LEASE_ENV);
  if (!lease || !args.url || !args.workerDir) throw new Error('--run-remote é de uso interno do --worker');
  // a política de http já foi conferida pelo worker que subiu este processo
  const status = await runRemote({ baseUrl: normalizeRemoteBaseUrl(args.url), runId: args.runId, lease, dir: args.workerDir });
  return status === 'done' ? 0 : 1;
}

/** O login do app não vale para o CLI: sem ele, todo run do Claude Code falharia. */
function claudeLogin(launcher) {
  return new Promise((resolve) => {
    execFile(launcher.command, ['auth', 'status'], { cwd: launcher.cwd, env: buildChildEnv(launcher.env), timeout: 20_000, windowsHide: true }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout).loggedIn ? null : 'o CLI não está logado; rode "claude auth login"');
      } catch {
        resolve(`não consegui conferir o login (${err?.code ?? 'resposta inesperada'})`);
      }
    });
  });
}

/** Confere arquivo, login do CLI, chave e conexão, sem executar tarefa nem tomar o lugar do worker ligado. */
export async function runCheckWorkerMode(args, { out }) {
  const { baseUrl, dir, token } = hubOptions(args);
  let ok = true;
  const report = (what, problem, detail = 'OK') => {
    if (problem) ok = false;
    out(`${what}: ${problem ? `ERRO: ${problem}` : detail}\n`);
  };
  try {
    const cfg = loadWorkerConfig(dir);
    report(cfg.file, null, `OK (launchers: ${[...cfg.launchers.keys()].join(', ')})`);
    for (const l of cfg.launchers.values()) if (l.provider === 'claude-code') report(`login do launcher ${l.name}`, await claudeLogin(l));
  } catch (err) {
    report('configuração', err.message);
  }
  for (const w of await sharedFolderWarnings(dir)) out(`${w}\n`);
  if (!token) report('chave', `defina ${WORKER_TOKEN_ENV}`);
  else {
    // GET numa rota que só aceita POST: 405 prova que a chave foi aceita, sem registrar nada no hub
    const res = await createHubClient(baseUrl, token)('GET', '/api/worker/hello');
    report(`servidor ${baseUrl}`, res.status === 405 ? null : res.status === 0 ? `sem conexão (${cleanText(res.error?.cause?.code ?? res.error?.message, 200)})` : explainStatus(res));
  }
  return ok ? 0 : 1;
}
