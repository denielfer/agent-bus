// Camada de dados do agent-bus: SQLite WAL compartilhado entre processos (node:sqlite, zero dependências).
// Regras de mensagem (reply_to, hops, rate limit, destinatário) vivem aqui para valer igual no MCP e no dashboard.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createPrivate, makePrivate } from './private-file.js';
import { removeRunLog } from './run-log.js';

export const MAX_HOPS = 20;
export const RATE_LIMIT_MAX = 15;
export const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
export const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const RESERVED_NAMES = new Set(['human', '*']);
export const PROVIDERS = ['claude-desktop', 'claude-code', 'antigravity', 'gemini-cli', 'other'];
export const KINDS = ['request', 'response', 'note'];
export const DEFAULT_HEARTBEAT_TTL_MS = 30_000;
const DAY_MS = 86_400_000;
const TX_MAX_WAIT_MS = 5_000;
/** Retenção (dias) de um banco em que ninguém escolheu outra. */
export const DEFAULT_RETENTION_DAYS = 14;

// ---------- runs (start_agent) ----------
export const RUN_LOGS_DIR = 'run-logs';
/** Status de um run ainda ocupando vaga. */
export const RUN_ACTIVE = ['starting', 'running'];
export const RUN_FINAL = ['done', 'failed', 'timeout', 'cancelled'];
/** Filtro de `agents`: fora os nomes de runs encerrados (um run que ainda vai se registrar fica, mesmo offline). */
const NOT_FINISHED_RUN = `name NOT IN (SELECT agent_name FROM runs WHERE status IN (${RUN_FINAL.map((s) => `'${s}'`).join(',')}))`;
/** Carência do arranque: um run `starting` sem wrapper_pid só é dado como morto depois disto. */
export const RUN_START_GRACE_MS = 15_000;
/** O runner grava heartbeat_at nesse ritmo; sem batida por RUN_HEARTBEAT_STALE_MS, o run é dado como morto. */
export const RUN_HEARTBEAT_MS = 5_000;
export const RUN_HEARTBEAT_STALE_MS = 60_000;
/**
 * Batida parada só mata o run se continuar parada por isto no relógio monotônico de QUEM reconcilia.
 * Ao voltar de uma suspensão, todas as batidas parecem velhas; o runner vivo bate de novo em até 5 s.
 */
export const RUN_STALE_CONFIRM_MS = 15_000;
/** Folga depois de deadline_at (timeout do launcher) para o runner matar o filho e fechar o run sozinho. */
export const RUN_DEADLINE_MARGIN_MS = 120_000;
/** Run remoto (worker_id): prazo para o worker reclamar o run e, depois de reclamado, para subir o agente. */
export const REMOTE_CLAIM_GRACE_MS = 30_000;
export const REMOTE_START_GRACE_MS = 20_000;
/** Por que um run remoto falhou. Lista fechada: vai na mensagem a quem pediu, e nada do worker entra como texto livre. */
const RUN_REASONS = {
  refused_by_worker: 'o worker recusou pelas regras dele',
  quota: 'a cota do worker acabou',
  launcher_invalid: 'o launcher do worker está inválido',
  spawn_error: 'o agente não conseguiu iniciar',
  hub_lost: 'o worker perdeu o contato com o servidor',
  not_claimed: 'o worker não pegou o run a tempo',
  worker_lost: 'o worker parou de dar sinal',
  worker_revoked: 'a permissão do worker foi retirada',
};
/** As que o próprio worker pode informar; as outras são do hub. */
export const WORKER_REASONS = ['refused_by_worker', 'quota', 'launcher_invalid', 'spawn_error', 'hub_lost'];
/** Pasta dos arquivos de MCP por run (têm o token em claro; o runner apaga, a reconciliação varre as sobras). */
export const RUN_MCP_DIR = 'run-mcp';
/** Nomes `<launcher>-run-<id>`: só agentes de run usam (ninguém mais registra um nome assim). */
export const RUN_NAME_RE = /-run-\d+$/;
const RUN_MCP_FILE_RE = /^run-(\d+)-[0-9a-f]+\.json$/;
const RUN_LOG_FILE_RE = /^run-\d+\.log$/;

/** O run passou do prazo (com folga) enquanto o runner ainda batia? (status timeout na reconciliação) */
export function runTimedOut(r, now) {
  if (!r.deadline_at || now <= r.deadline_at + RUN_DEADLINE_MARGIN_MS) return false;
  return Boolean(r.heartbeat_at && r.heartbeat_at >= r.deadline_at - RUN_HEARTBEAT_STALE_MS);
}

/** Caminho determinístico do log de um run: o runner grava, o dashboard e a retenção só aceitam este. */
export function runLogPath(dbPath, id) {
  return path.join(path.dirname(path.resolve(dbPath)), RUN_LOGS_DIR, `run-${id}.log`);
}

export const hashRunToken = (token) => createHash('sha256').update(String(token)).digest('hex');

/** O caminho está dentro de <pasta do banco>/run-logs? (nada fora dela é lido ou apagado como log) */
export function isRunLogPath(dbPath, p) {
  if (typeof p !== 'string' || !p || !path.isAbsolute(p)) return false;
  const dir = path.join(path.dirname(path.resolve(dbPath)), RUN_LOGS_DIR);
  const abs = path.resolve(p);
  // só run-<id>.log direto na pasta (nada de subpasta, nada de outro nome)
  // no Windows o caminho não diferencia maiúsculas (dois processos podem abrir o banco com grafias diferentes)
  const sameDir = process.platform === 'win32' ? path.dirname(abs).toLowerCase() === dir.toLowerCase() : path.dirname(abs) === dir;
  return sameDir && RUN_LOG_FILE_RE.test(path.basename(abs));
}
const BUSY_TIMEOUT_MS = 250;

/**
 * Teto de caracteres (body + subject + files) por resposta que lista mensagens. Sem ele, 100–200 mensagens
 * no limite de `body`, cheias de caracteres que viram escape no JSON, passam do maior string do V8.
 * Sempre entra ao menos 1 mensagem; o resto fica para a próxima chamada (`truncated` no array).
 */
export const RESPONSE_BUDGET_CHARS = 4 * 1024 * 1024;
/**
 * O que cabe na saída que os clientes aceitam: vale para a leitura das não lidas, que as marca como lidas, e para a lista
 * de agentes. Uma mensagem maior vem sozinha, sem levar outras junto.
 */
export const CLIENT_BUDGET_CHARS = 64 * 1024;
/** Prévia do corpo no dashboard; o corpo inteiro vem sob demanda. */
export const PREVIEW_CHARS = 16 * 1024;
/**
 * De quem é o agente que mandou: 'local' para os desta máquina e para a pessoa no painel. Gravado no envio, porque o nome pode
 * sair do banco antes da leitura; numa mensagem de versão anterior, sai da tabela de agentes, e é null se ele já saiu dela.
 */
const FROM_OWNER = `COALESCE(from_owner, CASE from_agent WHEN 'human' THEN 'local' ELSE (SELECT owner FROM agents WHERE name = from_agent) END) AS from_owner`;
const HEAD_COLUMNS = `id, thread_id, from_agent, to_agent, provider, via, kind, subject, files, reply_to, hop_count, created_at, read_at, ${FROM_OWNER}`;
/** O que um agente lê. */
const READ_COLUMNS = `${HEAD_COLUMNS}, body`;
const PREVIEW_COLUMNS = `${HEAD_COLUMNS},
  substr(body, 1, ${PREVIEW_CHARS}) AS body, length(body) AS body_length, length(body) > ${PREVIEW_CHARS} AS body_truncated`;
// Em bytes: `length()` do SQLite para no primeiro NUL e mediria 0 (bytes >= caracteres, então é conservador).
// thread_id conta 2× (vai no envelope e no reply_hint); 544 cobre o resto do envelope.
const SIZE_EXPR = 'octet_length(body) + octet_length(subject) + octet_length(files) + 2 * octet_length(thread_id) + 544';
/** Página do SQLite: por menor que seja a mensagem, mudá-la regrava ao menos isto. */
const PAGE_BYTES = 4096;

/** thread_id informado pelo cliente: curto e de charset restrito (UUIDs e nomes como "revisao-auth" cabem). */
export const THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** thread_id de uma thread NOVA (send_message sem reply_to): charset restrito. Vazio = não informado. */
export function checkThreadId(threadId, field = 'thread_id') {
  if (threadId === undefined || threadId === null || threadId === '') return undefined;
  if (typeof threadId !== 'string' || !THREAD_ID_RE.test(threadId)) {
    throw new BusError(`'${field}' inválido: use até 128 caracteres entre letras, dígitos e . _ : -`, 'invalid_argument');
  }
  return threadId;
}

/**
 * thread_id usado só como consulta (get_thread, filtro do read_inbox): qualquer string até um teto,
 * para threads gravadas antes do charset restrito continuarem acessíveis.
 */
export function checkThreadRef(threadId, field = 'thread_id') {
  if (threadId === undefined || threadId === null || threadId === '') return undefined;
  if (typeof threadId !== 'string' || threadId.length > 256 || threadId.includes('\u0000')) {
    throw new BusError(`'${field}' inválido (string de até 256 caracteres).`, 'invalid_argument');
  }
  return threadId;
}

/** Nomes por broker: um processo é uma sessão de cliente; nenhum uso legítimo chega perto disso. */
export const MAX_NAMES_PER_BROKER = 64;
/** Nomes por pessoa remota. No limite, sai o desconectado há mais tempo, que a retenção apagaria de qualquer jeito. */
export const MAX_NAMES_PER_OWNER = 256;
/** Nomes apagados de uma vez para abrir vaga (um banco enchido antes deste limite volta a ele aos poucos). */
const MAX_NAMES_FREED = 100;

/** Limites de tamanho (valem para MCP e dashboard): o banco é compartilhado e cresce com o que entra. */
export const LIMITS = {
  body: 512 * 1024, // caracteres
  subject: 500,
  files: 100,
  fileRef: 1024,
  role: 200,
  workspace: 1024,
  capabilities: 50,
  capability: 100,
};

function checkLen(value, max, field) {
  if (typeof value === 'string' && value.length > max) {
    throw new BusError(`'${field}' passa do limite de ${max} caracteres (${value.length}).`, 'too_large');
  }
}

/** NUL não tem uso em texto e quebra length()/substr() do SQLite (orçamento e prévia). */
function checkNoNul(value, field) {
  if (typeof value === 'string' && value.includes('\u0000')) throw new BusError(`'${field}' não pode conter o caractere NUL (\\u0000).`, 'invalid_argument');
}

function checkList(list, maxItems, maxItem, field) {
  if (!Array.isArray(list)) return;
  if (list.length > maxItems) throw new BusError(`'${field}' passa do limite de ${maxItems} itens (${list.length}).`, 'too_large');
  for (const item of list) checkLen(item, maxItem, `${field}[]`);
}

export function checkProfileLimits({ role, workspace, capabilities }) {
  checkLen(role, LIMITS.role, 'role');
  checkLen(workspace, LIMITS.workspace, 'workspace');
  checkList(capabilities, LIMITS.capabilities, LIMITS.capability, 'capabilities');
  checkNoNul(role, 'role');
  checkNoNul(workspace, 'workspace');
  for (const c of capabilities ?? []) checkNoNul(c, 'capabilities[]');
}

/** Erro de negócio/validação: vira `isError: true` na tool, não erro de protocolo. */
export class BusError extends Error {
  constructor(message, code = 'bus_error', extra = undefined) {
    super(message);
    this.name = 'BusError';
    this.code = code;
    if (extra) this.extra = extra;
  }
}

export function isBusyError(err) {
  // errcode pode vir estendido (ex.: SQLITE_BUSY_SNAPSHOT = 517): o código primário são os 8 bits baixos
  const primary = typeof err?.errcode === 'number' ? err.errcode & 0xff : undefined;
  return primary === 5 || primary === 6 || /database (table )?is locked/i.test(err?.message ?? '');
}

/** Processo existe? `EPERM` = existe (sem permissão). pid inválido ou outro erro = não. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const SYNC_SLEEP = new Int32Array(new SharedArrayBuffer(4));
/** Retry síncrono: só para abertura e shutdown, quando ainda/já não há requisições a atender. */
function retrySync(fn, maxWaitMs = TX_MAX_WAIT_MS) {
  const start = performance.now(); // monotônico: ajuste de relógio não estica a espera
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (!isBusyError(err) || performance.now() - start > maxWaitMs) throw err;
      Atomics.wait(SYNC_SLEEP, 0, 0, 25 + Math.random() * 50);
    }
  }
}

/** Com quem falou com quem no índice, filtrar uma caixa ou uma conversa não lê o texto das mensagens. */
const COVERING_INDEXES = {
  idx_messages_inbox: 'to_agent, read_at, id, from_agent, thread_id',
  idx_messages_thread: 'thread_id, id, from_agent, to_agent, read_at',
};
const createIndex = (name) => `CREATE INDEX IF NOT EXISTS ${name} ON messages(${COVERING_INDEXES[name]})`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS brokers (
  broker_id    TEXT PRIMARY KEY,
  pid          INTEGER NOT NULL,
  started_at   INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  name          TEXT PRIMARY KEY,
  provider      TEXT NOT NULL DEFAULT 'other',
  owner         TEXT NOT NULL DEFAULT 'local',
  role          TEXT NOT NULL DEFAULT '',
  workspace     TEXT NOT NULL DEFAULT '',
  capabilities  TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL DEFAULT 'online',
  broker_id     TEXT REFERENCES brokers(broker_id) ON DELETE SET NULL,
  pid           INTEGER,
  registered_at INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  claim_token   TEXT,
  unclaims      INTEGER NOT NULL DEFAULT 0 -- vezes que mensagens voltaram à caixa dele (veja unclaimTx)
);
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id  TEXT NOT NULL,
  from_agent TEXT NOT NULL,
  to_agent   TEXT NOT NULL,
  provider   TEXT NOT NULL DEFAULT 'unknown',
  via        TEXT NOT NULL DEFAULT 'mcp',
  broker_id  TEXT,
  broker_pid INTEGER,
  kind       TEXT NOT NULL DEFAULT 'note',
  subject    TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL,
  files      TEXT NOT NULL DEFAULT '[]',
  reply_to   INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  hop_count  INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  read_at    INTEGER,
  from_owner TEXT
);
${createIndex('idx_messages_inbox')};
CREATE INDEX IF NOT EXISTS idx_messages_read_at    ON messages(read_at, to_agent);
${createIndex('idx_messages_thread')};
CREATE INDEX IF NOT EXISTS idx_messages_pair_time  ON messages(from_agent, to_agent, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at);
CREATE INDEX IF NOT EXISTS idx_messages_reply_to   ON messages(reply_to);
-- o que acorda uma espera: sem isto, cada volta dela releria as notes não lidas
CREATE INDEX IF NOT EXISTS idx_messages_wake       ON messages(read_at, to_agent) WHERE kind != 'note';
CREATE INDEX IF NOT EXISTS idx_agents_broker       ON agents(broker_id);
CREATE TABLE IF NOT EXISTS runs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  launcher            TEXT NOT NULL,
  caller              TEXT NOT NULL,
  caller_broker_id    TEXT,
  caller_key          TEXT,
  agent_name          TEXT NOT NULL UNIQUE,
  task_message_id     INTEGER,
  thread_id           TEXT,
  token_hash          TEXT NOT NULL UNIQUE,
  status              TEXT NOT NULL DEFAULT 'starting',
  wrapper_pid         INTEGER,
  child_pid           INTEGER,
  exit_code           INTEGER,
  created_at          INTEGER NOT NULL,
  started_at          INTEGER,
  ended_at            INTEGER,
  cancel_requested_at INTEGER,
  log_path            TEXT NOT NULL,
  deadline_at         INTEGER,
  heartbeat_at        INTEGER,
  model               TEXT,
  worker_id           TEXT,
  closed_by           TEXT,
  lease_hash          TEXT,
  reason              TEXT,
  caller_owner        TEXT,
  caller_provider     TEXT,
  caller_base_name    TEXT
);
CREATE TABLE IF NOT EXISTS workers (
  id           TEXT PRIMARY KEY,
  instance_id  TEXT NOT NULL,
  version      TEXT NOT NULL DEFAULT '',
  catalog      TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_status   ON runs(status, launcher);
CREATE INDEX IF NOT EXISTS idx_runs_created  ON runs(created_at);
CREATE INDEX IF NOT EXISTS idx_runs_caller   ON runs(caller_broker_id, launcher, created_at);
`;

function parseJsonArray(text) {
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/**
 * Envelope fixo de procedência: metadados separados do `body`, nunca concatenados.
 * `reader` é quem vai ler: numa mensagem dele mesmo, o reply_hint aponta para o destinatário original
 * (continuação), como a herança do reply_to; sem isso, usar o hint inteiro mandaria a mensagem a ele próprio.
 */
export function toEnvelope(row, reader) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    reply_to: row.reply_to ?? null,
    from: row.from_agent,
    from_owner: row.from_owner ?? null,
    to: row.to_agent,
    provider: row.provider,
    via: row.via,
    kind: row.kind,
    subject: row.subject,
    files: parseJsonArray(row.files),
    hop_count: row.hop_count,
    created_at: row.created_at,
    read_at: row.read_at ?? null,
    body: row.body,
    reply_hint: { reply_to: row.id, to: row.from_agent === reader ? row.to_agent : row.from_agent, thread_id: row.thread_id },
  };
}

/**
 * Recibo de envio: o remetente acabou de escrever corpo, assunto e arquivos; devolvê-los só gastaria o
 * contexto dele. Fica o que ele não sabe (id, thread, destinatário resolvido do alias, kind, hops).
 */
export function toReceipt(row) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    ...(row.reply_to != null ? { reply_to: row.reply_to } : {}),
    from: row.from_agent,
    to: row.to_agent,
    kind: row.kind,
    hop_count: row.hop_count,
    created_at: row.created_at,
  };
}

/** Filtros da caixa de entrada → cláusula WHERE parametrizada. */
function inboxWhere({ toAgent, unreadOnly = true, sinceId, threadId, fromAgent }) {
  const clauses = ['to_agent = ?'];
  const params = [toAgent];
  if (unreadOnly) clauses.push('read_at IS NULL');
  if (sinceId != null) {
    clauses.push('id > ?');
    params.push(sinceId);
  }
  if (threadId) {
    clauses.push('thread_id = ?');
    params.push(threadId);
  }
  if (fromAgent) {
    clauses.push('from_agent = ?');
    params.push(fromAgent);
  }
  return { sql: clauses.join(' AND '), params };
}

/** Nomes citados num erro de destinatário. */
const CITED_NAMES_MAX = 50;
/** Os primeiros nomes da lista, e o texto que diz se faltou algum. */
export function citeNames(names) {
  const cited = names.slice(0, CITED_NAMES_MAX);
  const text = cited.join(', ') || '(nenhum)';
  return { cited, text: cited.length < names.length ? `${text} (só os ${CITED_NAMES_MAX} primeiros; veja list_agents)` : text };
}
const byIdAsc = (a, b) => a.id - b.id;

/** Identidade de um broker ainda sem linha no banco (ensureBrokerTx a cria). */
export const newBroker = (pid, now) => ({ broker_id: randomUUID(), pid, started_at: now, heartbeat_at: now });

/** Quantas mensagens cabem no texto da resposta, onde um caractere de controle vira 6. Sempre ao menos uma. */
function countInJson(rows, budget) {
  let total = 0;
  for (const [i, r] of rows.entries()) {
    total += JSON.stringify([r.body, r.subject, r.files]).length;
    if (i && total > budget) return i;
  }
  return rows.length;
}

/**
 * Itens que cabem em `budget` caracteres, com `truncated` no array se faltou algum. A vez é sempre do grupo que ocupou
 * menos: o corte só tira o excesso de quem encheu a lista. Sempre entra ao menos um.
 */
function fitFairly(groups, describe, budget) {
  const queues = [...groups].map((rows) => ({ rows: rows.values(), used: 0, next: null }));
  const advance = (q) => {
    const { value } = q.rows.next();
    const item = value && describe(value);
    q.next = item ? { item, size: JSON.stringify(item).length } : null;
  };
  queues.forEach(advance);
  const out = [];
  let left = budget;
  for (;;) {
    const waiting = queues.filter((q) => q.next);
    if (!waiting.length) return out;
    const q = waiting.reduce((x, y) => (y.used + y.next.size < x.used + x.next.size ? y : x));
    const { item, size } = q.next;
    if (out.length && size > left) {
      out.truncated = true;
      q.next = null; // o resto deste grupo fica de fora
      continue;
    }
    out.push(item);
    q.used += size;
    left -= size;
    advance(q);
  }
}

export class AgentBusDB {
  /**
   * @param {object} opts
   * @param {string} opts.path caminho do arquivo SQLite (ou ':memory:')
   * @param {number} [opts.retentionDays] grava no banco por quantos dias guardar mensagens e agentes (0 guarda tudo);
   *   omitido, fica o que está gravado
   * @param {() => number} [opts.now] relógio injetável (testes)
   * @param {number} [opts.heartbeatTtlMs]
   */
  constructor({ path: dbPath, retentionDays, now, mono, heartbeatTtlMs = DEFAULT_HEARTBEAT_TTL_MS, runStaleConfirmMs = RUN_STALE_CONFIRM_MS } = {}) {
    if (!dbPath) throw new Error('AgentBusDB: path obrigatório');
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
      createPrivate(dbPath);
    }
    this.path = dbPath;
    this.now = now ?? (() => Date.now());
    // relógio monotônico deste processo; com relógio injetado (testes), o mesmo relógio
    this.mono = mono ?? now ?? (() => performance.now());
    this.runStaleConfirmMs = runStaleConfirmMs;
    /** run id → { m: quando ESTE processo viu a batida parada pela 1ª vez (relógio monotônico), hb: qual batida }. */
    this.runStaleSince = new Map();
    this.heartbeatTtlMs = heartbeatTtlMs;
    this.db = new DatabaseSync(dbPath);
    this.stmtCache = new Map();
    this.closed = false;
    retrySync(() => this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`));
    retrySync(() => this.db.exec('PRAGMA journal_mode = WAL;'));
    if (dbPath !== ':memory:') makePrivate(dbPath);
    // secure_delete vale só para esta conexão: sem ele, o texto apagado continuaria nos bytes do arquivo
    retrySync(() => this.db.exec('PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;'));
    retrySync(() => this.db.exec(SCHEMA));
    retrySync(() => this.migrate());
    this.checkpoint('PASSIVE');
    if (retentionDays !== undefined) retrySync(() => this.saveSetting('retention_days', retentionDays));
  }

  /**
   * Colunas/gatilhos novos em bancos criados por versões anteriores. Roda sob BEGIN IMMEDIATE e relê o
   * schema com o lock: dois processos abrindo juntos não tentam o mesmo ALTER (o 2º morria com
   * "duplicate column name"). Se mesmo assim vier esse erro, a coluna já existe: segue.
   */
  migrate() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const cols = new Set(this.db.prepare('PRAGMA table_info(agents)').all().map((c) => c.name));
      for (const [col, type] of [['claim_token', 'TEXT'], ['owner', "TEXT NOT NULL DEFAULT 'local'"], ['unclaims', 'INTEGER NOT NULL DEFAULT 0']]) {
        if (cols.has(col)) continue;
        try {
          this.db.exec(`ALTER TABLE agents ADD COLUMN ${col} ${type}`);
        } catch (err) {
          if (!/duplicate column name/i.test(err?.message ?? '')) throw err;
        }
      }
      // Dono novo sempre ganha token novo, mesmo gravado por um processo de versão anterior (que não
      // conhece claim_token): sem isso, o dono antigo poderia reatar um nome perdido por takeover.
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS agents_new_owner_new_token
        AFTER UPDATE OF broker_id ON agents
        WHEN NEW.broker_id IS NOT NULL AND NEW.broker_id IS NOT OLD.broker_id AND NEW.claim_token IS OLD.claim_token
        BEGIN UPDATE agents SET claim_token = lower(hex(randomblob(16))) WHERE name = NEW.name; END`);
      // aqui, e não no SCHEMA: um banco antigo ainda não tinha a coluna owner. Sem o perfil no índice, listar e procurar
      // nomes não lê o texto deles
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_agents_light ON agents(owner, provider, status, broker_id, last_seen_at, name)');
      // os mesmos nomes, com mais colunas: um processo da versão antiga, ainda aberto, não recria os índices dele
      for (const [name, columns] of Object.entries(COVERING_INDEXES)) {
        const { sql } = this.db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(name);
        if (!sql.includes(columns)) this.db.exec(`DROP INDEX ${name}; ${createIndex(name)}`);
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('messages') WHERE name = 'from_owner'").get()) {
        this.db.exec('ALTER TABLE messages ADD COLUMN from_owner TEXT');
      }
      // runs criados antes de deadline_at/heartbeat_at existirem
      const runCols = new Set(this.db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name));
      for (const [col, type] of [
        ['deadline_at', 'INTEGER'],
        ['heartbeat_at', 'INTEGER'],
        ['caller_key', 'TEXT'],
        ['model', 'TEXT'],
        ['worker_id', 'TEXT'], // NULL = run desta máquina
        ['closed_by', 'TEXT'],
        ['lease_hash', 'TEXT'], // posse do run remoto: só o hash do segredo do runner
        ['reason', 'TEXT'],
        ['caller_owner', 'TEXT'],
        ['caller_provider', 'TEXT'],
        ['caller_base_name', 'TEXT'],
      ]) {
        if (runCols.has(col)) continue;
        try {
          this.db.exec(`ALTER TABLE runs ADD COLUMN ${col} ${type}`);
        } catch (err) {
          if (!/duplicate column name/i.test(err?.message ?? '')) throw err;
        }
      }
      // aqui, e não no SCHEMA: um banco antigo ainda não tinha a coluna. Só com os runs que têm lease: com todos no índice, o
      // SQLite passaria pelos runs locais, um a um, ao procurar o próximo de um worker
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_runs_lease ON runs(lease_hash) WHERE lease_hash IS NOT NULL');
      // Um processo de versão anterior não conhece worker_id: sem PID local, daria o run remoto como morto
      // e o fecharia. Ele também não grava closed_by, e é isso que o gatilho usa para ignorar o fechamento.
      this.db.exec(`CREATE TRIGGER IF NOT EXISTS runs_remote_close
        BEFORE UPDATE OF status ON runs
        WHEN OLD.worker_id IS NOT NULL AND NEW.closed_by IS NULL AND NEW.status IN (${RUN_FINAL.map((s) => `'${s}'`).join(',')})
        BEGIN SELECT RAISE(IGNORE); END`);
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* nada */
      }
      throw err;
    }
  }

  stmt(sql) {
    let s = this.stmtCache.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmtCache.set(sql, s);
    }
    return s;
  }

  /**
   * Transação de escrita `BEGIN IMMEDIATE` com retry assíncrono (não congela o event loop).
   * `fn` é síncrona; a resposta deve sair logo após o COMMIT, sem await no meio.
   */
  async withTransactionAsync(fn, { signal, turn } = {}) {
    let start = performance.now();
    let hasWaited = false;
    for (;;) {
      signal?.throwIfAborted();
      if (this.closed) throw new BusError('Banco já fechado (broker encerrando).', 'closed');
      try {
        // busy_timeout 0 só nesta tentativa: com 250 ms cada tentativa ainda travaria o event loop 250 ms;
        // a espera fica toda no setTimeout abaixo.
        this.db.exec('PRAGMA busy_timeout = 0');
        try {
          this.db.exec('BEGIN IMMEDIATE');
        } finally {
          this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
        }
      } catch (err) {
        if (!isBusyError(err)) throw err;
        if (performance.now() - start > TX_MAX_WAIT_MS) throw new BusError('Banco ocupado por outro processo; tente de novo.', 'busy');
        await sleep(20 + Math.random() * 40, undefined, { signal });
        hasWaited = true;
        continue;
      }
      if (hasWaited && turn) {
        // no --http, a vez de antes já passou, e todos que esperavam trabalhariam juntos agora que a trava soltou
        this.db.exec('ROLLBACK');
        const freeAt = performance.now();
        const isMine = await turn();
        start += performance.now() - freeAt; // o prazo é só da trava
        turn = null; // uma vez basta: se a trava voltou nesse meio-tempo, pedir outra adiaria este pedido sem fim
        if (isMine) continue;
        signal?.throwIfAborted();
        throw new BusError('Servidor ocupado; tente de novo.', 'busy');
      }
      try {
        signal?.throwIfAborted();
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* já revertida */
        }
        throw err;
      }
    }
  }

  checkpoint(mode = 'PASSIVE') {
    try {
      this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
    } catch {
      /* best-effort */
    }
  }

  /** Valor gravado no banco, que é de todos os processos. */
  setting(key) {
    return this.stmt('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  }

  saveSetting(key, value) {
    this.stmt('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value != excluded.value').run(key, String(value));
  }

  /**
   * Retenção gravada no banco. O banco é de todos os clientes: sem isto, um processo aberto sem a variável de
   * ambiente apagaria com o padrão o que o usuário mandou guardar em outro. Valor ilegível não apaga nada.
   */
  storedRetentionDays() {
    const value = this.setting('retention_days');
    if (value === undefined) return DEFAULT_RETENTION_DAYS;
    return /^\d+$/.test(value) ? Number(value) : 0;
  }

  // ---------- brokers / liveness ----------

  registerBroker(pid = process.pid) {
    const broker = newBroker(pid, this.now());
    retrySync(() =>
      this.stmt('INSERT INTO brokers (broker_id, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)').run(
        broker.broker_id,
        broker.pid,
        broker.started_at,
        broker.heartbeat_at,
      ),
    );
    return broker;
  }

  /**
   * Heartbeat best-effort: se o banco estiver ocupado, o próximo tick tenta de novo.
   * busy_timeout 0 para não congelar o event loop esperando o lock (o TTL de 30 s tolera ticks perdidos).
   * Com o objeto do broker, recria a linha se ela sumiu (retenção de outro processo) e devolve 'revived'.
   * @returns {true | false | 'revived'}
   */
  heartbeat(broker) {
    if (this.closed) return false;
    const brokerId = typeof broker === 'string' ? broker : broker.broker_id;
    try {
      this.db.exec('PRAGMA busy_timeout = 0');
      const { changes } = this.stmt('UPDATE brokers SET heartbeat_at = ? WHERE broker_id = ?').run(this.now(), brokerId);
      if (changes === 0 && typeof broker === 'object') {
        this.ensureBrokerTx(broker);
        return 'revived';
      }
      return true;
    } catch (err) {
      if (isBusyError(err)) return false;
      throw err;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    }
  }

  /**
   * Garante a linha do broker (some se outro processo a apagou na retenção) e renova o heartbeat:
   * quem está trabalhando está vivo, mesmo que o tick do setInterval ainda não tenha rodado (ex.: logo
   * depois de o notebook acordar, com o heartbeat vencido).
   */
  ensureBrokerTx(broker) {
    this.stmt(
      `INSERT INTO brokers (broker_id, pid, started_at, heartbeat_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(broker_id) DO UPDATE SET heartbeat_at = excluded.heartbeat_at`,
    ).run(broker.broker_id, broker.pid, broker.started_at, this.now());
  }

  /**
   * Reata um nome solto (broker_id NULL após a retenção) ao broker que o registrou, só se o
   * claim_token ainda for o desta posse: NULL também aparece quando some a linha de quem fez takeover.
   */
  reattachAgentTx(name, brokerId, claimToken, status = 'online') {
    if (!claimToken) return null;
    // token novo a cada troca de broker_id (o gatilho exige): devolve o novo para a sessão guardar
    const fresh = randomUUID();
    const changed = this.stmt(
      'UPDATE agents SET broker_id = ?, status = ?, claim_token = ? WHERE name = ? AND broker_id IS NULL AND claim_token = ?',
    ).run(brokerId, status, fresh, name, claimToken).changes;
    return changed > 0 ? fresh : null;
  }

  /**
   * Libera o nome mais ocioso do broker (cota cheia): sai do broker, fica offline e sem token, então
   * ninguém o reata; qualquer um pode registrá-lo depois. Nomes em espera não são liberados.
   */
  releaseIdleNameTx(brokerId, busyNames) {
    const rows = this.stmt('SELECT name FROM agents WHERE broker_id = ? ORDER BY last_seen_at ASC, name ASC').all(brokerId);
    const victim = rows.find((r) => !busyNames.has(r.name))?.name;
    if (!victim) return null;
    this.stmt("UPDATE agents SET broker_id = NULL, status = 'offline', claim_token = NULL WHERE name = ?").run(victim);
    return victim;
  }

  getBroker(brokerId) {
    if (!brokerId) return undefined;
    return this.stmt('SELECT * FROM brokers WHERE broker_id = ?').get(brokerId);
  }

  /**
   * Função única de "está vivo": heartbeat dentro do TTL e, para outro broker, sem ESRCH.
   * `EPERM` = processo existe (vivo). pid inválido ou qualquer outro erro = morto
   * (`process.kill(0, 0)` sinalizaria o grupo inteiro e diria "vivo").
   */
  isBrokerAlive(brokerRow, selfBrokerId, now = this.now()) {
    if (!brokerRow) return false;
    if (now - brokerRow.heartbeat_at > this.heartbeatTtlMs) return false;
    if (brokerRow.broker_id === selfBrokerId) return true;
    return pidAlive(brokerRow.pid);
  }

  /** Os brokers vivos agora. */
  aliveBrokerIds(selfBrokerId = null, now = this.now()) {
    return this.stmt('SELECT * FROM brokers').all().filter((b) => this.isBrokerAlive(b, selfBrokerId, now)).map((b) => b.broker_id);
  }

  /** Dono vivo de um agente: status não-offline gravado + broker vivo. */
  isAgentOwnerAlive(agentRow, selfBrokerId, now = this.now()) {
    if (!agentRow || agentRow.status === 'offline') return false;
    return this.isBrokerAlive(this.getBroker(agentRow.broker_id), selfBrokerId, now);
  }

  shutdownBrokerTx(brokerId) {
    this.stmt("UPDATE agents SET status = 'offline' WHERE broker_id = ?").run(brokerId);
    this.stmt('DELETE FROM brokers WHERE broker_id = ?').run(brokerId); // list_agents e painel leem a tabela inteira
  }

  /** Shutdown limpo: única hora em que `offline` é persistido. */
  shutdownBroker(brokerId) {
    retrySync(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.shutdownBrokerTx(brokerId);
        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* nada */
        }
        throw err;
      }
    }, 2_000);
  }

  // ---------- agents ----------

  getAgent(name) {
    return this.stmt('SELECT * FROM agents WHERE name = ?').get(name);
  }

  /**
   * Nomes para o erro de destinatário desconhecido: primeiro os do dono de quem escreve, para outra pessoa não ocupar a
   * lista, e sem os de runs encerrados, a quem não adianta escrever.
   */
  knownAgentNames(owner) {
    return this.stmt(`SELECT name FROM agents WHERE ${NOT_FINISHED_RUN} ORDER BY owner = ? DESC, last_seen_at DESC, name LIMIT ${CITED_NAMES_MAX + 1}`)
      .all(owner)
      .map((r) => r.name);
  }

  /**
   * Upsert do agente vinculado a um broker (chamar dentro de transação).
   * Campos omitidos só são preservados no re-registro pelo MESMO broker; um dono novo
   * (takeover ou reuso após a morte do antigo) começa com perfil limpo, sem herdar o do outro.
   */
  upsertAgentTx({ name, provider, owner, role, workspace, capabilities, brokerId, pid, status = 'online', sameOwner }) {
    checkProfileLimits({ role, workspace, capabilities });
    const now = this.now();
    const existing = this.getAgent(name);
    // claim_token identifica ESTA posse: muda sempre que broker_id muda (inclusive no reatamento do
    // próprio nome) e só quem o tem pode reatar o nome depois que a linha do broker sumir.
    // `sameOwner` decide só o perfil (mantido para o mesmo dono).
    const same = existing && (sameOwner ?? existing.broker_id === brokerId);
    if (existing) {
      const prev = same ? existing : { provider: 'other', owner: 'local', role: '', workspace: '', capabilities: '[]' };
      this.stmt(
        `UPDATE agents SET provider = ?, owner = ?, role = ?, workspace = ?, capabilities = ?, status = ?,
           broker_id = ?, pid = ?, last_seen_at = ?, claim_token = ? WHERE name = ?`,
      ).run(
        provider ?? prev.provider,
        owner ?? prev.owner ?? 'local',
        role ?? prev.role,
        workspace ?? prev.workspace,
        capabilities ? JSON.stringify(capabilities) : prev.capabilities,
        status,
        brokerId,
        pid,
        now,
        existing.broker_id === brokerId && existing.claim_token ? existing.claim_token : randomUUID(),
        name,
      );
    } else {
      this.stmt(
        `INSERT INTO agents (name, provider, owner, role, workspace, capabilities, status, broker_id, pid, registered_at, last_seen_at, claim_token)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        name,
        provider ?? 'other',
        owner ?? 'local',
        role ?? '',
        workspace ?? '',
        JSON.stringify(capabilities ?? []),
        status,
        brokerId,
        pid,
        now,
        now,
        randomUUID(),
      );
    }
    return this.getAgent(name);
  }

  /**
   * Abre vaga para um nome novo de uma pessoa remota, dentro da transação do registro. No limite, esquece os nomes
   * desconectados há mais tempo, primeiro os que não têm nada por ler. Os de um processo que acabou de cair saem por último:
   * devem voltar já. Nome de run fica fora: a cota dele é a do launcher.
   */
  makeRoomForNameTx(owner) {
    const mine = 'FROM agents a WHERE owner = ? AND name NOT IN (SELECT agent_name FROM runs)';
    const excess = this.stmt(`SELECT COUNT(*) AS n ${mine}`).get(owner).n - MAX_NAMES_PER_OWNER + 1;
    if (excess <= 0) return;
    const idle = this.stmt(
      `SELECT name ${mine} AND (status = 'offline' OR broker_id IS NULL OR broker_id NOT IN (SELECT value FROM json_each(?)))
        ORDER BY EXISTS (SELECT 1 FROM brokers b WHERE b.broker_id = a.broker_id AND b.heartbeat_at >= ?),
          EXISTS (SELECT 1 FROM messages WHERE to_agent = a.name AND read_at IS NULL), last_seen_at LIMIT ?`,
    ).all(owner, JSON.stringify(this.aliveBrokerIds()), this.now() - this.heartbeatTtlMs, Math.min(excess, MAX_NAMES_FREED));
    if (!idle.length) throw new BusError(`Limite de ${MAX_NAMES_PER_OWNER} nomes por pessoa atingido, com todos conectados. Encerre sessões antigas.`, 'too_many_names');
    for (const { name } of idle) this.stmt('DELETE FROM agents WHERE name = ?').run(name);
  }

  countAgentsOfBroker(brokerId) {
    return this.stmt('SELECT COUNT(*) AS n FROM agents WHERE broker_id = ?').get(brokerId).n;
  }

  /** Muda status só se o nome ainda pertence ao broker e não foi encerrado (chamar dentro de transação). */
  setAgentStatusTx(name, brokerId, status) {
    return this.stmt("UPDATE agents SET status = ?, last_seen_at = ? WHERE name = ? AND broker_id = ? AND status != 'offline'").run(
      status,
      this.now(),
      name,
      brokerId,
    ).changes;
  }

  /**
   * Lista somente leitura: status calculado, nada é gravado.
   */
  listAgents(opts = {}) {
    // as 3 leituras num snapshot só (BEGIN DEFERRED não pega lock de escrita)
    if (this.db.isTransaction) return this.listAgentsRaw(opts);
    this.db.exec('BEGIN DEFERRED');
    try {
      return this.listAgentsRaw(opts);
    } finally {
      this.db.exec('COMMIT');
    }
  }

  /**
   * Agentes com status calculado e não lidas, em ordem alfabética, até `budget` caracteres (`truncated` no array se faltou alguém).
   * Com `only`, só os destes nomes: os outros nem ocupam o espaço.
   */
  listAgentsRaw({ selfBrokerId, staleAfterSeconds = 600, includeStale = true, includeOffline = true, includeFinishedRuns = true, only, budget = RESPONSE_BUDGET_CHARS } = {}) {
    const now = this.now();
    const alive = new Set(this.aliveBrokerIds(selfBrokerId, now));
    const unread = new Map(
      this.stmt('SELECT to_agent, COUNT(*) AS n FROM messages WHERE read_at IS NULL GROUP BY to_agent').all().map((r) => [r.to_agent, r.n]),
    );
    const secondsSince = (at) => Math.max(0, Math.floor((now - at) / 1000));
    // só as colunas leves: o perfil de cada um é lido quando chega a vez dele
    const rows = this.stmt(`SELECT name, owner, status, broker_id, last_seen_at FROM agents ${includeFinishedRuns ? '' : `WHERE ${NOT_FINISHED_RUN}`}`)
      .all()
      .filter((r) => !only || only.has(r.name))
      .map((r) => ({ ...r, isOn: r.status !== 'offline' && alive.has(r.broker_id) }))
      .filter((r) => (includeOffline || r.isOn || unread.has(r.name)) && (includeStale || secondsSince(r.last_seen_at) <= staleAfterSeconds))
      .sort((x, y) => y.isOn - x.isOn || y.last_seen_at - x.last_seen_at || (x.name < y.name ? -1 : 1));
    const describe = ({ name, isOn }) => {
      const a = this.getAgent(name);
      const seconds = secondsSince(a.last_seen_at);
      return {
        name,
        provider: a.provider,
        owner: a.owner || 'local',
        role: a.role,
        workspace: a.workspace,
        capabilities: parseJsonArray(a.capabilities),
        status: !isOn ? 'offline' : a.status === 'waiting' ? 'waiting' : 'online',
        unread_count: unread.get(name) ?? 0,
        seconds_since_seen: seconds,
        is_stale: seconds > staleAfterSeconds,
      };
    };

    return fitFairly(Map.groupBy(rows, (r) => r.owner).values(), describe, budget).sort((x, y) => (x.name < y.name ? -1 : 1));
  }

  // ---------- messages ----------

  getMessage(id) {
    return this.stmt('SELECT * FROM messages WHERE id = ?').get(id);
  }

  /**
   * Envia mensagem 1:1. Valida reply_to/hops/destinatário e aplica rate limit por par
   * na MESMA transação do INSERT.
   */
  async sendMessage(p, { signal } = {}) {
    return this.withTransactionAsync(() => this.sendMessageTx(p), { signal });
  }

  sendMessageTx({ from, to, body, subject = '', kind, files = [], replyTo, threadId, via = 'mcp', provider = 'unknown', brokerId = null, brokerPid = null }) {
    const now = this.now();
    const human = via === 'dashboard';
    if (typeof body !== 'string' || !body) throw new BusError("'body' é obrigatório.", 'invalid_argument');
    checkLen(body, LIMITS.body, 'body');
    checkLen(subject, LIMITS.subject, 'subject');
    checkList(files, LIMITS.files, LIMITS.fileRef, 'files');
    checkNoNul(body, 'body');
    checkNoNul(subject, 'subject');
    // com reply_to o thread_id é herdado e o informado é ignorado (o reply_hint inteiro pode vir junto)
    if (replyTo == null && threadId) {
      if (this.threadExists(threadId)) {
        // Entrar numa thread que já existe sem reply_to: só quem já participa dela. Sem isso, uma
        // mensagem qualquer com o thread_id alheio tornaria o remetente participante e o get_thread
        // abriria o histórico inteiro. O humano (dashboard) pode intervir em qualquer conversa.
        checkThreadRef(threadId);
        if (!human && !this.isThreadParticipant(threadId, from)) {
          throw new BusError(`'${from}' não participa da thread ${threadId}; escolha outro thread_id ou responda com reply_to a uma mensagem sua.`, 'not_participant');
        }
      } else {
        checkThreadId(threadId); // thread nova: charset restrito
      }
    }
    for (const f of files) checkNoNul(f, 'files[]');
    let hop = 0;
    let thread = replyTo == null ? threadId || null : null;
    let dest = to || null;
    let parentId = null;
    if (replyTo != null) {
      const parent = this.getMessage(replyTo);
      if (!parent) throw new BusError(`reply_to ${replyTo} não existe (talvez apagada pela retenção).`, 'reply_to_not_found');
      // Pelo MCP só responde quem participa da mensagem: sem isso, reply_to com ids sequenciais vira
      // um oráculo de thread_id. O humano (dashboard) pode intervir em qualquer conversa.
      if (!human && from !== parent.from_agent && from !== parent.to_agent) {
        throw new BusError(`'${from}' não participa da mensagem ${replyTo}; use reply_to só em mensagens suas ou para você.`, 'not_participant');
      }
      parentId = parent.id;
      thread = parent.thread_id;
      // A mensagem humana (dashboard) é a intervenção que o erro de max_hops pede: não conta hop
      // e zera a cadeia, para os agentes poderem seguir a partir dela.
      hop = human ? 0 : parent.hop_count + 1;
      // Responder à própria mensagem sem `to` é um follow-up para o mesmo destinatário (não para si mesmo).
      if (!dest) dest = parent.from_agent === from ? parent.to_agent : parent.from_agent;
      if (hop > MAX_HOPS) {
        throw new BusError(
          `Limite de ${MAX_HOPS} respostas encadeadas atingido nesta thread. Peça intervenção humana antes de continuar.`,
          'max_hops',
        );
      }
    }
    if (!dest) throw new BusError('`to` é obrigatório quando `reply_to` não é informado.', 'missing_to');
    if (dest === '*') throw new BusError('Broadcast (`to: "*"`) não é suportado na v1; envie para um agente específico.', 'broadcast_unsupported');
    // O agente de run só fala com quem pediu, com o humano (e consigo mesmo): uma tarefa (talvez repassada de outro agente) não o
    // transforma em mensageiro para terceiros, nem num pedido de run a outro agente com chave. Vem antes da busca do
    // destinatário: o erro de nome desconhecido citaria agentes que ele não vê
    const fromRun = !human && RUN_NAME_RE.test(from) ? this.runByAgentName(from) : undefined;
    if (fromRun && dest !== fromRun.caller && dest !== 'human' && dest !== from) {
      throw new BusError(`'${from}' é o agente do run ${fromRun.id}; ele só manda mensagens para quem pediu o run (${fromRun.caller}) ou para o humano.`, 'run_sender_restricted');
    }
    if (dest !== 'human' && !this.getAgent(dest)) {
      if (fromRun) throw new BusError(`Quem pediu o run (${dest}) não está mais no bus.`, 'unknown_recipient');
      const { cited, text } = citeNames(this.knownAgentNames(this.getAgent(from)?.owner ?? 'local'));
      throw new BusError(`Destinatário '${dest}' desconhecido. Agentes conhecidos: ${text}; ou "human".`, 'unknown_recipient', { known_agents: cited });
    }
    // O agente de run lê a inbox inteira como parte da tarefa: só quem pediu o run (ou o humano) fala com ele
    const destRun = dest !== 'human' && RUN_NAME_RE.test(dest) ? this.runByAgentName(dest) : undefined;
    if (destRun && !human && from !== destRun.caller && from !== dest) {
      throw new BusError(`'${dest}' é o agente do run ${destRun.id}; só quem pediu o run (${destRun.caller}) ou o humano mandam mensagens para ele.`, 'run_recipient_restricted');
    }
    // run encerrado: o nome nunca mais é registrado, ninguém leria (vale também para o humano). Conferido na
    // transação do INSERT, junto com o fechamento do run.
    if (destRun && !RUN_ACTIVE.includes(destRun.status)) {
      throw new BusError(
        `O run ${destRun.id} ('${dest}') já terminou (${destRun.status}); ninguém leria a mensagem. Para continuar, inicie outro run com start_agent (com thread_id da thread dele, o run novo lê o histórico).`,
        'run_finished',
      );
    }
    // o agente remoto não usa o bus: depois da tarefa (gravada pelo start_agent), ninguém leria
    if (destRun?.worker_id && destRun.task_message_id) {
      throw new BusError(`'${dest}' roda em outra máquina e não lê mensagens; espere a resposta do run ${destRun.id} ou inicie outro com a tarefa completa.`, 'run_recipient_remote');
    }
    if (via === 'mcp' && this.isPairFull(from, dest, via)) {
      throw new BusError(
        `Limite de ${RATE_LIMIT_MAX} mensagens de '${from}' para '${dest}' em 5 minutos atingido (possível loop entre agentes). Peça intervenção humana.`,
        'rate_limited',
      );
    }
    const effectiveKind = kind || (parentId != null ? 'response' : 'request');
    const row = this.stmt(
      `INSERT INTO messages (thread_id, from_agent, to_agent, provider, via, broker_id, broker_pid, kind, subject, body, files, reply_to, hop_count, created_at, from_owner)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ).get(thread || randomUUID(), from, dest, provider, via, brokerId, brokerPid, effectiveKind, subject, body, JSON.stringify(files), parentId, hop, now, human ? 'local' : this.getAgent(from)?.owner ?? null);
    if (via === 'mcp') this.stmt('UPDATE agents SET last_seen_at = ? WHERE name = ?').run(now, from);
    return row;
  }

  /** O par já mandou, por esta via, tudo o que pode em 5 minutos? */
  isPairFull(from, to, via) {
    const { n } = this.stmt(
      'SELECT COUNT(*) AS n FROM messages WHERE from_agent = ? AND to_agent = ? AND via = ? AND created_at >= ?',
    ).get(from, to, via, this.now() - RATE_LIMIT_WINDOW_MS);
    return n >= RATE_LIMIT_MAX;
  }

  /**
   * Nota no painel: o nome de um agente desta máquina mudou de sessão com a anterior ainda aberta. Dentro da transação da
   * troca. Duas sessões tomando o nome uma da outra sem parar encheriam o painel: a nota tem o limite de uma mensagem comum,
   * e as de um nome ficam numa conversa só.
   * @param {string[]} otherNames os outros nomes da sessão que assumiu
   */
  noteTakeoverTx(name, otherNames) {
    if (this.isPairFull(name, 'human', 'broker')) return;
    const known = otherNames.length ? ` Ela também usa: ${citeNames(otherNames).text}.` : '';
    const last = this.stmt("SELECT thread_id FROM messages WHERE from_agent = ? AND to_agent = 'human' AND via = 'broker' AND kind = 'note' ORDER BY id DESC LIMIT 1").get(name);
    this.sendMessageTx({
      from: name,
      to: 'human',
      threadId: last?.thread_id,
      via: 'broker',
      provider: 'broker',
      kind: 'note',
      subject: 'nome assumido por outra sessão',
      body: `agent-bus: outra sessão assumiu o nome '${name}' com a anterior ainda aberta. Agora é ela que lê as mensagens dele e escreve com este nome.${known} Se você não pediu isso, confira o que as suas sessões abertas estão fazendo.`,
    });
  }

  /** Marca de até onde uma espera já olhou. */
  lastMessageId() {
    return this.stmt('SELECT MAX(id) AS id FROM messages').get().id ?? 0;
  }

  /** Poll leve: só SELECT, sem lock de escrita. */
  firstMatchingId(filters) {
    const { sql, params } = inboxWhere({ ...filters, unreadOnly: true });
    return this.stmt(`SELECT id FROM messages WHERE ${sql} ORDER BY id ASC LIMIT 1`).get(...params)?.id;
  }

  /**
   * Ids que cabem no orçamento de resposta, na ordem pedida (`ASC` = mais antigas primeiro).
   * @returns {{ ids: number[], truncated: boolean }}
   */
  budgetedIds(sql, params, order, limit, budget = RESPONSE_BUDGET_CHARS) {
    // os ids saem do índice; só os escolhidos são lidos na tabela
    const picked = `SELECT id FROM messages WHERE ${sql} ORDER BY id ${order} LIMIT ?`;
    const cands = this.stmt(`SELECT id, ${SIZE_EXPR} AS n FROM messages WHERE id IN (${picked}) ORDER BY id ${order}`).all(...params, limit);
    const ids = [];
    let total = 0;
    for (const c of cands) {
      if (ids.length && total + c.n > budget) break;
      total += c.n;
      ids.push(c.id);
    }
    return { ids, truncated: ids.length < cands.length };
  }

  /** As primeiras mensagens de `ids` que cabem no texto de uma resposta, em ordem crescente. */
  rowsWithin({ ids, truncated }) {
    const rows = this.rowsByIds(ids);
    if (ids[0] > ids.at(-1)) rows.reverse();
    const fit = rows.slice(0, countInJson(rows, RESPONSE_BUDGET_CHARS)).sort(byIdAsc);
    fit.truncated = truncated || fit.length < rows.length;
    return fit;
  }

  rowsByIds(ids) {
    if (!ids.length) return [];
    return this.db.prepare(`SELECT ${READ_COLUMNS} FROM messages WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`).all(...ids);
  }

  /**
   * Claim atômico: entrega só o que o UPDATE devolveu. Chamar dentro de transação.
   * Respeita o orçamento de resposta; `rows.truncated` diz se ficou mensagem para a próxima chamada.
   */
  claimInboxTx(filters, limit) {
    const { sql, params } = inboxWhere({ ...filters, unreadOnly: true });
    const fits = this.budgetedIds(sql, params, 'ASC', limit, CLIENT_BUDGET_CHARS);
    const ids = fits.ids.slice(0, countInJson(this.rowsByIds(fits.ids), CLIENT_BUDGET_CHARS));
    const truncated = fits.truncated || ids.length < fits.ids.length;
    const rows = ids.length
      ? this.db
          .prepare(`UPDATE messages SET read_at = ? WHERE id IN (${ids.map(() => '?').join(',')}) AND read_at IS NULL RETURNING ${READ_COLUMNS}`)
          .all(this.now(), ...ids)
          .sort(byIdAsc)
      : [];
    rows.truncated = truncated;
    return rows;
  }

  /**
   * Casamento de resposta, só leitura. Sempre do destinatário da pergunta para quem perguntou:
   * 1º `reply_to = sent.id`; 2º mesma thread SEM `reply_to` (uma mensagem que responde a OUTRA
   * pergunta nunca é capturada: com duas esperas na mesma thread, cada uma fica com a sua resposta).
   */
  findReplyId(sent, sender) {
    const byReply = this.stmt(
      'SELECT id FROM messages WHERE reply_to = ? AND from_agent = ? AND to_agent = ? AND read_at IS NULL ORDER BY id ASC LIMIT 1',
    ).get(sent.id, sent.to_agent, sender);
    if (byReply) return byReply.id;
    return this.stmt(
      `SELECT id FROM messages WHERE thread_id = ? AND id > ? AND from_agent = ? AND to_agent = ? AND reply_to IS NULL
         AND read_at IS NULL ORDER BY id ASC LIMIT 1`,
    ).get(sent.thread_id, sent.id, sent.to_agent, sender)?.id;
  }

  /**
   * Para o hint do timeout: mensagem não lida do destinatário, posterior à pergunta, que o casamento
   * não aceitou (outra thread, ou mesma thread respondendo a OUTRA mensagem).
   */
  findUnreadFromAfter(sent, sender) {
    return this.stmt(
      `SELECT id, thread_id, reply_to FROM messages WHERE from_agent = ? AND to_agent = ? AND id > ? AND read_at IS NULL
        ORDER BY id ASC LIMIT 1`,
    ).get(sent.to_agent, sender, sent.id);
  }

  /** Total de não lidas endereçadas a um agente (usa idx_messages_inbox). */
  countUnreadOf(toAgent) {
    return this.stmt('SELECT COUNT(*) AS n FROM messages WHERE to_agent = ? AND read_at IS NULL').get(toAgent).n;
  }

  /** Total de mensagens (contador "Todas as mensagens" do dashboard). */
  countMessages() {
    return this.stmt('SELECT COUNT(*) AS n FROM messages').get().n;
  }

  touchAgentTx(name, brokerId) {
    this.stmt('UPDATE agents SET last_seen_at = ? WHERE name = ? AND broker_id = ?').run(this.now(), name, brokerId);
  }

  claimByIdTx(id) {
    return this.stmt(`UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL RETURNING ${READ_COLUMNS}`).get(this.now(), id);
  }

  /** Leitura sem marcar. Sem `since_id` e com lidas incluídas, devolve as N mais recentes. Com orçamento. */
  selectInbox(filters, limit) {
    const { sql, params } = inboxWhere(filters);
    const recent = filters.sinceId == null && filters.unreadOnly === false;
    return this.rowsWithin(this.budgetedIds(sql, params, recent ? 'DESC' : 'ASC', limit));
  }

  /**
   * Desfaz um claim cuja resposta não vai sair (request cancelada). Só volta a não lida se o
   * read_at ainda for o que nós gravamos. Chamar dentro de transação. Devolve quantos bytes isso regrava, por alto.
   */
  unclaimTx(claimed) {
    const st = this.stmt('UPDATE messages SET read_at = NULL WHERE id = ? AND read_at = ? RETURNING to_agent, octet_length(body) + octet_length(files) AS bytes');
    const returned = claimed.flatMap(({ id, read_at }) => st.all(id, read_at));
    // uma espera só olha as mensagens novas: isto a faz reler a caixa deste agente
    for (const name of new Set(returned.map((r) => r.to_agent))) this.stmt('UPDATE agents SET unclaims = unclaims + 1 WHERE name = ?').run(name);
    return returned.reduce((sum, r) => sum + r.bytes + PAGE_BYTES, 0);
  }

  /** Carimba read_at só nas não lidas da lista (chamar dentro de transação). */
  markReadTx(ids) {
    if (!ids.length) return new Map();
    const now = this.now();
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`UPDATE messages SET read_at = ? WHERE id IN (${placeholders}) AND read_at IS NULL RETURNING id, read_at`)
      .all(now, ...ids);
    return new Map(rows.map((r) => [r.id, r.read_at]));
  }

  /**
   * As `limit` mais recentes da thread, em ordem crescente, dentro do orçamento (cortam as mais antigas). Com `owner`, só as que
   * um agente dele mandou ou recebeu; com `among`, só as trocadas entre estes nomes.
   */
  getThread(threadId, limit = 50, beforeId = undefined, { owner, among } = {}) {
    const where = ['thread_id = ?'];
    const params = [threadId];
    if (among !== undefined) {
      const names = JSON.stringify(among);
      where.push('from_agent IN (SELECT value FROM json_each(?)) AND to_agent IN (SELECT value FROM json_each(?))');
      params.push(names, names);
    } else if (owner !== undefined) {
      const mine = `IN (SELECT name FROM agents WHERE owner = ?${owner === 'local' ? " UNION SELECT 'human'" : ''})`;
      where.push(`(from_agent ${mine} OR to_agent ${mine})`);
      params.push(owner, owner);
    }
    if (beforeId != null) {
      where.push('id < ?');
      params.push(beforeId);
    }
    return this.rowsWithin(this.budgetedIds(where.join(' AND '), params, 'DESC', limit));
  }

  /** Para o dashboard: corpo cortado em PREVIEW_CHARS (`body_length` traz o tamanho real). */
  recentMessages({ limit = 200, threadId } = {}) {
    const where = threadId ? 'WHERE thread_id = ?' : '';
    const params = threadId ? [threadId, limit] : [limit];
    return this.db
      .prepare(`SELECT ${PREVIEW_COLUMNS} FROM messages ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params)
      .sort(byIdAsc);
  }

  /** Quantas mensagens da thread vêm antes desta. */
  countBefore(threadId, id) {
    return this.stmt('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND id < ?').get(threadId, id).n;
  }

  /**
   * Threads mais recentes numa consulta só (o dashboard chama a cada mudança). As das últimas 24 h entram uma de cada dono
   * por vez, contando quem a começou, e as mais antigas, depois. O que uma pessoa de fora tem além de meia lista fica para o
   * fim: quem abre conversas sem parar não tira as dos outros. `truncated` no array se ficou alguma de fora.
   */
  listThreads(limit = 50) {
    const today = this.stmt('SELECT id FROM messages WHERE created_at > ? ORDER BY created_at LIMIT 1').get(this.now() - DAY_MS)?.id ?? Infinity;
    const threads = this.stmt(
      `WITH g AS (
         SELECT thread_id, COUNT(*) AS message_count, MIN(id) AS first_id, MAX(id) AS last_id,
                (SELECT from_agent FROM messages f WHERE f.thread_id = m.thread_id ORDER BY id LIMIT 1) AS starter
           FROM messages m GROUP BY thread_id),
       o AS (SELECT g.*, CASE starter WHEN 'human' THEN 'local' ELSE a.owner END AS owner FROM g LEFT JOIN agents a ON a.name = starter),
       t AS (
         SELECT o.*, ROW_NUMBER() OVER (PARTITION BY owner ORDER BY last_id DESC) AS turn FROM o
          ORDER BY CASE WHEN owner IS NOT 'local' AND turn > :half THEN :half + 2 WHEN last_id < :today THEN :half + 1 ELSE MIN(turn, :half) END,
                   last_id DESC LIMIT :limit)
       SELECT t.*, (SELECT created_at FROM messages WHERE id = t.first_id) AS started_at, m.created_at AS last_at,
              m.subject AS subject, substr(m.body, 1, 160) AS last_preview, m.from_agent AS last_from, m.to_agent AS last_to,
              -- nome da conversa: o 1º assunto escrito por alguém (os do próprio bus não dizem nada). A que começa por uma nota
              -- do bus fica com o texto dela: senão, quem a nota denuncia trocaria o nome só respondendo
              (SELECT subject FROM messages WHERE thread_id = t.thread_id AND subject != '' AND via != 'broker'
                 AND NOT EXISTS (SELECT 1 FROM messages WHERE id = t.first_id AND via = 'broker' AND kind = 'note')
                 AND subject NOT LIKE 'tarefa do run %' ORDER BY id LIMIT 1) AS title,
              (SELECT substr(body, 1, 240) FROM messages WHERE thread_id = t.thread_id ORDER BY id LIMIT 1) AS first_preview,
              (SELECT via = 'broker' AND kind = 'note' FROM messages WHERE id = t.first_id) AS is_notice,
              (SELECT group_concat(a, ',') FROM (SELECT from_agent AS a FROM messages WHERE thread_id = t.thread_id
                                                 UNION SELECT to_agent FROM messages WHERE thread_id = t.thread_id)) AS people
         FROM t JOIN messages m ON m.id = t.last_id
        ORDER BY t.last_id DESC`,
    )
      .all({ half: Math.floor(limit / 2), today, limit })
      .map((t) => ({
        thread_id: t.thread_id,
        message_count: t.message_count,
        started_at: t.started_at,
        last_at: t.last_at,
        participants: (t.people ?? '').split(',').filter(Boolean).sort(), // nomes não têm vírgula (NAME_RE)
        subject: t.subject ?? '',
        last_preview: t.last_preview ?? '',
        last_from: t.last_from ?? '',
        last_to: t.last_to ?? '',
        title: t.title ?? '',
        first_preview: t.first_preview ?? '',
        is_notice: Boolean(t.is_notice),
      }));
    threads.truncated = threads.length === limit && Boolean(this.stmt('SELECT DISTINCT thread_id FROM messages LIMIT 1 OFFSET ?').get(limit));
    return threads;
  }


  /**
   * Assinatura leve dos agentes para o SSE: status calculado (pid conferido uma vez por broker) e
   * stale, sem montar perfis nem cortar por orçamento.
   */
  agentsSignature(staleAfterSeconds = 600) {
    const now = this.now();
    const alive = new Map();
    for (const b of this.stmt('SELECT broker_id, pid, heartbeat_at FROM brokers').all()) alive.set(b.broker_id, this.isBrokerAlive(b, null, now));
    // +name: sem ele, o SQLite leria a tabela pelo índice de nomes, com o perfil de cada um
    return this.stmt('SELECT name, status, broker_id, last_seen_at FROM agents ORDER BY +name')
      .all()
      .map((a) => {
        const st = a.status !== 'offline' && alive.get(a.broker_id) ? a.status : 'offline';
        return `${a.name}:${st}:${now - a.last_seen_at > staleAfterSeconds * 1000 ? 1 : 0}`;
      })
      .join(',');
  }

  threadExists(threadId) {
    return Boolean(this.stmt('SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1').get(threadId));
  }

  /** Quem já mandou ou recebeu mensagem na thread (inclui "human"). */
  threadParticipants(threadId) {
    return this.stmt('SELECT from_agent AS n FROM messages WHERE thread_id = ? UNION SELECT to_agent FROM messages WHERE thread_id = ?')
      .all(threadId, threadId)
      .map((r) => r.n);
  }

  /** Algum run (ainda na tabela) pedido por `caller` usa esta thread? */
  callerHasRunInThread(threadId, caller) {
    return Boolean(this.stmt('SELECT 1 FROM runs WHERE thread_id = ? AND caller = ? LIMIT 1').get(threadId, caller));
  }

  /**
   * Com quem um run pedido por `caller` tem contato: quem pediu, o humano e os runs de quem pediu. Vale para a conversa em que
   * ele começa e para tudo que ele lê depois: ele trabalha sem confirmação, e o texto de um terceiro o desviaria.
   */
  runContacts(caller) {
    return [caller, 'human', ...this.stmt('SELECT agent_name FROM runs WHERE caller = ?').all(caller).map((r) => r.agent_name)];
  }

  /** Participa da thread (mandou ou recebeu alguma mensagem nela)? */
  isThreadParticipant(threadId, name) {
    return Boolean(this.stmt('SELECT 1 FROM messages WHERE thread_id = ? AND (from_agent = ? OR to_agent = ?) LIMIT 1').get(threadId, name, name));
  }

  /** Assinatura barata do estado, para o SSE só empurrar quando algo mudou. */
  stateSignature() {
    const r = this.stmt(
      `SELECT (SELECT IFNULL(MAX(id), 0) FROM messages) AS max_id,
              (SELECT COUNT(*) FROM messages) AS n,
              (SELECT IFNULL(MAX(read_at), 0) FROM messages) AS max_read,
              (SELECT COUNT(*) FROM messages WHERE read_at IS NULL) AS unread,
              (SELECT IFNULL(MAX(last_seen_at), 0) FROM agents) AS max_seen,
              (SELECT COUNT(*) FROM agents) AS agents`,
    ).get();
    return `${r.max_id}|${r.n}|${r.max_read}|${r.unread}|${r.max_seen}|${r.agents}`;
  }

  // ---------- runs (start_agent) ----------

  /** Transação de escrita síncrona (runner/dashboard); dentro de outra transação, só roda `fn`. */
  txSync(fn) {
    if (this.db.isTransaction) return fn();
    return retrySync(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const r = fn();
        this.db.exec('COMMIT');
        return r;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          /* já revertida */
        }
        throw err;
      }
    });
  }

  getRun(id) {
    return this.stmt('SELECT * FROM runs WHERE id = ?').get(id);
  }

  runByAgentName(name) {
    return this.stmt('SELECT * FROM runs WHERE agent_name = ?').get(name);
  }

  runByToken(token) {
    if (!token) return undefined;
    return this.stmt('SELECT * FROM runs WHERE token_hash = ?').get(hashRunToken(token));
  }

  listRuns({ limit = 50 } = {}) {
    const n = Math.min(Math.max(1, Number(limit) || 50), 500);
    return this.stmt('SELECT * FROM runs ORDER BY id DESC LIMIT ?').all(n);
  }

  /** Runs de uma thread, do mais novo ao mais antigo (o dashboard os mostra dentro da conversa). */
  runsOfThread(threadId, limit = 200) {
    return this.stmt('SELECT * FROM runs WHERE thread_id = ? ORDER BY id DESC LIMIT ?').all(threadId, limit);
  }

  /**
   * Conta os runs que ocupam vaga e os criados em 24 h, no total e por launcher. Chamar depois de
   * reconcileRunsTx, dentro da mesma transação do start_agent (sem TOCTOU nas cotas). Cada máquina tem a
   * própria cota: workerId null conta só os runs locais.
   */
  runQuotaTx(launcher, now = this.now(), workerId = null) {
    const active = RUN_ACTIVE.map(() => '?').join(',');
    const q = (sql, ...p) => this.stmt(sql).get(...p).n;
    return {
      activeAll: q(`SELECT COUNT(*) AS n FROM runs WHERE worker_id IS ? AND status IN (${active})`, workerId, ...RUN_ACTIVE),
      activeLauncher: q(`SELECT COUNT(*) AS n FROM runs WHERE worker_id IS ? AND status IN (${active}) AND launcher = ?`, workerId, ...RUN_ACTIVE, launcher),
      dayAll: q('SELECT COUNT(*) AS n FROM runs WHERE worker_id IS ? AND created_at >= ?', workerId, now - DAY_MS),
      dayLauncher: q('SELECT COUNT(*) AS n FROM runs WHERE worker_id IS ? AND launcher = ? AND created_at >= ?', workerId, launcher, now - DAY_MS),
    };
  }

  /** Último run deste broker chamador neste launcher (cooldown por processo, não por nome). */
  lastRunOfCallerBroker(brokerId, launcher, workerId = null) {
    return this.stmt('SELECT created_at FROM runs WHERE caller_broker_id = ? AND launcher = ? AND worker_id IS ? ORDER BY id DESC LIMIT 1').get(brokerId, launcher, workerId);
  }

  /** Último run pedido por qualquer sessão da pessoa (o owner fica no agente reservado do run). */
  lastRunOfOwner(owner, launcher, workerId = null) {
    return this.stmt(
      'SELECT r.created_at FROM runs r JOIN agents a ON a.name = r.agent_name WHERE a.owner = ? AND r.launcher = ? AND r.worker_id IS ? ORDER BY r.id DESC LIMIT 1',
    ).get(owner, launcher, workerId);
  }

  /**
   * Cria o run (status starting), reserva o nome `<launcher>-run-<id>` como agente offline sem dono e
   * devolve a linha. Chamar dentro da transação do start_agent; a mensagem da tarefa vem logo depois.
   */
  createRunTx({ launcher, caller, callerBrokerId, callerKey = null, owner = 'local', model = null, provider, tokenHash, threadId = null, timeoutS = 900, workerId = null }) {
    const now = this.now();
    if (!Number.isSafeInteger(timeoutS) || timeoutS <= 0) throw new BusError('timeoutS obrigatório', 'invalid_argument');
    // log_path depende do id: grava um provisório e corrige no mesmo passo
    const row = this.stmt(
      `INSERT INTO runs (launcher, caller, caller_broker_id, caller_key, model, agent_name, thread_id, token_hash, status, created_at, log_path, deadline_at, worker_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?, '', ?, ?) RETURNING id`,
    ).get(launcher, caller, callerBrokerId, callerKey, model, `${launcher}-run-pending-${randomUUID()}`, threadId, tokenHash, now, now + timeoutS * 1000, workerId);
    const agentName = `${launcher}-run-${row.id}`;
    const logPath = this.path === ':memory:' ? '' : runLogPath(this.path, row.id);
    this.stmt('UPDATE runs SET agent_name = ?, log_path = ? WHERE id = ?').run(agentName, logPath, row.id);
    if (workerId && logPath) removeRunLog(logPath); // sobra de um banco antigo com o mesmo id: o log de um run remoto só cresce, e continuaria dela
    // nome reservado: existe como destinatário (a tarefa é endereçada a ele), mas sem dono até o run registrar
    this.stmt('DELETE FROM agents WHERE name = ?').run(agentName); // sobra de um banco antigo com o mesmo id
    this.stmt(
      `INSERT INTO agents (name, provider, owner, role, workspace, capabilities, status, broker_id, pid, registered_at, last_seen_at, claim_token)
       VALUES (?, ?, ?, ?, '', '[]', 'offline', NULL, NULL, ?, ?, NULL)`,
    ).run(agentName, provider, owner ?? 'local', `run ${row.id} (${launcher}) pedido por ${caller}`, now, now);
    return this.getRun(row.id);
  }

  setRunTaskTx(id, { taskMessageId, threadId }) {
    this.stmt('UPDATE runs SET task_message_id = ?, thread_id = ? WHERE id = ?').run(taskMessageId, threadId, id);
  }

  setRunWrapperPid(id, wrapperPid) {
    return this.stmt(`UPDATE runs SET wrapper_pid = ? WHERE id = ? AND status IN (${RUN_ACTIVE.map(() => '?').join(',')})`).run(wrapperPid, id, ...RUN_ACTIVE).changes > 0;
  }

  /**
   * O runner assume o run (1ª batida + o próprio PID). Só uma vez: um 2º `--run <id>` com o mesmo token
   * não sobe outro filho na mesma vaga nem trunca o log. wrapper_pid pode já ter sido gravado pelo
   * start_agent com o PID deste mesmo runner.
   */
  claimRun(id, wrapperPid) {
    return (
      this.stmt(`UPDATE runs SET heartbeat_at = ?, wrapper_pid = ? WHERE id = ? AND status = 'starting' AND heartbeat_at IS NULL AND (wrapper_pid IS NULL OR wrapper_pid = ?)`).run(
        this.now(),
        wrapperPid,
        id,
        wrapperPid,
      ).changes > 0
    );
  }

  /** O runner subiu o filho. Só vale para run ainda ativo (cancelado/reconciliado antes não volta). */
  markRunStarted(id, { wrapperPid, childPid }) {
    const now = this.now();
    return (
      this.stmt(
        `UPDATE runs SET status = 'running', started_at = ?, heartbeat_at = ?, wrapper_pid = ?, child_pid = ? WHERE id = ? AND status IN (${RUN_ACTIVE.map(() => '?').join(',')})`,
      ).run(now, now, wrapperPid ?? null, childPid ?? null, id, ...RUN_ACTIVE).changes > 0
    );
  }

  /**
   * Batida do runner (e o próprio PID, gravado por ele: não depende do broker chamador). Devolve false
   * se o run não está mais ativo (cancelado/reconciliado): o runner então para o filho.
   */
  runHeartbeat(id, wrapperPid = null) {
    return (
      this.stmt(`UPDATE runs SET heartbeat_at = ?, wrapper_pid = COALESCE(?, wrapper_pid) WHERE id = ? AND status IN (${RUN_ACTIVE.map(() => '?').join(',')})`).run(
        this.now(),
        wrapperPid,
        id,
        ...RUN_ACTIVE,
      ).changes > 0
    );
  }

  hasActiveRuns() {
    return Boolean(this.stmt(`SELECT 1 FROM runs WHERE status IN (${RUN_ACTIVE.map(() => '?').join(',')}) LIMIT 1`).get(...RUN_ACTIVE));
  }

  activeRuns() {
    return this.stmt(`SELECT * FROM runs WHERE status IN (${RUN_ACTIVE.map(() => '?').join(',')})`).all(...RUN_ACTIVE);
  }

  /** Algum run ativo com o runner morto? (consulta barata, fora de transação) */
  anyRunnerDead(now = this.now()) {
    return this.activeRuns().some((r) => this.isRunnerDead(r, now));
  }

  /**
   * O runner deste run morreu? Não confia só no PID (o Windows recicla; EPERM conta como vivo):
   * prazo do launcher estourado com folga e batida parada também contam. A batida parada precisa ser
   * vista por RUN_STALE_CONFIRM_MS no relógio monotônico deste processo: ao voltar de uma suspensão do
   * PC (ou de um salto do relógio de parede) todas as batidas parecem velhas, e o runner vivo bate de
   * novo antes disso.
   */
  isRunnerDead(r, now = this.now()) {
    if (!RUN_ACTIVE.includes(r.status)) {
      this.runStaleSince.delete(r.id);
      return false;
    }
    if (r.deadline_at && now > r.deadline_at + RUN_DEADLINE_MARGIN_MS) return true;
    if (r.worker_id) {
      // outra máquina: não há PID para testar. Sem batida ninguém reclamou; em 'starting', a batida é a do claim
      if (!r.heartbeat_at) return now - r.created_at > REMOTE_CLAIM_GRACE_MS;
      if (r.status === 'starting') return now - r.heartbeat_at > REMOTE_START_GRACE_MS;
    } else if (r.wrapper_pid && !pidAlive(r.wrapper_pid)) return true;
    if (r.heartbeat_at && now - r.heartbeat_at > RUN_HEARTBEAT_STALE_MS) {
      const m = this.mono();
      const seen = this.runStaleSince.get(r.id);
      // a anotação vale só para a MESMA batida: se o runner bateu de novo sem este processo ver (e depois
      // veio outra suspensão), a contagem recomeça em vez de herdar a anotação antiga
      if (seen === undefined || seen.hb !== r.heartbeat_at) {
        this.runStaleSince.set(r.id, { m, hb: r.heartbeat_at });
        return this.runStaleConfirmMs <= 0;
      }
      return m - seen.m >= this.runStaleConfirmMs;
    }
    this.runStaleSince.delete(r.id);
    if (r.worker_id || r.wrapper_pid) return false;
    return now - r.created_at > RUN_START_GRACE_MS;
  }

  /**
   * Fecha o run (idempotente: só o 1º fechamento vale). Devolve true se fechou agora. `closed_by` é
   * obrigatório para um run remoto fechar (gatilho runs_remote_close).
   */
  finishRun(id, { status, exitCode = null, closedBy = 'broker', reason = null }) {
    if (!RUN_FINAL.includes(status)) throw new BusError(`status final inválido: ${status}`, 'invalid_argument');
    const closed =
      this.stmt(`UPDATE runs SET status = ?, exit_code = ?, ended_at = ?, closed_by = ?, reason = ? WHERE id = ? AND status IN (${RUN_ACTIVE.map(() => '?').join(',')})`).run(
        status,
        Number.isInteger(exitCode) ? exitCode : null,
        this.now(),
        closedBy,
        reason,
        id,
        ...RUN_ACTIVE,
      ).changes > 0;
    // o agente do run sai de cena junto: um filho órfão ou lento não aparece mais como vivo
    if (closed) this.stmt("UPDATE agents SET status = 'offline' WHERE name = (SELECT agent_name FROM runs WHERE id = ?)").run(id);
    this.runStaleSince.delete(id);
    return closed;
  }

  /** Pedido de parada (dashboard). O runner vê no poll e mata o filho que ele controla. */
  requestCancel(id) {
    return this.stmt(`UPDATE runs SET cancel_requested_at = ? WHERE id = ? AND cancel_requested_at IS NULL AND status IN (${RUN_ACTIVE.map(() => '?').join(',')})`).run(this.now(), id, ...RUN_ACTIVE).changes > 0;
  }

  /**
   * O agente do run já respondeu a quem pediu? Conta só mensagem PARA quem pediu, depois da tarefa e que
   * acorde o --watch dele (note não acorda): reply_to na tarefa ou qualquer request/response depois dela.
   */
  runAnsweredTask(id) {
    const r = this.getRun(id);
    if (!r?.task_message_id) return false;
    return Boolean(
      this.stmt("SELECT 1 FROM messages WHERE from_agent = ? AND to_agent = ? AND kind != 'note' AND (reply_to = ? OR id > ?) LIMIT 1").get(
        r.agent_name,
        r.caller,
        r.task_message_id,
        r.task_message_id,
      ),
    );
  }

  /** O agente já enviou alguma mensagem (inclusive note ou para o humano) depois de `afterId`? */
  hasSentAfter(fromAgent, afterId) {
    return Boolean(this.stmt('SELECT 1 FROM messages WHERE from_agent = ? AND id > ? LIMIT 1').get(fromAgent, afterId));
  }

  /**
   * Resposta sintética do broker quando o run acabou sem responder: acorda o --watch de quem pediu.
   * Só metadados (nada de stdout/stderr do filho). Sem rate limit e sem posse: quem grava é o broker.
   * Não duplica: se o run já respondeu (ou já há sintética), não grava. Devolve a mensagem ou null.
   */
  sendRunSyntheticReply(id, { status, exitCode = null, durationMs = null } = {}) {
    return this.txSync(() => {
      const r = this.getRun(id);
      if (!r?.task_message_id) return null;
      if (this.runAnsweredTask(id)) return null;
      const task = this.getMessage(r.task_message_id);
      if (!task) return null; // retenção apagou a tarefa
      const secs = Number.isFinite(durationMs) ? `${Math.round(durationMs / 1000)} s` : 'duração desconhecida';
      const why = RUN_REASONS[r.reason] ? ` Motivo: ${RUN_REASONS[r.reason]}.` : '';
      const isHere = !r.worker_id || (this.path !== ':memory:' && fs.existsSync(runLogPath(this.path, r.id)));
      const log = isHere ? 'O log fica no dashboard.' : `O log fica na máquina do worker '${r.worker_id}'.`;
      const body = `agent-bus: o run ${r.id} (launcher ${r.launcher}, agente ${r.agent_name}) terminou sem responder à tarefa. status=${status ?? r.status}, exit_code=${exitCode ?? 'n/d'}, ${secs}.${why} ${log}`;
      return this.stmt(
        `INSERT INTO messages (thread_id, from_agent, to_agent, provider, via, broker_id, broker_pid, kind, subject, body, files, reply_to, hop_count, created_at)
         VALUES (?, ?, ?, 'broker', 'broker', NULL, NULL, 'response', ?, ?, '[]', ?, ?, ?) RETURNING *`,
      ).get(task.thread_id, r.agent_name, r.caller, `run ${r.id}: ${status ?? r.status}`, body, task.id, task.hop_count + 1, this.now());
    });
  }

  /**
   * Runs ativos cujo runner morreu viram `failed` (ou `timeout`, se o prazo estourou), com resposta sintética. `starting` sem wrapper_pid
   * só depois da carência do arranque. Dentro de transação.
   */
  reconcileRunsTx(now = this.now()) {
    const active = this.activeRuns();
    const activeIds = new Set(active.map((r) => r.id));
    for (const id of this.runStaleSince.keys()) if (!activeIds.has(id)) this.runStaleSince.delete(id);
    let n = 0;
    const alive = new Set();
    for (const r of active) {
      if (!this.isRunnerDead(r, now)) {
        alive.add(r.id);
        continue;
      }
      // timeout só se o runner ainda batia perto do prazo (estava vivo quando o tempo acabou); um runner
      // que morreu antes e só foi notado depois do prazo é falha
      const status = runTimedOut(r, now) ? 'timeout' : 'failed';
      const reason = !r.worker_id || status === 'timeout' ? null : r.heartbeat_at ? 'worker_lost' : 'not_claimed';
      if (this.finishRun(r.id, { status, reason })) {
        n++;
        this.sendRunSyntheticReply(r.id, { status, durationMs: now - (r.started_at ?? r.created_at) });
      }
    }
    this.sweepRunMcpFiles(alive);
    return n;
  }

  /** Apaga arquivos de MCP de runs que não estão mais ativos (runner morto com SIGKILL não apagou). */
  sweepRunMcpFiles(activeIds) {
    if (this.path === ':memory:') return;
    const dir = path.join(path.dirname(path.resolve(this.path)), RUN_MCP_DIR);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      return; // pasta ainda não existe
    }
    for (const name of names) {
      const m = RUN_MCP_FILE_RE.exec(name);
      if (!m || activeIds.has(Number(m[1]))) continue;
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* já removido / em uso */
      }
    }
  }

  reconcileRuns() {
    return this.txSync(() => this.reconcileRunsTx());
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.checkpoint('TRUNCATE');
    this.db.close();
  }
}
