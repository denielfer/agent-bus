// Limpeza do que venceu, num temporizador de cada processo que fica ligado (cliente MCP, painel e --http). Anda em levas:
// apagar tudo numa transação só prenderia a trava de escrita, e um cliente que abrisse nessa hora não subiria.
import fs from 'node:fs';
import { RUN_FINAL, pidAlive, runLogPath } from './db.js';

const DAY_MS = 86_400_000;
/** Broker sem heartbeat há mais que isso sai mesmo com o pid "vivo" (pid reaproveitado pelo Windows). */
const BROKER_HARD_RETENTION_MS = 30 * DAY_MS;
/** Linhas por leva em cada tabela. As de brokers são pequenas: vão 10 vezes isto. */
export const RETENTION_BATCH = 2_000;
/** E no máximo isto de texto: apagar uma mensagem sobrescreve todas as páginas dela, e soltar uma resposta a regrava. */
const RETENTION_BATCH_BYTES = 4 * 1024 * 1024;
/** Folga entre as levas, somando todos os processos: vários limpando juntos ocupariam a trava de escrita. */
const STEP_MS = 1_000;
/** Sem nada vencido, cada processo confere de novo depois disto, ou de até o dobro. */
const REST_MS = 60 * 60_000;

/** Conta uma leva: cada linha custa o texto dela, e no mínimo a parte que cabe a uma das `rows`. Devolve true quando acaba. */
function batchMeter(rows) {
  const share = Math.ceil(RETENTION_BATCH_BYTES / rows);
  let left = RETENTION_BATCH_BYTES;
  return (bytes) => (left -= Math.max(bytes, share)) <= 0;
}

/**
 * Brokers sem heartbeat há 1 dia saem só se o processo morreu: um notebook suspenso por mais de 24 h volta com o broker
 * vivo. ON DELETE SET NULL solta agents.broker_id; o dono que voltar se reinsere (heartbeat/ensureBrokerTx) e reata os
 * nomes que ainda estiverem soltos.
 */
function expireBrokersTx(db, now) {
  const max = 10 * RETENTION_BATCH;
  const isFull = batchMeter(max);
  // soltar um nome regrava o cadastro inteiro dele: o texto dos nomes da sessão também conta
  const profiles = db.stmt('SELECT COALESCE(SUM(octet_length(role) + octet_length(workspace) + octet_length(capabilities)), 0) AS n FROM agents WHERE broker_id = ?');
  for (const b of db.stmt(`SELECT broker_id, pid, heartbeat_at FROM brokers WHERE heartbeat_at < ? ORDER BY heartbeat_at LIMIT ${max}`).all(now - DAY_MS)) {
    if (b.heartbeat_at >= now - BROKER_HARD_RETENTION_MS && pidAlive(b.pid)) continue;
    const { n } = profiles.get(b.broker_id);
    db.stmt('DELETE FROM brokers WHERE broker_id = ?').run(b.broker_id);
    if (isFull(n)) return true;
  }
  return false;
}

function expireMessagesTx(db, cutoff) {
  const pick = (where) => db.stmt(`SELECT id, octet_length(body) + octet_length(files) AS n FROM messages WHERE ${where} LIMIT ${RETENTION_BATCH}`);
  const isFull = batchMeter(RETENTION_BATCH);
  for (const m of pick('created_at < ? ORDER BY created_at').all(cutoff)) {
    // apagar a mensagem solta as respostas a ela (ON DELETE SET NULL), e isso regrava o texto de cada uma: também conta
    for (const r of pick('reply_to = ?').all(m.id)) {
      db.stmt('UPDATE messages SET reply_to = NULL WHERE id = ?').run(r.id);
      if (isFull(r.n)) return true;
    }
    db.stmt('DELETE FROM messages WHERE id = ?').run(m.id);
    if (isFull(m.n)) return true;
  }
  return false;
}

function expireAgentsTx(db, cutoff) {
  const isFull = batchMeter(RETENTION_BATCH);
  const old = db.stmt(
    `SELECT name, octet_length(role) + octet_length(workspace) + octet_length(capabilities) AS n FROM agents
      WHERE (status = 'offline' OR broker_id IS NULL) AND last_seen_at < ? LIMIT ${RETENTION_BATCH}`,
  ).all(cutoff);
  for (const a of old) {
    db.stmt('DELETE FROM agents WHERE name = ?').run(a.name);
    if (isFull(a.n)) return true;
  }
  return false;
}

/** Runs encerrados, com o log. Todos de uma vez, no fim da limpeza: são poucos, porque cada launcher tem cota por dia. */
function expireRunsTx(db, cutoff) {
  const old = db.stmt(`SELECT id FROM runs WHERE status IN (${RUN_FINAL.map(() => '?').join(',')}) AND ended_at < ?`).all(...RUN_FINAL, cutoff);
  for (const { id } of old) {
    if (db.path !== ':memory:') {
      try {
        fs.unlinkSync(runLogPath(db.path, id)); // recalculado: nunca apaga o que o log_path gravado apontar
      } catch (err) {
        if (err.code !== 'ENOENT') continue; // em uso: a linha fica, e a próxima limpeza tenta de novo
      }
    }
    db.stmt('DELETE FROM runs WHERE id = ?').run(id);
  }
}

/** Uma leva, dentro de uma transação. Devolve true se pode ter sobrado o que limpar. */
export function expireTx(db, { gapMs = STEP_MS } = {}) {
  // o relógio da máquina, igual para todos os processos: se outro acabou de limpar, a trava fica livre para quem trabalha
  if (Math.abs(Date.now() - Number(db.setting('last_expire_at') ?? 0)) < gapMs) return true;
  const now = db.now();
  const days = db.storedRetentionDays();
  let isMore = expireBrokersTx(db, now);
  if (days > 0) {
    const cutoff = now - days * DAY_MS;
    isMore = expireMessagesTx(db, cutoff) || isMore;
    isMore = expireAgentsTx(db, cutoff) || isMore;
    if (!isMore) expireRunsTx(db, cutoff);
  }
  if (isMore) db.saveSetting('last_expire_at', Date.now());
  return isMore;
}

/** Liga o temporizador da limpeza. Devolve a função que o desliga. */
export function keepExpiring(db, { stepMs = STEP_MS, restMs = REST_MS, log = () => {} } = {}) {
  let timer = null;
  let stopped = false;
  const schedule = (ms) => {
    if (!stopped) timer = setTimeout(run, ms * (1 + Math.random())).unref(); // o acaso separa os processos que abriram juntos
  };
  const run = async () => {
    let isMore = false;
    try {
      isMore = await db.withTransactionAsync(() => expireTx(db, { gapMs: stepMs }));
    } catch (err) {
      isMore = err?.code === 'busy'; // outro processo gravando: tenta de novo logo
      if (!isMore && !stopped) log('falha na limpeza do banco:', err?.message ?? err);
    }
    // o -wal ainda tem cópias do texto apagado, também do que outro processo apagou; se alguém o estiver lendo, fica para a próxima
    if (!isMore && !stopped) db.checkpoint('TRUNCATE');
    schedule(isMore ? stepMs : restMs);
  };
  schedule(stepMs);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
