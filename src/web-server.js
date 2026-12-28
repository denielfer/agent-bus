// Dashboard local (--web): só HTTP para humanos; o MCP fica no stdio.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as nextLoop } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { RunActivityStore, openRunLog } from './activity.js';
import { BusError, KINDS, RUN_ACTIVE, runLogPath, toEnvelope } from './db.js';
import { oneAtATime } from './http-pace.js';
import { configuredModel, getLauncher, streamsOutput } from './launchers.js';
import { listenOnLoopback } from './loopback.js';
import { LOG_FILE_MAX_BYTES } from './run-log.js';
import { WebSessions } from './web-sessions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 2 * 1024 * 1024;
/** Conexões SSE simultâneas; acima disso, 503. O navegador abre 6 por endereço, e uma precisa sobrar para os pedidos das abas. */
export const MAX_SSE_CLIENTS = 5;
/**
 * Voltas do laço entre dois pedidos do navegador, somando todas as conexões. Quem chega para entrar não espera por elas: com mil
 * abertas, esperaria por todas. São várias porque, no Linux, cada volta só aceita uma conexão nova.
 */
const LOOPS_PER_REQUEST = 20;
/** Bytes pendentes num cliente SSE lento antes de derrubá-lo. */
const SSE_MAX_BUFFERED = 256 * 1024;
/** Arquivos por mensagem na prévia do dashboard (100 × 1 KiB × 200 mensagens pesaria demais). */
const PREVIEW_FILES = 10;
export const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const STATIC = {
  '/': { file: 'dashboard.html', type: 'text/html; charset=utf-8' },
  '/dashboard.js': { file: 'dashboard.js', type: 'application/javascript; charset=utf-8' },
  '/dashboard-render.js': { file: 'dashboard-render.js', type: 'application/javascript; charset=utf-8' },
  '/dashboard-run.js': { file: 'dashboard-run.js', type: 'application/javascript; charset=utf-8' },
  '/dashboard-markdown.js': { file: 'dashboard-markdown.js', type: 'application/javascript; charset=utf-8' },
  '/dashboard.css': { file: 'dashboard.css', type: 'text/css; charset=utf-8' },
};

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false; // timingSafeEqual lança com tamanhos diferentes
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(header = '') {
  const out = Object.create(null); // sem protótipo: cookie "__proto__" não vira nada estranho
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

/** Lê o corpo JSON com limite. Exportada para teste: a Promise sempre termina (fim, erro, corte ou desistência). */
export async function readJson(req, maxBody = MAX_BODY) {
  const raw = await readRaw(req, maxBody);
  try {
    return JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    throw Object.assign(new Error('JSON inválido'), { status: 400 });
  }
}

/** Corpo inteiro em bytes, até `maxBody`. */
export function readRaw(req, maxBody, { isPatient = true, onSize = () => null } = {}) {
  return new Promise((resolve, reject) => {
    // Corpo grande demais: descarta o resto e responde 413 no fim do upload (responder no meio
    // faz o cliente ver "socket hang up" em vez do 413). Acima de 10× o limite, corta a conexão.
    // Sem paciência (o --http, que atende outras pessoas), recusa na hora: descartar também custa.
    // `onSize` recebe o total a cada pedaço: o que ele lançar recusa o corpo, e a promessa que ele devolver pausa a leitura.
    // A Promise sempre termina: fim, erro, corte ou cliente que desconecta no meio.
    let settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      chunks = []; // o pedido recusado ainda vive um pouco, à espera de o cliente ler o motivo
      fn(v);
    };
    const tooLarge = () => Object.assign(new Error('Payload Too Large'), { status: 413 });
    let size = 0;
    let tooBig = Number(req.headers['content-length'] ?? 0) > maxBody;
    let chunks = [];
    if (tooBig && !isPatient) return finish(reject, tooLarge());
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > maxBody && !tooBig) tooBig = true;
      if (tooBig && !isPatient) return finish(reject, tooLarge());
      try {
        const pause = onSize(size);
        if (pause) {
          req.pause();
          pause.then(() => req.resume(), (err) => finish(reject, err));
        }
      } catch (err) {
        return finish(reject, err);
      }
      if (tooBig) chunks = []; // não segura até 2 MB enquanto drena
      else chunks.push(c);
      if (size > 10 * maxBody) {
        finish(reject, Object.assign(tooLarge(), { destroy: true }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return finish(reject, tooLarge());
      finish(resolve, Buffer.concat(chunks));
    });
    req.on('error', (err) => finish(reject, Object.assign(err, { destroy: true })));
    req.on('close', () => {
      if (!req.complete) finish(reject, Object.assign(new Error('upload interrompido'), { status: 400, destroy: true }));
    });
  });
}

/**
 * @param {object} opts
 * @param {import('./db.js').AgentBusDB} opts.db
 * @param {number} [opts.port] 0 = porta livre (testes)
 * @param {string} [opts.token]
 * @param {string} [opts.label] começo do endereço desta execução, `<label>.localhost`
 * @param {number} [opts.sseIntervalMs]
 * @param {(...args: unknown[]) => void} [opts.log] avisos no terminal
 */
export async function createWebServer({
  db,
  port = 8765,
  token = crypto.randomBytes(24).toString('hex'),
  label = crypto.randomBytes(12).toString('hex'),
  sseIntervalMs = 350,
  log = () => {},
}) {
  const files = Object.fromEntries(Object.entries(STATIC).map(([route, s]) => [route, { ...s, body: fs.readFileSync(path.join(here, s.file)) }]));
  const sseClients = new Set();
  const activity = new RunActivityStore(db.path);
  let ownHost = null;
  let ownOrigin = null;
  let loopbackHosts = new Set();
  let cookieName = '';
  const sessionOf = new WeakMap(); // conexão → sessão do cookie
  const sessions = new WebSessions({
    onEnd: (session) => {
      for (const s of listening.sockets) if (sessionOf.get(s) === session) s.destroy(); // eventos e envios pela metade também
    },
  });

  const send = (res, status, body, headers = {}) => {
    const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : body;
    res.writeHead(status, {
      'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
      ...headers,
    });
    res.end(payload);
  };
  const forbid = (res, why) => send(res, 403, { error: why });

  const hasToken = (req) => {
    const auth = req.headers.authorization;
    return Boolean(auth?.startsWith('Bearer ')) && safeEqual(auth.slice(7), token);
  };

  function authOf(req) {
    if (hasToken(req)) return 'bearer';
    const session = parseCookies(req.headers.cookie)[cookieName];
    if (!sessions.has(session)) return null;
    sessionOf.set(req.socket, session);
    return 'cookie';
  }

  function sanitizeRun(r) {
    // o caminho é recalculado do id (nunca o log_path gravado, que pode ter outra grafia do banco)
    const hasLog = Boolean(db.path !== ':memory:' && fs.existsSync(runLogPath(db.path, r.id)));
    return {
      id: r.id,
      launcher: r.launcher,
      worker: r.worker_id ?? null,
      caller: r.caller,
      caller_key: r.caller_key ?? null,
      agent_name: r.agent_name,
      task_message_id: r.task_message_id,
      thread_id: r.thread_id,
      status: r.status,
      exit_code: r.exit_code,
      created_at: r.created_at,
      started_at: r.started_at,
      ended_at: r.ended_at,
      cancel_requested_at: r.cancel_requested_at,
      has_log: hasLog,
      ...(RUN_ACTIVE.includes(r.status) ? { activity: runSummary(r) } : {}),
    };
  }

  /** Resumo do que o run faz agora; um log ilegível não derruba a lista. */
  function runSummary(r) {
    try {
      return activity.summary(r);
    } catch {
      return null;
    }
  }

  /**
   * Metadados do launcher atual: se transmite passos ao vivo e qual modelo fixa nos args (fallback para o agy).
   * Run de outra máquina: o launcher de mesmo nome daqui não é o que rodou.
   */
  function launcherInfo(run) {
    try {
      if (run.worker_id || db.path === ':memory:') return { liveOutput: null, model: null };
      const l = getLauncher(db.path, run.launcher);
      return { liveOutput: streamsOutput(l), model: configuredModel(l) };
    } catch {
      return { liveOutput: null, model: null }; // removido ou launchers.json inválido
    }
  }

  /**
   * Fecha runs cujo runner morreu. Só abre transação de escrita se há run ativo morto, e com retry
   * assíncrono: o tick do SSE não congela o servidor com o banco disputado. Uma por vez.
   */
  let reconciling = null;
  function reconcileIfNeeded() {
    if (reconciling) return reconciling;
    try {
      if (!db.anyRunnerDead()) return Promise.resolve();
    } catch {
      return Promise.resolve(); // banco ocupado: lista o estado atual mesmo assim
    }
    reconciling = db
      .withTransactionAsync(() => db.reconcileRunsTx())
      .catch(() => {
        /* banco ocupado: o próximo tick tenta de novo */
      })
      .finally(() => {
        reconciling = null;
      });
    return reconciling;
  }

  async function listSanitizedRuns(limit = 50) {
    await reconcileIfNeeded();
    return db.listRuns({ limit }).map(sanitizeRun);
  }

  function runsSignature() {
    // a reconciliação entra aqui (sem esperar): runner que morreu muda o status e o próximo tick avisa
    if (db.hasActiveRuns()) reconcileIfNeeded();
    return db
      .listRuns({ limit: 50 })
      .map((r) => `${r.id}:${r.status}:${r.cancel_requested_at ?? 0}:${r.ended_at ?? 0}`)
      .join(',');
  }

  function checkPostOrigin(req, res, auth) {
    // 5. Origin exato com porta (cookie: obrigatório; Bearer: se vier, tem que bater).
    const origin = req.headers.origin?.toLowerCase();
    if (auth === 'cookie' && origin !== ownOrigin) {
      forbid(res, 'Origin ausente ou não permitido');
      return false;
    }
    if (auth === 'bearer' && origin !== undefined && origin !== ownOrigin) {
      forbid(res, 'Origin não permitido');
      return false;
    }
    return true;
  }

  let quietUntil = 0;
  let lastTurn = Promise.resolve();

  async function state(threadId) {
    const start = performance.now();
    await reconcileIfNeeded();
    const agents = db.listAgents({ selfBrokerId: null });
    // os 50 últimos + todos os da conversa aberta (que pode ser antiga)
    const recent = db.listRuns({ limit: 50 });
    const seen = new Set(recent.map((r) => r.id));
    const runs = threadId ? [...recent, ...db.runsOfThread(threadId).filter((r) => !seen.has(r.id))] : recent;
    const threads = db.listThreads(50);
    const rows = db.recentMessages({ limit: 200, threadId: threadId || undefined });
    const body = {
      now: db.now(),
      agents,
      ...(agents.truncated ? { agents_truncated: true } : {}),
      runs: runs.map(sanitizeRun),
      threads,
      ...(threads.truncated ? { threads_truncated: true } : {}),
      total_messages: db.countMessages(),
      thread_id: threadId || null,
      // conta só as anteriores às que vão: uma que chegasse entre as duas consultas pareceria faltar no começo
      ...(threadId ? { thread_total: rows.length + db.countBefore(threadId, rows[0]?.id ?? 0) } : {}),
      // prévia do corpo: 200 corpos inteiros podem passar do maior string do V8 (500 eterno)
      messages: rows.map((row) => {
        const env = toEnvelope(row);
        return {
          ...env,
          // decidido no SQL: substr/length contam code points, String.length conta UTF-16 (emoji)
          ...(row.body_truncated ? { body_truncated: true, body_length: row.body_length } : {}),
          ...(env.files.length > PREVIEW_FILES ? { files: env.files.slice(0, PREVIEW_FILES), files_total: env.files.length } : {}),
        };
      }),
    };
    // a página pede o estado a cada aviso: com um banco enorme, avisos seguidos ocupariam o painel inteiro
    const end = performance.now();
    quietUntil = end + 3 * (end - start);
    return body;
  }

  /** Assinatura leve: contadores das mensagens + status calculado dos agentes + runs. */
  function signature() {
    return `${db.stateSignature()}|${db.agentsSignature()}|${runsSignature()}`;
  }

  // Um timer só para todos os clientes SSE: a assinatura é calculada uma vez por tick.
  let sseTimer = null;
  let lastSig = '';
  let lastActivity = '';
  let sinceKeepAlive = 0;
  const writeSse = (client, chunk) => {
    // cliente lento (não drena): derruba em vez de acumular memória no servidor
    if (client.res.writableLength > SSE_MAX_BUFFERED) {
      client.res.destroy();
      return;
    }
    client.res.write(chunk);
  };
  /** Evento `activity`: só o resumo dos runs ativos; quem acompanha um run busca os passos novos. */
  const activityEvent = () => {
    if (!db.hasActiveRuns()) return '';
    const runs = db.listRuns({ limit: 50 }).filter((r) => RUN_ACTIVE.includes(r.status)).map((r) => ({ id: r.id, activity: runSummary(r) }));
    return `event: activity\ndata: ${JSON.stringify({ runs })}\n\n`;
  };
  const tick = () => {
    if (!sseClients.size) return;
    let sig;
    try {
      const act = activityEvent();
      if (act !== lastActivity) {
        lastActivity = act;
        if (act) for (const c of sseClients) writeSse(c, act);
      }
      if (performance.now() < quietUntil) return;
      sig = signature();
    } catch {
      return; // banco ocupado: tenta no próximo tick
    }
    if (sig !== lastSig) {
      lastSig = sig;
      sinceKeepAlive = 0;
      const chunk = `event: changed\ndata: ${JSON.stringify({ sig })}\n\n`;
      for (const c of sseClients) writeSse(c, chunk);
    } else if ((sinceKeepAlive += sseIntervalMs) >= 15_000) {
      sinceKeepAlive = 0;
      for (const c of sseClients) writeSse(c, ': keep-alive\n\n');
    }
  };

  function openEvents(req, res) {
    if (sseClients.size >= MAX_SSE_CLIENTS) return send(res, 503, { error: 'muitas conexões de eventos abertas' }, { 'Retry-After': '5' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 2000\n\n');
    const client = { res };
    sseClients.add(client);
    // o cliente novo recebe o estado atual na hora
    try {
      writeSse(client, `event: changed\ndata: ${JSON.stringify({ sig: signature() })}\n\n`);
    } catch {
      /* banco ocupado */
    }
    if (!sseTimer) sseTimer = setInterval(tick, sseIntervalMs);
    req.on('close', () => {
      sseClients.delete(client);
      if (!sseClients.size && sseTimer) {
        clearInterval(sseTimer);
        sseTimer = null;
      }
    });
  }

  async function handler(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    // 1. Host estrito em TODA requisição (DNS rebinding em GET não manda Origin). Host não diferencia maiúsculas.
    // O navegador só entra pelo endereço desta execução: o cookie e o cache de 127.0.0.1 são de todos os programas da máquina.
    const host = (req.headers.host ?? '').toLowerCase();
    if (host !== ownHost && !(loopbackHosts.has(host) && hasToken(req))) {
      return forbid(res, 'endereço ou chave que não valem: os dois mudam cada vez que o dashboard é ligado. No navegador, abra a URL impressa no terminal. Num script, use 127.0.0.1 com a chave dessa URL em Authorization: Bearer');
    }
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host}`);
    } catch {
      return send(res, 400, { error: 'URL inválida' });
    }

    // 2. Login: GET /?t=<token ou código de uso único> → sessão nova em cookie HttpOnly + 302.
    if (req.method === 'GET' && url.pathname === '/' && url.searchParams.has('t')) {
      const t = url.searchParams.get('t');
      const { session, isUsed, hasEnded } = safeEqual(t, token) ? { session: sessions.open() } : sessions.redeem(t);
      if (hasEnded) log('aviso: o link do --open foi usado duas vezes. Outra conta deste computador pode ter entrado no dashboard, e esse acesso acabou. Para abrir de novo, copie a URL impressa aqui e cole no navegador');
      if (isUsed) return forbid(res, 'link já usado: outra pessoa pode ter entrado com ele, e a sessão aberta assim acaba de cair. Copie a URL impressa no terminal e cole no navegador');
      if (!session) return forbid(res, 'link inválido ou vencido: abra pela URL impressa no terminal');
      res.writeHead(302, { 'Set-Cookie': `${cookieName}=${session}; HttpOnly; SameSite=Strict; Path=/`, Location: '/' });
      return res.end();
    }

    // 3. Autenticação: cookie ou Bearer.
    const auth = authOf(req);
    if (!auth) return forbid(res, 'não autenticado: abra a URL com ?t=<token> impressa no terminal');

    if (auth === 'cookie') {
      await (lastTurn = lastTurn.then(async () => {
        for (let i = 0; i < LOOPS_PER_REQUEST; i++) await nextLoop();
      }));
      if (res.destroyed) return;
    }

    // 4. /api/*: Sec-Fetch-Site, se presente, tem que ser same-origin.
    if (url.pathname.startsWith('/api/')) {
      const sfs = req.headers['sec-fetch-site'];
      if (sfs !== undefined && sfs !== 'same-origin') return forbid(res, 'Sec-Fetch-Site não permitido');
    }

    if (req.method === 'GET' && STATIC[url.pathname]) {
      const f = files[url.pathname];
      return send(res, 200, f.body, { 'Content-Type': f.type, ...(url.pathname === '/' ? { 'Content-Security-Policy': CSP } : {}) });
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return send(res, 200, await state(url.searchParams.get('thread_id')));
    if (req.method === 'GET' && url.pathname === '/api/runs') return send(res, 200, { now: db.now(), runs: await listSanitizedRuns(50) });
    const runLogMatch = /^\/api\/runs\/(\d+)\/log$/.exec(url.pathname);
    if (runLogMatch) {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
      const id = Number(runLogMatch[1]);
      const run = Number.isSafeInteger(id) && id >= 1 ? db.getRun(id) : undefined;
      if (!run || db.path === ':memory:') return send(res, 404, { error: 'log não encontrado' });
      const log = openRunLog(db.path, run.id);
      if (!log) return send(res, 404, { error: 'log não encontrado' });
      try {
        const len = Math.min(log.size, LOG_FILE_MAX_BYTES);
        const buf = Buffer.allocUnsafe(len);
        const bytesRead = len > 0 ? fs.readSync(log.fd, buf, 0, len, 0) : 0;
        return send(res, 200, buf.subarray(0, bytesRead).toString('utf8'), { 'Content-Type': 'text/plain; charset=utf-8' });
      } finally {
        fs.closeSync(log.fd);
      }
    }
    const runActivityMatch = /^\/api\/runs\/(\d+)\/activity$/.exec(url.pathname);
    if (runActivityMatch) {
      if (req.method !== 'GET') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
      await reconcileIfNeeded();
      const id = Number(runActivityMatch[1]);
      const run = Number.isSafeInteger(id) && id >= 1 ? db.getRun(id) : undefined;
      if (!run) return send(res, 404, { error: 'run não encontrado' });
      const info = launcherInfo(run);
      const act = activity.read(run, url.searchParams.get('cursor') ?? '');
      return send(res, 200, { now: db.now(), run: sanitizeRun(run), live_output: info.liveOutput, ...act, model: act.model || run.model || info.model });
    }
    const runStopMatch = /^\/api\/runs\/(\d+)\/stop$/.exec(url.pathname);
    if (runStopMatch) {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
      if (!checkPostOrigin(req, res, auth)) return;
      const id = Number(runStopMatch[1]);
      if (!Number.isSafeInteger(id) || id < 1 || !db.getRun(id)) return send(res, 404, { error: 'run não encontrado' });
      // Tudo numa transação, com o status relido nela. O dashboard nunca mata PID: quem mata o filho é o
      // runner (o único que sabe que o PID é dele). Se o runner morreu, só fecha o run.
      const result = await db.withTransactionAsync(() => {
        const run = db.getRun(id);
        if (!RUN_ACTIVE.includes(run.status)) return 'already_finished';
        db.requestCancel(id);
        const now = db.now();
        const unclaimed = run.worker_id && !run.heartbeat_at; // run remoto que nenhum worker pegou
        if ((unclaimed || db.isRunnerDead(run, now)) && db.finishRun(id, { status: 'cancelled' })) {
          db.sendRunSyntheticReply(id, { status: 'cancelled', durationMs: now - (run.started_at ?? run.created_at) });
          return 'closed';
        }
        return 'requested';
      });
      const run = sanitizeRun(db.getRun(id));
      if (result === 'already_finished') return send(res, 200, { run, already_finished: true });
      return send(res, 200, { run, requested: true, ...(result === 'closed' ? { closed_without_runner: true } : {}) });
    }
    if (url.pathname === '/api/login-code') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
      // quem entrou com um código que leu não pode tirar outro: ele continuaria dentro depois que a sessão caísse
      if (auth !== 'bearer') return forbid(res, 'o código de login só sai com o token');
      if (!checkPostOrigin(req, res, auth)) return;
      return send(res, 200, { code: sessions.newCode() });
    }
    if (req.method === 'GET' && url.pathname === '/api/events') return openEvents(req, res);
    if (req.method === 'GET' && url.pathname === '/api/message') {
      const raw = url.searchParams.get('id') ?? '';
      const id = /^\d+$/.test(raw) ? Number(raw) : NaN;
      const row = Number.isSafeInteger(id) && id >= 1 ? db.getMessage(id) : undefined;
      return row ? send(res, 200, { message: toEnvelope(row) }) : send(res, 404, { error: 'mensagem não encontrada' });
    }
    if (url.pathname === '/api/messages') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
      if (!checkPostOrigin(req, res, auth)) return;
      if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'use application/json' });
      let input;
      try {
        input = await readJson(req);
      } catch (err) {
        if (err.destroy) return res.destroy(); // conexão já cortada ou abandonada: não há a quem responder
        return send(res, err.status ?? 400, { error: err.message });
      }
      try {
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BusError('O JSON deve ser um objeto.', 'invalid_argument');
        if (typeof input.body !== 'string' || !input.body) throw new BusError("'body' é obrigatório.", 'invalid_argument');
        if (input.kind !== undefined && !KINDS.includes(input.kind)) throw new BusError(`'kind' deve ser um de: ${KINDS.join(', ')}.`, 'invalid_argument');
        if (input.to !== undefined && input.to !== null && typeof input.to !== 'string') throw new BusError("'to' deve ser string.", 'invalid_argument');
        // só número inteiro ou string de dígitos: Number(true) = 1, Number([2]) = 2, Number('0x2') = 2
        const rawReply = input.reply_to;
        const replyTo =
          rawReply === undefined || rawReply === null || rawReply === ''
            ? undefined
            : typeof rawReply === 'number' || (typeof rawReply === 'string' && /^\d+$/.test(rawReply))
              ? Number(rawReply)
              : NaN;
        if (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo >= 1)) throw new BusError("'reply_to' deve ser um id inteiro >= 1.", 'invalid_argument');
        if (input.subject !== undefined && input.subject !== null && typeof input.subject !== 'string') throw new BusError("'subject' deve ser string.", 'invalid_argument');
        if (input.thread_id !== undefined && input.thread_id !== null && typeof input.thread_id !== 'string') throw new BusError("'thread_id' deve ser string.", 'invalid_argument');
        const files = input.files ?? [];
        if (!Array.isArray(files) || files.some((f) => typeof f !== 'string')) throw new BusError("'files' deve ser lista de strings.", 'invalid_argument');
        const row = await db.sendMessage({
          from: 'human',
          to: input.to || undefined,
          body: input.body,
          subject: input.subject ?? '',
          kind: input.kind,
          files,
          replyTo,
          threadId: input.thread_id === undefined || input.thread_id === null || input.thread_id === '' ? undefined : input.thread_id,
          via: 'dashboard',
          provider: 'human',
        });
        return send(res, 201, { message: toEnvelope(row) });
      } catch (err) {
        if (err instanceof BusError) return send(res, 400, { error: err.message, code: err.code });
        throw err;
      }
    }
    return send(res, 404, { error: 'Not Found' });
  }

  // uma fila de pedidos na mesma conexão ocuparia o dashboard inteiro, e o navegador da pessoa ficaria sem resposta
  const onRequest = oneAtATime((req, res) =>
    handler(req, res).catch((err) => {
      if (!res.headersSent) send(res, 500, { error: String(err?.message ?? err) });
      else res.destroy();
    }),
  );
  const listening = await listenOnLoopback(onRequest, port);
  const p = listening.port;
  const withPort = (h) => (p === 80 ? h : `${h}:${p}`); // na porta 80 o navegador omite ":80" no Host e no Origin
  ownHost = withPort(`${label}.localhost`);
  ownOrigin = `http://${ownHost}`;
  loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'].flatMap((h) => [withPort(h), `${h}:${p}`]));
  cookieName = `agent_bus_token_${p}`;

  return {
    port: p,
    token,
    host: ownHost,
    origin: ownOrigin,
    cookieName,
    loginUrl: `${ownOrigin}/?t=${token}`,
    async close() {
      if (sseTimer) clearInterval(sseTimer);
      sseTimer = null;
      for (const c of sseClients) c.res.end();
      sseClients.clear();
      await listening.close();
    },
  };
}
