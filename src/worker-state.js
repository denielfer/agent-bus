// Estado local do worker (worker.db): vagas e cota diária. O hub também conta, mas quem protege esta máquina é
// ela mesma, e a conta sobrevive a um reinício do worker com runs em andamento.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { RUN_LOGS_DIR, pidAlive, runLogPath } from './db.js';
import { createPrivate, makePrivate } from './private-file.js';

const DAY_MS = 86_400_000;
const KEEP_MS = 14 * DAY_MS;
/** Vaga reservada cujo runner ainda não gravou o PID. */
const SPAWN_GRACE_MS = 30_000;
/** Folga depois do prazo: passado disso, o PID já pode ser de outro processo. */
const DEADLINE_MARGIN_MS = 10 * 60_000;

export class WorkerState {
  constructor(dir, { now = Date.now } = {}) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'worker.db');
    this.now = now;
    createPrivate(this.file);
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    makePrivate(this.file);
    this.db.exec(`CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL, launcher TEXT NOT NULL,
      created_at INTEGER NOT NULL, deadline_at INTEGER NOT NULL, pid INTEGER, ended_at INTEGER)`);
  }

  /** Nome livre para o log do run: o run_id vem do hub e pode se repetir, e o log anterior não é apagado. */
  logPath(runId) {
    let file = runLogPath(this.file, runId);
    for (let n = 2; fs.existsSync(file); n++) file = runLogPath(this.file, `${runId}-${n}`);
    return file;
  }

  /** Launcher conferido e contado na reserva: o runner não aceita outro. */
  launcherOf(runId) {
    return this.db.prepare('SELECT launcher FROM runs WHERE run_id = ? ORDER BY id DESC LIMIT 1').get(runId)?.launcher;
  }

  active() {
    const now = this.now();
    return this.db
      .prepare('SELECT * FROM runs WHERE ended_at IS NULL AND deadline_at > ?')
      .all(now - DEADLINE_MARGIN_MS)
      .filter((r) => (r.pid ? pidAlive(r.pid) : now - r.created_at < SPAWN_GRACE_MS));
  }

  /** Reserva a vaga e a cota do dia numa transação só. Devolve false se algum limite foi atingido. */
  reserve(runId, launcher, cfg) {
    const now = this.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const active = this.active();
      const day = this.db.prepare('SELECT launcher FROM runs WHERE created_at > ?').all(now - DAY_MS);
      const mine = (rows) => rows.filter((r) => r.launcher === launcher.name).length;
      const free =
        !active.some((r) => r.run_id === runId) && active.length < cfg.maxConcurrent && mine(active) < launcher.maxConcurrent && day.length < cfg.maxPerDay && mine(day) < launcher.maxPerDay;
      if (free) {
        this.db
          .prepare('INSERT INTO runs (run_id, launcher, created_at, deadline_at) VALUES (?, ?, ?, ?)')
          .run(runId, launcher.name, now, now + launcher.timeoutS * 1000);
      }
      this.db.exec('COMMIT');
      return free;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** Grava o processo do runner. `run_id` pode se repetir se o banco do hub for recriado: vale o último. */
  attach(runId, pid) {
    this.db.prepare('UPDATE runs SET pid = ? WHERE id = (SELECT MAX(id) FROM runs WHERE run_id = ?)').run(pid, runId);
  }

  /** Fecha a linha do processo `pid` (null = o runner não subiu): o último run com este número já pode ser outro. */
  end(runId, pid = process.pid) {
    this.db.prepare('UPDATE runs SET ended_at = ? WHERE id = (SELECT MAX(id) FROM runs WHERE run_id = ? AND pid IS ?)').run(this.now(), runId, pid);
  }

  /** Apaga registros e logs antigos (só os run-<id>.log da pasta do worker). */
  prune() {
    const limit = this.now() - KEEP_MS;
    this.db.prepare('DELETE FROM runs WHERE created_at < ?').run(limit);
    const dir = path.join(path.dirname(this.file), RUN_LOGS_DIR);
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).filter((n) => /^run-\d+(-\d+)?\.log$/.test(n))) {
      const file = path.join(dir, name);
      try {
        if (fs.lstatSync(file).mtimeMs < limit) fs.unlinkSync(file);
      } catch {
        /* em uso ou já removido */
      }
    }
  }

  close() {
    this.db.close();
  }
}
