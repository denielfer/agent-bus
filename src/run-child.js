// Processo do agente de um run: sobe o filho, entrega o prompt, grava a saída e o encerra (com a árvore
// inteira) por prazo, cancelamento ou run fechado por fora. O estado do run vem do store (run-store.js).
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pidAlive } from './db.js';

export const KILL_GRACE_MS = 3_000;
/** SIGHUP: no fim da sessão, o Linux o manda logo depois do SIGTERM. Sem ouvinte, ele mataria o runner, e o filho ficaria sozinho. */
const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
/** Um sinal que chega depois do desfecho: sem ouvinte, mataria o runner antes de ele gravar o que houve. */
const ignore = () => {};

const TASKKILL = path.join(process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', 'System32', 'taskkill.exe');

/**
 * O grupo de processos (POSIX) ou o processo ainda existe? No POSIX o filho nasce líder do próprio grupo
 * (detached = setsid): sem o grupo, o filho já morreu, e o PID solto pode ser de outro processo.
 */
function groupAlive(pid, platform) {
  if (platform === 'win32') return pidAlive(pid);
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** Encerra um processo e toda a sua árvore (taskkill /T /F no Windows; grupo de processos no POSIX). */
export async function killProcessTree(pid, { graceMs = KILL_GRACE_MS, platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === 'win32') {
    await new Promise((resolve) => {
      const killer = spawn(TASKKILL, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.once('error', () => resolve());
      killer.once('close', () => resolve());
    });
    if (pidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* já encerrou */
      }
    }
    return;
  }
  // só o grupo: se ele não existe mais (ESRCH), o filho já saiu e não há o que matar pelo PID
  const send = (sig) => {
    try {
      process.kill(-pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!send('SIGTERM')) return;
  // espera o GRUPO todo (não só o líder): um neto que ignora SIGTERM ainda leva SIGKILL
  const deadline = performance.now() + Math.max(0, graceMs);
  while (performance.now() < deadline) {
    if (!groupAlive(pid, platform)) return;
    await sleep(50);
  }
  if (groupAlive(pid, platform)) send('SIGKILL');
}

/** Status final pelo desfecho do processo; null quando o run foi encerrado por fora (quem sabe é o store). */
export function outcomeStatus({ reason, code, spawnError }) {
  if (reason === 'lost') return null;
  if (reason) return reason;
  return !spawnError && code === 0 ? 'done' : 'failed';
}

/**
 * Executa o comando até o fim. Devolve { reason, code, spawnError, startedAt }: `reason` é quem mandou parar
 * ('timeout' | 'cancelled' | 'lost') ou null, e `startedAt` é null se o filho não chegou a subir.
 */
export async function superviseChild({ cmd, env, store, logWriter, timeoutMs, pollMs, heartbeatMs, graceMs, onStdout }) {
  let reason = null;
  let startedAt = null;
  const outcome = await new Promise((resolve) => {
    let settled = false;
    let killing = false;
    let exited = false;
    let childPid = null;
    // Depois do 'exit' o Node já soltou o handle do filho: no Windows o PID pode ser reaproveitado e o
    // `taskkill /T` não acha netos de um pai morto. Lá só soltamos os pipes; no POSIX o grupo segue
    // válido enquanto houver membro vivo, e o kill do grupo alcança o neto.
    const mayKillByPid = () => childPid && !(exited && process.platform === 'win32');
    const timers = new Set();
    const later = (ms, fn, repeat = false) => {
      const t = repeat ? setInterval(fn, ms) : setTimeout(fn, ms);
      timers.add(t);
      return t;
    };
    const onSignal = () => stopChild('cancelled', 'runner recebeu sinal de parada');
    let child;
    const releaseStreams = () => {
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      for (const signal of STOP_SIGNALS) process.off(signal, ignore).on(signal, ignore).off(signal, onSignal);
      releaseStreams();
      resolve(result);
    };
    const stopChild = (why, note) => {
      if (killing) return;
      killing = true;
      reason = why;
      logWriter.write(`\n[agent-bus: ${note}]\n`);
      // prazo duro: mesmo que algo segure os pipes, o runner fecha o run
      later(graceMs * 2 + 2_000, () => done({ code: null, spawnError: null }));
      if (mayKillByPid()) {
        killProcessTree(childPid, { graceMs }).catch(() => {
          /* best-effort */
        });
      }
    };

    try {
      child = spawn(cmd.command, cmd.args, {
        cwd: cmd.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      logWriter.write(`[agent-bus: erro ao iniciar processo filho: ${err.message}]\n`);
      done({ code: null, spawnError: err });
      return;
    }

    child.stdout?.on('data', (chunk) => {
      logWriter.write(chunk);
      onStdout?.(chunk);
    });
    child.stderr?.on('data', (chunk) => logWriter.write(chunk));
    child.stdout?.on('error', () => {});
    child.stderr?.on('error', () => {});
    child.stdin?.on('error', () => {
      /* EPIPE quando o filho fecha stdin antes da escrita */
    });

    child.once('error', (err) => {
      logWriter.write(`[agent-bus: erro ao iniciar processo filho: ${err.message}]\n`);
      done({ code: null, spawnError: err });
    });

    child.once('spawn', async () => {
      childPid = child.pid;
      startedAt = Date.now();
      let started = false;
      try {
        started = await store.started({ childPid });
      } catch (err) {
        logWriter.write(`[agent-bus: aviso ao gravar markRunStarted: ${err.message}]\n`);
        started = true; // banco ocupado: segue; a batida abaixo confirma depois
      }
      if (settled || killing) return; // o filho pode ter saído enquanto o hub respondia
      if (!started) {
        stopChild('lost', 'o run já não está ativo (cancelado ou reconciliado); parando o processo filho');
        return;
      }

      if (cmd.stdin !== null) child.stdin.end(cmd.stdin, 'utf8');
      else child.stdin.end();

      for (const signal of STOP_SIGNALS) process.on(signal, onSignal);

      later(timeoutMs, () => stopChild('timeout', `timeout após ${Math.round(timeoutMs / 1000)} s`)).unref?.();

      later(
        pollMs,
        () => {
          try {
            const cur = store.poll();
            if (!cur.active) stopChild('lost', 'o run foi encerrado por fora; parando o processo filho');
            else if (cur.cancelRequested) stopChild('cancelled', 'cancelamento pedido pelo dashboard');
          } catch {
            /* banco ocupado: tenta no próximo tick */
          }
        },
        true,
      );

      later(
        heartbeatMs,
        () => {
          try {
            if (!store.beat()) stopChild('lost', 'o run foi encerrado por fora; parando o processo filho');
          } catch {
            /* banco ocupado: próxima batida */
          }
        },
        true,
      );
    });

    // 'exit' chega mesmo quando um neto herdou os pipes e segura o 'close': espera um pouco pelos
    // últimos bytes, encerra o que sobrou da árvore e solta os pipes
    child.once('exit', (code) => {
      exited = true;
      const exitCode = typeof code === 'number' ? code : null;
      later(graceMs, () => {
        if (settled) return;
        logWriter.write('\n[agent-bus: o processo saiu mas algo ainda segurava a saída; soltando os pipes]\n');
        if (mayKillByPid()) killProcessTree(childPid, { graceMs: 0 }).catch(() => {});
        done({ code: exitCode, spawnError: null });
      });
    });

    child.once('close', (code) => {
      done({ code: typeof code === 'number' ? code : null, spawnError: null });
    });
  });
  return { reason, code: outcome.code, spawnError: outcome.spawnError, startedAt };
}
