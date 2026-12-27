// Runner destacado de um run pedido pelo hub (`cli.js --run-remote <id>`). Um processo por run: reiniciar o
// worker não derruba o agente. Só conhece o lease deste run, nunca a chave do worker.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RUN_HEARTBEAT_MS } from './db.js';
import { createHubClient } from './hub-client.js';
import { LogUploader } from './log-uploader.js';
import { KILL_GRACE_MS, outcomeStatus, superviseChild } from './run-child.js';
import { LOG_MAX_BYTES, openCappedLog } from './run-log.js';
import { ResultCollector } from './run-result.js';
import { RemoteRunStore } from './run-store-remote.js';
import { CANCEL_POLL_MS, buildChildEnv } from './runner.js';
import { authorizeJob, loadWorkerConfig } from './worker-config.js';
import { WorkerState } from './worker-state.js';

export const LEASE_ENV = 'AGENT_BUS_RUN_LEASE';
const DEFAULT_CLI_PATH = fileURLToPath(new URL('./cli.js', import.meta.url));

/** Sobe o runner destacado. O lease vai só em variável de ambiente, nunca no argv. Devolve o PID. */
export function spawnRemoteRunner({ baseUrl, runId, lease, dir, cliPath = DEFAULT_CLI_PATH, nodePath = process.execPath }) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^AGENT_BUS_/i.test(k)));
  return new Promise((resolve, reject) => {
    const child = spawn(nodePath, [cliPath, '--run-remote', String(runId), '--url', baseUrl, '--worker-dir', dir], {
      detached: true,
      stdio: 'ignore',
      cwd: dir,
      windowsHide: true,
      env: { ...env, [LEASE_ENV]: lease },
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve(child.pid);
    });
  });
}

/** O prompt do launcher vem primeiro: a tarefa nunca abre a entrada (não vira comando "/" do CLI). */
const stdinFor = (launcher, job) => `${launcher.prompt}\n\nTarefa pedida pelo agente ${job.caller.name}:\n${launcher.provider === 'claude-code' ? plainAt(job.task) : job.task}\n`;
/** Um @caminho na tarefa faria o Claude Code anexar o arquivo sem passar pelo Read nem pelo modo de permissão. */
const plainAt = (text) => String(text).replace(/(?<![\p{L}\p{N}_])@/gu, '\\@');

async function runJob({ runId, job, launcher, store, logWriter, pollMs, heartbeatMs, graceMs }) {
  const env = buildChildEnv(launcher.env);
  env.AGENT_BUS_IN_RUN = String(runId); // os hooks do bus ficam calados dentro do run
  const result = new ResultCollector();
  const outcome = await superviseChild({
    cmd: { command: launcher.command, args: [...launcher.args], cwd: launcher.cwd, stdin: stdinFor(launcher, job) },
    env,
    store,
    logWriter,
    timeoutMs: Math.max(1_000, Math.min(job.remaining_ms, launcher.timeoutS * 1000)),
    pollMs,
    heartbeatMs,
    graceMs,
    onStdout: (chunk) => result.feed(chunk),
  });
  const { reply, isError } = result.end();
  const status = outcomeStatus(outcome);
  if (status === null) return store.hubLost ? { status: 'failed', reason: 'hub_lost' } : null; // null = o hub já fechou
  if (status === 'done' && isError) return { status: 'failed', exitCode: outcome.code };
  return { status, exitCode: outcome.code, reply: status === 'done' ? reply : null, reason: outcome.spawnError ? 'spawn_error' : null };
}

/** Executa um run do hub do começo ao fim. Devolve o status final, ou null se não havia o que rodar. */
export async function runRemote({ baseUrl, runId, lease, dir, pollMs = CANCEL_POLL_MS, heartbeatMs = RUN_HEARTBEAT_MS, graceMs = KILL_GRACE_MS, maxLogBytes = LOG_MAX_BYTES }) {
  const request = createHubClient(baseUrl, lease);
  const store = new RemoteRunStore({ request, runId });
  const state = new WorkerState(dir);
  state.attach(runId, process.pid);
  let logWriter = null;
  let uploader = null;
  const finish = async (result) => {
    if (result) await uploader?.flush();
    if (result && !(await store.finish(result))) logWriter?.write('\n[agent-bus: o servidor não recebeu o resultado]\n');
    return result?.status ?? null;
  };
  try {
    const job = await store.load();
    if (!job) return null;
    if (job.cancel_requested) return await finish({ status: 'cancelled' });
    // o worker já conferiu; o arquivo pode ter mudado desde então
    const { launcher, reason } = authorizeJob(loadWorkerConfig(dir), job);
    if (launcher?.name !== state.launcherOf(runId)) return await finish({ status: 'failed', reason: reason ?? 'refused_by_worker' });
    const logFile = state.logPath(runId);
    logWriter = openCappedLog(logFile, maxLogBytes);
    if (launcher.sendLog) uploader = new LogUploader({ request, runId, file: logFile });
    return await finish(await runJob({ runId, job, launcher, store, logWriter, pollMs, heartbeatMs, graceMs }));
  } catch (err) {
    logWriter?.write(`\n[agent-bus: erro no runner: ${err?.message ?? err}]\n`);
    return await finish({ status: 'failed', reason: err?.code === 'invalid_worker_config' ? 'launcher_invalid' : null });
  } finally {
    uploader?.close();
    logWriter?.close();
    state.end(runId);
    state.close();
  }
}
