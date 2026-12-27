// Workers e runs remotos no banco do hub. As funções *Tx rodam dentro de uma transação de quem chama.
// O lease é o segredo de um run só: quem o tem fala por aquele run, e o banco guarda apenas o hash.
import { timingSafeEqual } from 'node:crypto';
import { BusError, RUN_ACTIVE, hashRunToken } from './db.js';
import { catalogToLaunchers } from './worker-catalog.js';

/** Sem hello nem claim por isto, o worker é dado como desligado e o start_agent recusa. */
export const WORKER_ONLINE_MS = 30_000;

const isActive = (run) => RUN_ACTIVE.includes(run.status);

export const getWorker = (db, id) => db.stmt('SELECT * FROM workers WHERE id = ?').get(id);
export const isWorkerOnline = (worker, now) => Boolean(worker && now - worker.last_seen_at < WORKER_ONLINE_MS);

/** Launchers publicados pelo worker, no formato de loadLaunchers. Worker desconhecido = nenhum. */
export function workerLaunchers(db, id) {
  const worker = getWorker(db, id);
  return catalogToLaunchers(worker ? JSON.parse(worker.catalog) : null);
}

/** O worker se apresenta. Outra instância viva com a mesma chave só é trocada com `takeover`. */
export function helloTx(db, { workerId, instanceId, version, catalog, takeover }) {
  const now = db.now();
  const cur = getWorker(db, workerId);
  if (cur && cur.instance_id !== instanceId && isWorkerOnline(cur, now) && !takeover) {
    throw new BusError(`Já há um worker '${workerId}' ligado com esta chave; pare o outro ou use takeover.`, 'worker_conflict');
  }
  db.stmt(
    `INSERT INTO workers (id, instance_id, version, catalog, last_seen_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET instance_id = excluded.instance_id, version = excluded.version, catalog = excluded.catalog, last_seen_at = excluded.last_seen_at`,
  ).run(workerId, instanceId, version, JSON.stringify(catalog), now);
}

export function touchWorkerTx(db, { workerId, instanceId }) {
  const { changes } = db.stmt('UPDATE workers SET last_seen_at = ? WHERE id = ? AND instance_id = ?').run(db.now(), workerId, instanceId);
  if (!changes) throw new BusError('Este worker não é o atual desta chave; refaça o hello.', 'worker_conflict');
}

const PENDING = "worker_id = ? AND status = 'starting' AND lease_hash IS NULL AND cancel_requested_at IS NULL";

/** Há run à espera deste worker? Só leitura, para o long-poll. */
export const hasPendingRun = (db, workerId) => Boolean(db.stmt(`SELECT 1 FROM runs WHERE ${PENDING} LIMIT 1`).get(workerId));

/**
 * Entrega o run mais antigo à espera, uma vez só. Repetir com o mesmo lease devolve o mesmo run: a resposta
 * do claim pode se perder no caminho.
 */
export function claimTx(db, { workerId, instanceId, leaseHash }) {
  touchWorkerTx(db, { workerId, instanceId });
  const mine = db.stmt('SELECT id FROM runs WHERE worker_id = ? AND lease_hash = ?').get(workerId, leaseHash);
  if (mine) return mine.id;
  const next = db.stmt(`SELECT id FROM runs WHERE ${PENDING} ORDER BY id LIMIT 1`).get(workerId);
  if (!next) return null;
  db.stmt('UPDATE runs SET lease_hash = ?, heartbeat_at = ? WHERE id = ?').run(leaseHash, db.now(), next.id);
  return next.id;
}

/** Run deste lease, ou null (run inexistente, local, não reclamado e lease errado são a mesma resposta). */
export function runByLease(db, id, lease) {
  const run = db.getRun(id);
  if (!run?.lease_hash) return null;
  const given = Buffer.from(hashRunToken(lease), 'utf8');
  const saved = Buffer.from(run.lease_hash, 'utf8');
  return given.length === saved.length && timingSafeEqual(given, saved) ? run : null;
}

/** Quem pediu, como era no pedido: o worker confere as próprias regras com isto. */
export function setRemoteCallerTx(db, runId, { owner, provider, baseName }) {
  db.stmt('UPDATE runs SET caller_owner = ?, caller_provider = ?, caller_base_name = ? WHERE id = ?').run(owner, provider, baseName, runId);
}

/** Situação do run para o runner. O prazo vai como duração: os relógios das máquinas podem divergir. */
export function runState(db, id) {
  const run = db.getRun(id);
  return {
    active: isActive(run),
    status: run.status,
    cancel_requested: Boolean(run.cancel_requested_at),
    remaining_ms: Math.max(0, run.deadline_at - db.now()),
  };
}

export function runAssignment(db, id) {
  const run = db.getRun(id);
  return {
    run_id: run.id,
    launcher: run.launcher,
    agent_name: run.agent_name,
    ...runState(db, id),
    caller: { name: run.caller, base_name: run.caller_base_name, provider: run.caller_provider, owner: run.caller_owner },
    task: db.getMessage(run.task_message_id)?.body ?? null,
  };
}

/** O agente remoto recebe a tarefa pelo stdin, não pelo inbox: é o hub que a marca como lida. */
const markTaskReadTx = (db, run) => db.claimByIdTx(run.task_message_id);

/** O agente subiu. Repetir só conta como batida. */
export function startedTx(db, id) {
  const run = db.getRun(id);
  if (run.status === 'starting') {
    db.markRunStarted(id, {});
    markTaskReadTx(db, run);
  } else db.runHeartbeat(id);
  return runState(db, id);
}

export function beatTx(db, id) {
  db.runHeartbeat(id);
  return runState(db, id);
}

/** Fecha o run e grava a resposta em nome do agente dele. Só o primeiro fechamento vale. */
export function finishTx(db, id, { status, exitCode = null, reply = null, reason = null }) {
  const run = db.getRun(id);
  if (!isActive(run)) return { status: run.status, already_finished: true };
  if (reply) {
    markTaskReadTx(db, run); // o aviso de início pode ter se perdido
    try {
      db.sendMessageTx({ from: run.agent_name, to: run.caller, body: reply, replyTo: run.task_message_id, via: 'worker', provider: db.getAgent(run.agent_name)?.provider });
    } catch (err) {
      // a retenção apagou a tarefa ou quem pediu: não há a quem responder, mas o run ainda precisa fechar
      if (err?.code !== 'unknown_recipient' && err?.code !== 'reply_to_not_found') throw err;
    }
  }
  closeRemoteTx(db, run, { status, exitCode, reason, closedBy: 'worker' });
  return { status, already_finished: false };
}

function closeRemoteTx(db, run, { status, exitCode = null, reason = null, closedBy = 'broker' }) {
  if (!db.finishRun(run.id, { status, exitCode, reason, closedBy })) return;
  db.sendRunSyntheticReply(run.id, { status, exitCode, durationMs: db.now() - (run.started_at ?? run.created_at) });
}

/** Runs ativos de workers que perderam a permissão em peers.json. */
export const revokedRuns = (db, isAllowed) => db.activeRuns().filter((r) => r.worker_id && !isAllowed(r.worker_id));

export function closeRevokedTx(db, isAllowed) {
  for (const run of revokedRuns(db, isAllowed)) closeRemoteTx(db, run, { status: 'failed', reason: 'worker_revoked' });
}
