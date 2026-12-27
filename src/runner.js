// Processo intermediário destacado (`cli.js --run <id>`) para runs iniciados pelo start_agent.
// Mantém timeout, cancelamento cooperativo, log com teto e resposta sintética mesmo se o chamador fechar.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUN_HEARTBEAT_MS, RUN_MCP_DIR, runLogPath } from './db.js';
import { buildCommand, getLauncher, usesMcpConfig } from './launchers.js';
import { KILL_GRACE_MS, killProcessTree, outcomeStatus, superviseChild } from './run-child.js';
import { LOG_MAX_BYTES, openCappedLog } from './run-log.js';
import { LocalRunStore } from './run-store.js';

export { KILL_GRACE_MS, killProcessTree };
export const CANCEL_POLL_MS = 500;
const DEFAULT_CLI_PATH = fileURLToPath(new URL('./cli.js', import.meta.url));

const WIN_ENV_ALLOW = new Set([
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATH',
  'PATHEXT',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'SYSTEMDRIVE',
  'USERNAME',
]);

const POSIX_ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'LC_ALL']);

/**
 * Monta o ambiente do processo filho: allowlist mínima do SO + env explícito do launcher.
 * Nunca herda variáveis AGENT_BUS_* do pai (o token do run vai no arquivo de MCP ou explícito no runner).
 */
export function buildChildEnv(launcherEnv = {}, baseEnv = process.env, platform = process.platform) {
  const out = {};
  const isWin = platform === 'win32';
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined || /^AGENT_BUS_/i.test(k)) continue;
    if (isWin) {
      if (WIN_ENV_ALLOW.has(k.toUpperCase())) out[k] = v;
    } else if (POSIX_ENV_ALLOW.has(k) || k.startsWith('XDG_')) {
      out[k] = v;
    }
  }
  if (isWin) out.NoDefaultCurrentDirectoryInExePath = '1'; // programa chamado só pelo nome não vem da pasta do run
  for (const [k, v] of Object.entries(launcherEnv ?? {})) {
    if (v === undefined || /^AGENT_BUS_/i.test(k)) continue;
    // no Windows o nome não diferencia maiúsculas: `Path` do launcher substitui o `PATH` herdado
    if (isWin) for (const old of Object.keys(out)) if (old.toUpperCase() === k.toUpperCase()) delete out[old];
    out[k] = String(v);
  }
  return out;
}

/** Grava o arquivo temporário de MCP do run (permissão só do usuário; apagado no fim pelo runner). */
export function writeRunMcpConfig({ dbPath, runId, runToken, cliPath = DEFAULT_CLI_PATH, nodePath = process.execPath }) {
  const dir = path.join(path.dirname(path.resolve(dbPath)), RUN_MCP_DIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // se outra conta criou esta pasta antes, falha aqui: ela trocaria o arquivo, que diz o que o agente executa
  if (process.platform !== 'win32') fs.chmodSync(dir, 0o700);
  const file = path.join(dir, `run-${runId}-${randomBytes(6).toString('hex')}.json`);
  const payload = {
    mcpServers: {
      'agent-bus': {
        command: nodePath,
        args: [cliPath, '--db', path.resolve(dbPath)],
        env: {
          AGENT_BUS_RUN_TOKEN: runToken,
        },
      },
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

/**
 * Inicia `cli.js --run <id>` destacado, sem janela e sem prender pipes do broker chamador.
 * O token vai só em variável de ambiente (AGENT_BUS_RUN_TOKEN), nunca no argv.
 */
export function spawnRunner({ dbPath, runId, runToken, cliPath = DEFAULT_CLI_PATH, nodePath = process.execPath }) {
  if (!dbPath || typeof dbPath !== 'string') return Promise.reject(new Error('dbPath obrigatório'));
  if (!Number.isSafeInteger(runId) || runId < 1) return Promise.reject(new Error('runId inválido'));
  if (!runToken || typeof runToken !== 'string') return Promise.reject(new Error('runToken obrigatório'));
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [cliPath, '--run', String(runId), '--db', path.resolve(dbPath)], {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(path.resolve(dbPath)), // não prende a pasta de trabalho do broker chamador
      windowsHide: true,
      // a chave de chamador fica no MCP de quem pediu; o runner não precisa dela
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'AGENT_BUS_CALLER_KEY')), AGENT_BUS_RUN_TOKEN: runToken },
    });
    child.once('error', reject);
    child.once('spawn', () => {
      const pid = child.pid;
      child.unref();
      resolve(pid);
    });
  });
}

/**
 * Executa o ciclo de vida completo de um run: valida token (antes de qualquer efeito), carrega launcher,
 * grava MCP config (se usado), spawna filho, monitora timeout, cancelamento e batida, fecha o run e envia
 * resposta sintética caso o agente não tenha respondido à tarefa.
 */
export async function runRun({
  dbPath,
  runId,
  runToken = process.env.AGENT_BUS_RUN_TOKEN,
  cliPath = DEFAULT_CLI_PATH,
  nodePath = process.execPath,
  pollMs = CANCEL_POLL_MS,
  heartbeatMs = RUN_HEARTBEAT_MS,
  graceMs = KILL_GRACE_MS,
  maxLogBytes = LOG_MAX_BYTES,
  timeoutMs = undefined,
}) {
  const resolvedDb = path.resolve(dbPath);
  const store = new LocalRunStore({ dbPath: resolvedDb, runId, runToken });
  let logWriter = null;
  let mcpConfigPath = null;
  let claimed = false;
  const startedWall = Date.now();
  const elapsed = () => Date.now() - startedWall;

  try {
    const { run, refused } = store.claim();
    if (refused) return { ...refused, durationMs: 0 };
    claimed = true;

    // recalculado pelo id: o log_path gravado pode ter outra grafia do caminho (e nunca aponta para fora)
    const logPath = runLogPath(resolvedDb, run.id);
    logWriter = openCappedLog(logPath, maxLogBytes);

    if (run.cancel_requested_at) {
      logWriter.write('[agent-bus: cancelado antes de iniciar o processo filho]\n');
      store.finish({ status: 'cancelled', durationMs: elapsed() });
      return { status: 'cancelled', exitCode: null, durationMs: elapsed(), logPath };
    }

    let launcher;
    try {
      launcher = getLauncher(resolvedDb, run.launcher);
    } catch (err) {
      logWriter.write(`[agent-bus: falha ao carregar launcher: ${err.message}]\n`);
      store.finish({ status: 'failed', durationMs: elapsed() });
      return { status: 'failed', exitCode: null, durationMs: elapsed(), logPath };
    }

    const wantsMcpConfig = usesMcpConfig(launcher);
    if (wantsMcpConfig) {
      mcpConfigPath = writeRunMcpConfig({ dbPath: resolvedDb, runId: run.id, runToken, cliPath, nodePath });
    }

    const cmd = buildCommand(launcher, {
      agent_name: run.agent_name,
      message_id: run.task_message_id,
      caller: run.caller,
      ...(mcpConfigPath ? { mcp_config: mcpConfigPath } : {}),
    });

    const env = buildChildEnv(cmd.env);
    // marca para os hooks do bus (`--check`) ficarem calados dentro do run: o aviso é da sessão interativa
    env.AGENT_BUS_IN_RUN = String(run.id);
    // Launchers que não usam {{mcp_config}} (ex.: mocks de teste ou CLIs futuros) recebem o token via env.
    if (!wantsMcpConfig) env.AGENT_BUS_RUN_TOKEN = runToken;

    const { reason, code, spawnError, startedAt } = await superviseChild({
      cmd,
      env,
      store,
      logWriter,
      timeoutMs: timeoutMs ?? Math.max(1_000, store.remainingMs(run) ?? launcher.timeoutS * 1000),
      pollMs,
      heartbeatMs,
      graceMs,
    });

    const durationMs = Date.now() - (startedAt ?? startedWall);
    const status = outcomeStatus({ reason, code, spawnError }) ?? store.finalStatus();

    if (reason !== 'lost') store.finish({ status, exitCode: code, durationMs });
    return { status, exitCode: code, durationMs, logPath };
  } catch (err) {
    // erro inesperado (disco, launcher, MCP config): o run não pode ficar ativo para sempre
    logWriter?.write(`\n[agent-bus: erro no runner: ${err?.message ?? err}]\n`);
    if (claimed) {
      try {
        store.finish({ status: 'failed', durationMs: elapsed() });
      } catch {
        /* a reconciliação fecha depois (batida vence) */
      }
    }
    return { status: 'failed', exitCode: null, durationMs: elapsed(), logPath: '' };
  } finally {
    logWriter?.close();
    if (mcpConfigPath) {
      try {
        fs.unlinkSync(mcpConfigPath);
      } catch {
        /* já removido */
      }
    }
    store.close();
  }
}
