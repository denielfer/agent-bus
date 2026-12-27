// Estado de um run visto por quem o executa. O runner só conversa com esta interface, sempre síncrona:
//   claim() → { run } ou { refused: { status, exitCode, logPath } }
//   started({ childPid }) / beat() → o run continua ativo?
//   poll() → { active, cancelRequested }
//   finish({ status, exitCode, durationMs }), finalStatus(), remainingMs(), close()
import { timingSafeEqual } from 'node:crypto';
import { AgentBusDB, RUN_ACTIVE, hashRunToken } from './db.js';

function tokenMatches(token, expectedHash) {
  if (typeof token !== 'string' || !token || typeof expectedHash !== 'string' || !expectedHash) return false;
  const a = Buffer.from(hashRunToken(token), 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Run desta máquina: lê e grava direto no banco do bus. */
export class LocalRunStore {
  constructor({ dbPath, runId, runToken }) {
    this.db = new AgentBusDB({ path: dbPath });
    this.runId = runId;
    this.runToken = runToken;
  }

  /**
   * Assume o run (1ª batida + o próprio PID), uma vez só: outro `--run <id>` com o mesmo token (alguém que
   * leu o token) não sobe um 2º filho na mesma vaga nem apaga o log deste. O token é conferido antes de
   * tocar no run: sem ele, nada muda (nem log, nem status, nem vaga).
   */
  claim() {
    const { db } = this;
    const refused = (status, exitCode = null, logPath = '') => ({ refused: { status, exitCode, logPath } });
    const run = db.getRun(this.runId);
    if (!run) return refused('missing');
    if (!tokenMatches(this.runToken, run.token_hash)) return refused('unauthorized');
    if (!RUN_ACTIVE.includes(run.status)) return refused(run.status, run.exit_code ?? null, run.log_path ?? '');
    if (!db.txSync(() => db.claimRun(run.id, process.pid))) {
      const fresh = db.getRun(run.id);
      return refused(fresh && RUN_ACTIVE.includes(fresh.status) ? 'already_claimed' : (fresh?.status ?? 'missing'), fresh?.exit_code ?? null);
    }
    return { run };
  }

  started({ childPid }) {
    return this.db.txSync(() => this.db.markRunStarted(this.runId, { wrapperPid: process.pid, childPid }));
  }

  beat() {
    return this.db.txSync(() => this.db.runHeartbeat(this.runId));
  }

  poll() {
    const cur = this.db.getRun(this.runId);
    return { active: Boolean(cur && RUN_ACTIVE.includes(cur.status)), cancelRequested: Boolean(cur?.cancel_requested_at) };
  }

  /** Fecha o run e, se o agente não respondeu à tarefa, avisa quem pediu. */
  finish({ status, exitCode = null, durationMs }) {
    this.db.txSync(() => {
      if (this.db.finishRun(this.runId, { status, exitCode })) {
        this.db.sendRunSyntheticReply(this.runId, { status, exitCode, durationMs });
      }
    });
  }

  finalStatus() {
    return this.db.getRun(this.runId)?.status ?? 'failed';
  }

  /** Tempo até o prazo do banco (deadline_at, contado da criação): runner e reconciliação concordam. */
  remainingMs(run) {
    return run.deadline_at ? run.deadline_at - this.db.now() : null;
  }

  close() {
    this.db.close();
  }
}
