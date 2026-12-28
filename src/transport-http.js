// Servidor MCP Streamable HTTP (--http): conecta sessões remotas (Claude Code Cloud, outros PCs via VPN/VPS).
// Separado do dashboard (--web, que continua só loopback). Aqui não existe cookie nem envio como "human":
// toda requisição exige Authorization: Bearer <chave> validada contra peers.json.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { BusError, newBroker } from './db.js';
import { MAX_HEADERS, cutUnreadBody, hasBody, hasTooManyHeaders, oneAtATime } from './http-pace.js';
import { MAX_RPC_ITEMS, parseJson } from './json-limit.js';
import { ERR, McpServer, SUPPORTED_PROTOCOL_VERSIONS, hasId, isId, isProgressToken } from './mcp-core.js';
import { EXIT, FORMATS, checkTarget, runCheck, runWatch } from './notify.js';
import { PeerGate } from './peer-gate.js';
import { KEY_REVOKED, authenticateBearerHeader, createPeersLoader } from './peers.js';
import { BusSession, RUN_TOOL_DEFINITIONS, TOOL_DEFINITIONS, buildInstructions } from './tools.js';
import { createWorkerRoutes, isRunPath, isWorkerPath } from './worker-routes.js';

export const MAX_SESSIONS_TOTAL = 256;
export const MAX_SESSIONS_PER_PEER = 32;
export const MAX_GET_SSE_PER_SESSION = 2;
/** Esperas em /api/watch por peer: cada uma consulta o banco a cada watchPollMs. */
export const MAX_WATCHES_PER_PEER = 64;
const SSE_MAX_BUFFERED = 256 * 1024;
/** A maior mensagem (512 Ki caracteres, todos como \\uXXXX, mais os arquivos) cabe com folga. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_CHECK_BODY_BYTES = 64 * 1024;
/** Pedido pequeno, lido antes da vez: o cancelamento passa na frente da fila. */
const SMALL_BODY_BYTES = 4 * 1024;
/** Cancelamentos lembrados por sessão: não há mais chamadas do que isso esperando a vez. */
const MAX_CANCELLED = 256;
const SAFE_HOST_RE = /^[A-Za-z0-9._:\-[\]]{1,253}$/;
const LOOPBACK_RE = /^(localhost|127(\.\d{1,3}){3}|\[?::1\]?)(:\d+)?$/i;

const hasValidId = (msg) => Boolean(msg && typeof msg === 'object' && hasId(msg));

/**
 * Pedido de uma sessão numa versão do protocolo que não falamos. Sem sessão, não confere: o initialize negocia a versão no
 * corpo, e um cliente mais novo que sonda antes espera a recusa de sempre para voltar a ele.
 */
function hasUnknownVersion({ headers }) {
  const version = headers['mcp-protocol-version'];
  return Boolean(headers['mcp-session-id']) && version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version);
}

/** JSON do corpo, ou undefined se não der para ler. */
function tryParse(raw) {
  try {
    return parseJson(raw.toString('utf8'), MAX_RPC_ITEMS);
  } catch {
    return undefined;
  }
}

/** Origem sanitizada do servidor para o snippet de watch das instruções (nunca injeta a chave em claro). */
function safeBaseOrigin(req, listenHost, port) {
  const protoHeader = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase();
  const rawHost = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
  const host = SAFE_HOST_RE.test(rawHost) ? rawHost : `${listenHost === '0.0.0.0' || listenHost === '::' ? '127.0.0.1' : listenHost}:${port}`;
  // http só para quem chegou direto (loopback, ou Host com a porta deste servidor na rede); o resto é um proxy na
  // frente: https, para a espera nunca mandar a chave em claro. Um X-Forwarded-Proto: http não muda isso: com dois
  // proxies em fila, o de dentro só vê o http do de fora
  const hostPort = Number(/:(\d+)$/.exec(host)?.[1]);
  const isDirect = LOOPBACK_RE.test(host) || (!LOOPBACK_RE.test(listenHost) && hostPort === port);
  const proto = protoHeader !== 'https' && isDirect ? 'http' : 'https';
  return `${proto}://${host}`;
}

/**
 * Espera remota em bash: cada chamada dura até 55 s (seguro atrás de túneis) e volta vazia (204) sem mensagem,
 * então o laço repete por ~30 min; sai antes com mensagem ou com erro que o --retry não resolve (ex.: 401).
 * A chave vai pela entrada padrão (printf é interno do bash): no argv do curl, outro usuário da máquina a leria.
 */
export function remoteWatchCommand(baseOrigin) {
  const url = `${baseOrigin}/api/watch?agent=<effective_name>&timeout=55&after_id=0`;
  return `for i in $(seq 33); do r=$(printf 'Authorization: Bearer %s\\n' "$AGENT_BUS_TOKEN" | curl -fsS --retry 8 --retry-connrefused -H @- "${url}") || break; [ -n "$r" ] && printf '%s\\n' "$r" && break; done`;
}
const REMOTE_WATCH_HOW = 'em bash, com a sua chave em AGENT_BUS_TOKEN no ambiente';
const REMOTE_WATCH_EXIT =
  'Ele sai quando chega mensagem (exceto note), com erro do curl, ou sem saída após ~30 min (rearme se ainda esperar). Se deixou não lidas de propósito, rearme trocando o 0 de after_id pelo id que ele imprimiu em --after-id.';

/**
 * Cria e inicia o servidor MCP Streamable HTTP + /api/watch + /api/check.
 * @param {object} opts
 * @param {import('./db.js').AgentBusDB} opts.db
 * @param {number} [opts.port]
 * @param {string} [opts.host]
 * @param {() => ReturnType<import('./peers.js').loadPeers>} [opts.peersLoader]
 * @param {number} [opts.sessionTtlMs] inatividade máxima de uma sessão HTTP sem chamadas nem SSE aberto
 * @param {number} [opts.sseUpgradeAfterMs] tempo até promover um POST lento que aceita SSE para text/event-stream
 * @param {number} [opts.sseKeepAliveMs]
 * @param {number} [opts.pollMs]
 * @param {number} [opts.watchPollMs]
 * @param {number} [opts.progressIntervalMs]
 * @param {number} [opts.claimWaitMs] espera máxima de um claim do worker sem run
 * @param {{ name: string, version: string }} [opts.serverInfo]
 * @param {string | null} [opts.callerKey]
 * @param {object} [opts.limits] limites por chave (testes; veja PeerBudget e FairTurn)
 * @param {(...a: any[]) => void} [opts.log]
 */
export async function createMcpHttpServer({
  db,
  port = 8766,
  host = '127.0.0.1',
  peersLoader = createPeersLoader(db.path),
  sessionTtlMs = 30 * 60_000,
  sseUpgradeAfterMs = 800,
  sseKeepAliveMs = 15_000,
  heartbeatIntervalMs = 10_000,
  pollMs = 150,
  watchPollMs = 400,
  progressIntervalMs = 10_000,
  claimWaitMs,
  serverInfo = { name: 'agent-bus', version: '0.1.0' },
  callerKey = null,
  limits,
  log = () => {},
}) {
  const initialPeers = peersLoader();
  if (!initialPeers.exists || initialPeers.peers.size === 0) {
    throw new BusError(
      `Nenhum peer configurado em ${initialPeers.file}. Gere uma chave com: node src/cli.js --new-peer-key <nome>`,
      'no_peers',
    );
  }

  /** @type {Map<string, any>} sessionId → HttpSession */
  const sessions = new Map();
  /** Esperas em andamento em /api/watch: { peerId, target, peer, res }. */
  const watches = new Set();
  const sockets = new Set();
  let listeningPort = port;
  let stopping = false;

  const send = (res, status, body, headers = {}) => {
    const isJson = body !== '' && typeof body !== 'string' && !Buffer.isBuffer(body);
    const payload = isJson ? JSON.stringify(body) : body;
    cutUnreadBody(res);
    res.writeHead(status, {
      ...(payload !== '' ? { 'Content-Type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8' } : {}),
      ...headers,
    });
    res.end(payload);
  };

  /** Sem o arquivo também é erro: pode ser um editor no meio da gravação, e ninguém deve ouvir que a chave dele não vale mais. */
  const readPeers = () => {
    const cfg = peersLoader();
    if (!cfg.exists) throw new Error(`${cfg.file} não existe`);
    return cfg;
  };
  /** O motivo exato fica no log: ele cita outras entradas, caminhos e trechos do arquivo. */
  const loadPeersForRequest = () => {
    try {
      return readPeers();
    } catch (err) {
      log('peers.json inválido em tempo de execução:', err?.message ?? err);
      throw new BusError('Configuração de peers inválida no servidor (use --check-peers).', 'invalid_peers');
    }
  };

  const hasKey = (cfg, peer) => cfg.peers.get(peer.id)?.hash === peer.hash;
  /**
   * A chave deste pedido saiu do peers.json, ou mudou, desde que ele entrou? Arquivo ilegível ou ausente não conta: pode ser um
   * editor no meio da gravação. Se ele foi mesmo apagado, a manutenção encerra tudo em segundos.
   */
  const isRevoked = (peer) => {
    try {
      return !hasKey(readPeers(), peer);
    } catch {
      return false;
    }
  };
  const sendUnauthorized = (res, error) => send(res, 401, { error }, { 'WWW-Authenticate': 'Bearer realm="agent-bus"' });

  const gate = new PeerGate({ send, limits, log });
  const workerRoutes = createWorkerRoutes({ db, peersLoader: loadPeersForRequest, send, gate, claimWaitMs, pollMs: watchPollMs });

  const writeSseChunk = (res, chunk) => {
    if (res.destroyed || res.writableEnded) return false;
    if (res.writableLength > SSE_MAX_BUFFERED) {
      res.destroy();
      return false;
    }
    res.write(chunk);
    return true;
  };

  async function closeSession(session, why) {
    if (!session || session.closed) return;
    session.closed = true;
    sessions.delete(session.id);
    session.log(`sessão HTTP ${session.id.slice(0, 8)} (${session.peerId}) encerrada: ${why}`);
    for (const s of session.getStreams) {
      try {
        s.end();
      } catch {
        /* nada */
      }
    }
    session.getStreams.clear();
    session.mcp.abortAll();
    for (const r of session.responders.values()) r.abort();
    session.responders.clear();
    session.progressResponders.clear();
    try {
      await session.mcp.drain(6_000);
    } catch {
      /* nada */
    }
    try {
      await db.withTransactionAsync(() => db.shutdownBrokerTx(session.broker.broker_id));
    } catch (err) {
      log('falha ao marcar broker HTTP offline:', err?.message ?? err);
    }
  }

  function evictOrCheckQuota(peerId) {
    const ofPeer = [...sessions.values()].filter((s) => s.peerId === peerId && !s.closed);
    if (ofPeer.length >= MAX_SESSIONS_PER_PEER) {
      const idle = ofPeer
        .filter((s) => s.responders.size === 0 && s.busSession.waiters.size === 0)
        .sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
      if (!idle) return false;
      closeSession(idle, 'cota de sessões do peer atingida (reciclando a mais ociosa)');
    }
    if (sessions.size >= MAX_SESSIONS_TOTAL) {
      const idleAny = [...sessions.values()]
        .filter((s) => !s.closed && s.responders.size === 0 && s.busSession.waiters.size === 0)
        .sort((a, b) => a.lastSeenAt - b.lastSeenAt)[0];
      if (!idleAny) return false;
      closeSession(idleAny, 'cota global de sessões HTTP atingida');
    }
    return true;
  }

  function createSession(peer, req) {
    const id = randomBytes(24).toString('hex');
    // sem INSERT aqui: a espera síncrona pelo lock pararia o hub. O heartbeat e o register_agent criam a linha.
    const broker = newBroker(process.pid, db.now());
    const peerLog = gate.logOf(peer.id);
    const busSession = new BusSession(db, broker, {
      owner: peer.id,
      namePrefix: peer.prefix,
      allowStartAgent: peer.allowStartAgent,
      isRevoked: () => isRevoked(peer),
      callerKey: peer.allowStartAgent ? callerKey ?? undefined : undefined,
      pollMs,
      progressIntervalMs,
      beforeSend: (bytes) => gate.countSend(peer.id, bytes),
      turn: (signal) => gate.turns.take(peer.id, { signal }),
      log: peerLog,
    });
    const responders = new Map();
    const progressResponders = new Map();
    const getStreams = new Set();

    const routeOut = (outMsg, onLost) => {
      if (outMsg && Object.hasOwn(outMsg, 'id') && outMsg.id !== null) {
        responders.get(outMsg.id)?.onFinal(outMsg, onLost);
        return;
      }
      if (outMsg?.method === 'notifications/progress') {
        const tok = outMsg.params?.progressToken;
        const r = tok !== undefined ? progressResponders.get(tok) : undefined;
        if (r && r.onProgress(outMsg)) return;
      }
      // fallback: notificações sem POST SSE associado vão para eventuais streams GET /mcp abertos
      if (getStreams.size) {
        const chunk = `event: message\ndata: ${JSON.stringify(outMsg)}\n\n`;
        for (const res of getStreams) writeSseChunk(res, chunk);
      }
    };

    const baseOrigin = safeBaseOrigin(req, host, listeningPort);
    const mcp = new McpServer({
      serverInfo,
      instructions: buildInstructions({ watchCommand: remoteWatchCommand(baseOrigin), watchHow: REMOTE_WATCH_HOW, watchExit: REMOTE_WATCH_EXIT }),
      tools: peer.allowStartAgent ? TOOL_DEFINITIONS : RUN_TOOL_DEFINITIONS,
      callTool: (name, args, ctx) => busSession.call(name, args, ctx),
      send: routeOut,
      log: peerLog,
    });

    const session = {
      id,
      peerId: peer.id,
      peerHash: peer.hash,
      broker,
      busSession,
      mcp,
      log: peerLog,
      responders,
      progressResponders,
      getStreams,
      waiting: 0, // pedidos que chegaram e ainda não tiveram a vez
      arrived: 0, // pedidos que já chegaram
      cancelled: new Map(), // id cancelado antes da vez → quando o cancelamento chegou, na ordem dos pedidos
      lastSeenAt: Date.now(),
      closed: false,
      /** A chamada cancelada antes da vez não pode começar: marcaria como lidas mensagens que ninguém vai receber. */
      cancelWaiting(callId, order) {
        if (this.waiting && isId(callId) && !this.responders.has(callId) && this.cancelled.size < MAX_CANCELLED) this.cancelled.set(callId, order);
      },
      touch() {
        this.lastSeenAt = Date.now();
        if (!this.busSession.names.size) return; // sem nome registrado, a sessão não precisa de linha em brokers
        try {
          this.busSession.heartbeat();
        } catch (err) {
          this.log('falha no heartbeat HTTP:', err?.message ?? err);
        }
      },
    };
    sessions.set(id, session);
    peerLog(`nova sessão HTTP ${id.slice(0, 8)} peer=${peer.id} prefix=${peer.prefix} broker=${broker.broker_id}`);
    return session;
  }

  /** A sessão foi aberta com a configuração atual do peer? (chave, prefixo e permissão ficam fixos nela) */
  const matchesPeer = (session, peer) =>
    session.peerHash === peer.hash && session.busSession.namePrefix === peer.prefix && session.busSession.allowStartAgent === peer.allowStartAgent;

  /**
   * Brokers dos agentes vigiados: esperar em /api/watch é usar a sessão dona do agente, e sem isto o TTL a encerraria no
   * meio da espera. Uma consulta por alvo distinto, sem multiplicar por sessões nem por nomes.
   */
  function watchedBrokers(list) {
    const ids = new Set();
    const seen = new Set();
    for (const { peerId, target } of list) {
      const key = target.agent ?? `@${target.provider}|${peerId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rows = target.agent !== undefined
        ? [db.getAgent(target.agent)].filter((r) => (r?.owner || 'local') === peerId) // o de outra pessoa ainda vai ser recusado
        : db.stmt('SELECT DISTINCT broker_id FROM agents WHERE owner = ? AND provider = ?').all(peerId, target.provider);
      for (const row of rows) if (row?.broker_id) ids.add(row.broker_id);
    }
    return ids;
  }

  function lookupOwnedSession(req, res, peer) {
    const sid = req.headers['mcp-session-id'];
    if (!sid || typeof sid !== 'string') {
      send(res, 400, { error: 'Falta o header Mcp-Session-Id (chame initialize primeiro).' });
      return null;
    }
    const session = sessions.get(sid);
    if (!session || session.closed || session.peerId !== peer.id || !matchesPeer(session, peer)) {
      if (session && session.peerId === peer.id && !matchesPeer(session, peer)) {
        closeSession(session, 'chave ou permissões do peer mudaram');
      }
      send(res, 404, { error: 'Sessão MCP não encontrada ou expirada; refaça o initialize.' });
      return null;
    }
    return session;
  }

  async function handleMcpPost(req, res, peer) {
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
      return send(res, 415, { error: 'use Content-Type: application/json' });
    }
    const found = sessions.get(req.headers['mcp-session-id']);
    const own = found?.peerId === peer.id ? found : undefined;
    if (own) own.waiting++;
    const order = own ? ++own.arrived : 0;
    let msg;
    try {
      const raw = await gate.readBody(peer.id, req, res, { maxBytes: MAX_BODY_BYTES, maxItems: MAX_RPC_ITEMS });
      if (raw.length <= SMALL_BODY_BYTES) msg = tryParse(raw);
      await gate.turn(peer.id, res, { isFirst: msg?.method === 'notifications/cancelled' });
      msg ??= tryParse(raw);
      if (hasValidId(msg) && own?.cancelled.get(msg.id) > order) return send(res, 204, '', { 'Mcp-Session-Id': own.id });
    } finally {
      if (own && !--own.waiting) own.cancelled.clear();
    }
    if (msg === undefined) return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: ERR.PARSE, message: 'Parse error' } });
    if (Array.isArray(msg)) {
      return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: ERR.INVALID_REQUEST, message: 'Batch JSON-RPC não é suportado.' } });
    }

    const sid = req.headers['mcp-session-id'];
    const isInit = Boolean(msg && typeof msg === 'object' && msg.jsonrpc === '2.0' && msg.method === 'initialize' && hasValidId(msg));
    let session;
    if (!sid && isInit) {
      if (!evictOrCheckQuota(peer.id)) throw gate.limit(peer.id, 'Limite de sessões MCP simultâneas atingido; encerre sessões antigas.', 10);
      session = createSession(peer, req);
    } else {
      session = lookupOwnedSession(req, res, peer);
      if (!session) return;
    }
    session.touch();

    // Notificações válidas (ex.: notifications/initialized, notifications/cancelled) ou respostas do cliente → 202 Accepted
    if (msg && typeof msg === 'object' && msg.jsonrpc === '2.0' && !Object.hasOwn(msg, 'id')) {
      if (typeof msg.method === 'string' || Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) {
        if (msg.method === 'notifications/cancelled') session.cancelWaiting(msg.params?.requestId, order);
        await session.mcp.handle(msg);
        return send(res, 202, '', { 'Mcp-Session-Id': session.id });
      }
    }

    // Request JSON-RPC inválida (sem method, id: null, etc.)
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !hasValidId(msg)) {
      const id = hasValidId(msg) ? msg.id : null;
      return send(
        res,
        400,
        { jsonrpc: '2.0', id, error: { code: ERR.INVALID_REQUEST, message: 'Invalid Request' } },
        { 'Mcp-Session-Id': session.id },
      );
    }

    const reqId = msg.id;
    // id duplicado em voo na mesma sessão: rejeita sem sobrescrever o responder da chamada original
    if (session.responders.has(reqId)) {
      return send(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: reqId,
          error: { code: ERR.INVALID_REQUEST, message: `id ${JSON.stringify(reqId)} já está em uso por outra request em andamento.` },
        },
        { 'Mcp-Session-Id': session.id },
      );
    }

    const acceptsSse = /\btext\/event-stream\b/i.test(req.headers.accept ?? '');
    const rawProgressTok = msg.params?._meta?.progressToken;
    const progressTok = isProgressToken(rawProgressTok) && !session.progressResponders.has(rawProgressTok) ? rawProgressTok : undefined;

    await new Promise((resolve) => {
      let finished = false;
      let isSse = false;
      let upgradeTimer = null;
      let keepAliveTimer = null;

      const cleanup = () => {
        if (upgradeTimer) clearTimeout(upgradeTimer);
        if (keepAliveTimer) clearInterval(keepAliveTimer);
        upgradeTimer = null;
        keepAliveTimer = null;
        session.responders.delete(reqId);
        if (progressTok !== undefined) session.progressResponders.delete(progressTok);
      };

      const startSse = () => {
        if (isSse || finished || res.headersSent) return;
        isSse = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'Mcp-Session-Id': session.id,
        });
        writeSseChunk(res, ': stream-open\n\n');
        keepAliveTimer = setInterval(() => {
          if (writeSseChunk(res, ': keep-alive\n\n')) session.touch();
        }, sseKeepAliveMs);
        keepAliveTimer.unref?.();
      };

      /** Fim sem a resposta da ferramenta: a chave saiu do peers.json, ou a sessão acabou. */
      const endEarly = (revoked = isRevoked(peer)) => {
        const error = revoked ? KEY_REVOKED : 'sessão encerrada';
        if (!isSse) return revoked ? sendUnauthorized(res, error) : send(res, 503, { error });
        // o status já saiu: sem uma resposta JSON-RPC, o cliente esperaria até o prazo dele
        writeSseChunk(res, `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { code: ERR.INVALID_REQUEST, message: error } })}\n\n`);
        res.end();
      };

      if (acceptsSse && msg.method !== 'initialize' && sseUpgradeAfterMs > 0) {
        upgradeTimer = setTimeout(startSse, sseUpgradeAfterMs);
        upgradeTimer.unref?.();
      }

      const responder = {
        onProgress(progressMsg) {
          if (finished || !acceptsSse) return false;
          startSse();
          session.touch();
          return writeSseChunk(res, `event: message\ndata: ${JSON.stringify(progressMsg)}\n\n`);
        },
        onFinal(replyMsg, onLost) {
          if (finished) return;
          finished = true;
          cleanup();
          if (isRevoked(peer)) {
            gate.discard(session.peerId, onLost);
            endEarly(true);
            return resolve();
          }
          const json = JSON.stringify(replyMsg);
          const body = Buffer.from(isSse ? `event: message\ndata: ${json}\n\n` : json);
          const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Mcp-Session-Id': session.id };
          gate.deliver(session.peerId, res, 200, body, headers, onLost);
          resolve();
        },
        abort() {
          if (finished) return;
          finished = true;
          cleanup();
          try {
            endEarly();
          } catch {
            /* nada */
          }
          resolve();
        },
      };

      session.responders.set(reqId, responder);
      if (progressTok !== undefined) session.progressResponders.set(progressTok, responder);

      res.on('close', () => {
        if (finished) return;
        finished = true;
        cleanup();
        // cliente fechou o socket durante a chamada: cancela para devolver eventual claim a não lido
        session.mcp
          .handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: reqId, reason: 'conexão HTTP fechada' } })
          .catch(() => {});
        resolve();
      });

      session.mcp.handle(msg).then(() => {
        // se a request foi cancelada (ex.: via notifications/cancelled em outro POST), o McpServer não manda reply (spec SHOULD NOT)
        if (!finished && !session.mcp.inflight.has(reqId)) {
          finished = true;
          cleanup();
          if (!res.headersSent) send(res, 204, '', { 'Mcp-Session-Id': session.id });
          else res.end();
          resolve();
        }
      });
    });
  }

  function handleMcpGet(req, res, peer) {
    const session = lookupOwnedSession(req, res, peer);
    if (!session) return;
    if (!/\btext\/event-stream\b/i.test(req.headers.accept ?? '')) {
      return send(res, 406, { error: 'GET /mcp exige Accept: text/event-stream' });
    }
    if (session.getStreams.size >= MAX_GET_SSE_PER_SESSION) {
      return send(res, 429, { error: `Máximo de ${MAX_GET_SSE_PER_SESSION} streams SSE por sessão` });
    }
    session.touch();
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'Mcp-Session-Id': session.id,
    });
    res.write(': connected\n\n');
    session.getStreams.add(res);
    req.on('close', () => {
      session.getStreams.delete(res);
    });
  }

  async function handleMcpDelete(req, res, peer) {
    const session = lookupOwnedSession(req, res, peer);
    if (!session) return;
    await closeSession(session, 'DELETE /mcp');
    return send(res, 204, '');
  }

  function parseQueryInt(url, name, min, max, def) {
    const raw = url.searchParams.get(name);
    if (raw === null || raw === '') return def;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      throw new BusError(`Parâmetro '${name}' inválido: use inteiro de ${min} a ${max}.`, 'invalid_argument');
    }
    return n;
  }

  async function handleApiWatch(req, res, url, peer) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET' });
    let target;
    let afterId;
    let timeoutS;
    let debounceMs;
    try {
      target = checkTarget({
        agent: url.searchParams.get('agent') ?? undefined,
        provider: url.searchParams.get('provider') ?? undefined,
      });
      afterId = parseQueryInt(url, 'after_id', 0, Number.MAX_SAFE_INTEGER, 0);
      timeoutS = parseQueryInt(url, 'timeout', 1, 90, 55);
      debounceMs = parseQueryInt(url, 'debounce_ms', 0, 10_000, 1_500);
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
    if ([...watches].filter((w) => w.peerId === peer.id).length >= MAX_WATCHES_PER_PEER) {
      throw gate.limit(peer.id, `Máximo de ${MAX_WATCHES_PER_PEER} esperas simultâneas em /api/watch por chave.`, 10);
    }
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const watch = { peerId: peer.id, target, peer, res };
    watches.add(watch);
    try {
      const watched = watchedBrokers([watch]);
      for (const s of sessions.values()) if (watched.has(s.broker.broker_id)) s.lastSeenAt = Date.now();
      const result = await runWatch({
        db: db.db,
        target,
        timeoutMs: timeoutS * 1_000,
        debounceMs,
        afterId,
        pollMs: watchPollMs,
        heartbeatTtlMs: db.heartbeatTtlMs,
        owner: peer.id,
        namePrefix: peer.prefix,
        rethrowForbidden: true,
        signal: ac.signal,
        turn: () => gate.turns.take(peer.id, { signal: ac.signal }),
      });
      if (ac.signal.aborted || res.writableEnded) return;
      if (isRevoked(peer)) return sendUnauthorized(res, KEY_REVOKED);
      if (result.code === EXIT.MESSAGE) {
        return send(res, 200, result.output, {
          'X-Bus-Exit': '0',
          'X-Bus-Max-Id': String(result.maxId ?? 0),
        });
      }
      if (result.code === EXIT.TIMEOUT) {
        return send(res, 204, '', { 'X-Bus-Exit': '3' });
      }
      return send(res, 500, { error: result.error?.message ?? 'falha no watch' });
    } catch (err) {
      if (ac.signal.aborted || err?.name === 'AbortError') return;
      if (err?.code === 'forbidden_target') return send(res, 403, { error: err.message, code: err.code });
      throw err;
    } finally {
      watches.delete(watch);
    }
  }

  async function handleApiCheck(req, res, url, peer) {
    if (req.method !== 'GET' && req.method !== 'POST') {
      return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'GET, POST' });
    }
    let target;
    let format;
    try {
      target = checkTarget({
        agent: url.searchParams.get('agent') ?? undefined,
        provider: url.searchParams.get('provider') ?? undefined,
      });
      format = url.searchParams.get('format') || 'plain';
      if (!FORMATS.includes(format)) throw new Error(`format inválido: ${format} (use ${FORMATS.join(', ')})`);
    } catch (err) {
      return send(res, 400, { error: err.message });
    }
    let hookInput = {};
    if (req.method === 'POST') {
      const raw = await gate.readBody(peer.id, req, res, { maxBytes: MAX_CHECK_BODY_BYTES, maxItems: MAX_RPC_ITEMS });
      await gate.turn(peer.id, res);
      const parsed = raw.length ? tryParse(raw) : {};
      if (parsed === undefined) return send(res, 400, { error: 'JSON inválido' });
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) hookInput = parsed;
    } else if (url.searchParams.has('invocation_num')) {
      hookInput = { invocationNum: url.searchParams.get('invocation_num') };
    }
    if (!hasKey(loadPeersForRequest(), peer)) return sendUnauthorized(res, KEY_REVOKED); // o corpo pode ter demorado a chegar
    try {
      const { output } = runCheck({
        db: db.db,
        target,
        format,
        hookInput,
        heartbeatTtlMs: db.heartbeatTtlMs,
        owner: peer.id,
        namePrefix: peer.prefix,
        rethrowForbidden: true,
      });
      const type = format === 'plain' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8';
      return send(res, 200, output, { 'Content-Type': type, 'X-Bus-Exit': '0' });
    } catch (err) {
      if (err?.code === 'forbidden_target') return send(res, 403, { error: err.message, code: err.code });
      throw err;
    }
  }

  async function handler(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    if (stopping) return send(res, 503, { error: 'servidor encerrando' });
    if (hasTooManyHeaders(req)) return send(res, 431, { error: `Cabeçalhos demais (máximo de ${MAX_HEADERS}).` });
    if (req.httpVersion === '1.1' && req.headers.host === undefined) return send(res, 400, { error: 'Falta o header Host' });
    // o corpo de um GET não teria quem o lesse: chegaria fora da vez e da conta da chave, por quanto tempo a resposta durasse
    if (req.method !== 'POST' && hasBody(req)) return send(res, 400, { error: `${req.method} não aceita corpo` });

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(res, 400, { error: 'URL inválida' });
    }

    // a spec do Streamable HTTP manda conferir: quem manda Origin é navegador, e nenhum cliente do bus é página da web
    if (req.headers.origin !== undefined) return send(res, 403, { error: 'Pedido com Origin recusado: este servidor não atende páginas da web.' });

    let peersCfg;
    try {
      peersCfg = loadPeersForRequest();
    } catch (err) {
      return send(res, 503, { error: err.message });
    }

    if (isRunPath(url.pathname)) return workerRoutes.handleRun(req, res, url); // autentica pelo lease do run

    const peer = authenticateBearerHeader(peersCfg, req.headers.authorization);
    if (!peer) return sendUnauthorized(res, 'Não autenticado: informe Authorization: Bearer <chave>.');

    if (peer.allowWorker !== isWorkerPath(url.pathname)) return send(res, 403, { error: 'Esta chave não dá acesso a esta rota.' });
    gate.open(peer.id, res);
    // quem manda corpo espera a vez depois de ele chegar: é ali que começa o trabalho
    if (req.method !== 'POST') await gate.turn(peer.id, res);
    if (peer.allowWorker) return workerRoutes.handleWorker(req, res, url, peer);

    if (url.pathname === '/mcp') {
      if (hasUnknownVersion(req)) return send(res, 400, { error: `MCP-Protocol-Version não suportada (use ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}).` });
      if (req.method === 'POST') return handleMcpPost(req, res, peer);
      if (req.method === 'GET') return handleMcpGet(req, res, peer);
      if (req.method === 'DELETE') return handleMcpDelete(req, res, peer);
      return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST, GET, DELETE' });
    }
    if (url.pathname === '/api/watch') return handleApiWatch(req, res, url, peer);
    if (url.pathname === '/api/check') return handleApiCheck(req, res, url, peer);

    return send(res, 404, { error: 'Not Found' });
  }

  // Manutenção periódica: expira sessões HTTP ociosas, derruba peers revogados, manda keep-alive nos GET SSE
  // e reconcilia runs mortos.
  let sinceSseKeepAlive = 0;
  let wasMissing = false;
  const maintain = () => {
    const now = Date.now();
    const pushKeepAlive = (sinceSseKeepAlive += heartbeatIntervalMs) >= sseKeepAliveMs;
    if (pushKeepAlive) sinceSseKeepAlive = 0;

    let peersCfg = null;
    try {
      const cfg = peersLoader();
      if (cfg.exists || wasMissing) peersCfg = cfg; // ausente em duas voltas seguidas: foi mesmo apagado
      wasMissing = !cfg.exists;
    } catch {
      /* erro já aparece nas requests; não derruba sessões por erro de digitação temporário */
    }

    const watched = watchedBrokers(watches);
    for (const s of [...sessions.values()]) {
      if (s.closed) continue;
      if (peersCfg) {
        const current = peersCfg.peers.get(s.peerId);
        if (!current || !matchesPeer(s, current)) {
          closeSession(s, 'peer removido, ou chave/permissões trocadas em peers.json').catch(() => {});
          continue;
        }
      }
      if (s.getStreams.size > 0) {
        if (pushKeepAlive) {
          let aliveStreams = 0;
          for (const stream of [...s.getStreams]) {
            if (writeSseChunk(stream, ': keep-alive\n\n')) aliveStreams++;
            else s.getStreams.delete(stream);
          }
          if (aliveStreams > 0) s.lastSeenAt = now;
        } else {
          s.lastSeenAt = now;
        }
      }
      if (s.responders.size > 0 || watched.has(s.broker.broker_id)) s.lastSeenAt = now;

      if (now - s.lastSeenAt > sessionTtlMs) {
        closeSession(s, `inativa por mais de ${Math.round(sessionTtlMs / 1000)} s`).catch(() => {});
        continue;
      }
      try {
        if (s.busSession.names.size) s.busSession.heartbeat();
      } catch (err) {
        log('falha no heartbeat da sessão HTTP:', err?.message ?? err);
      }
    }

    if (peersCfg) {
      workerRoutes.closeRevoked(peersCfg).catch(() => {});
      for (const w of watches) {
        if (hasKey(peersCfg, w.peer)) continue;
        watches.delete(w);
        sendUnauthorized(w.res, KEY_REVOKED); // fechar a resposta encerra a espera
      }
    }
    if (db.anyRunnerDead()) {
      db.withTransactionAsync(() => db.reconcileRunsTx()).catch(() => {});
    }
  };
  const maintenance = setInterval(() => {
    try {
      maintain();
    } catch (err) {
      log('falha na manutenção do --http:', err?.message ?? err); // uma leitura do banco que falha não pode derrubar o hub
    }
  }, heartbeatIntervalMs);
  maintenance.unref?.();

  const onRequest = oneAtATime((req, res) => handler(req, res).catch((err) => gate.fail(res, err)));
  // Todo pedido passa por aqui, até o de quem não tem chave. Sem `Host`, o Node responderia 400 sozinho a cada um dos milhares
  // que cabem num bloco; com um `Expect` desconhecido, 417, e leria o resto do corpo sem limite.
  const server = http.createServer({ requireHostHeader: false }, onRequest);
  server.on('checkExpectation', onRequest);
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  listeningPort = server.address().port;
  const shownHost = host.includes(':') ? `[${host}]` : host;

  return {
    server,
    port: listeningPort,
    host,
    mcpUrl: `http://${shownHost}:${listeningPort}/mcp`,
    sessions,
    async close() {
      if (stopping) return;
      stopping = true;
      clearInterval(maintenance);
      // antes de tudo, não aceita mais conexões: as que chegassem durante o encerramento o segurariam
      const closed = new Promise((r) => server.close(() => r()));
      gate.close();
      await Promise.allSettled([...sessions.values()].map((s) => closeSession(s, 'shutdown do servidor')));
      server.closeAllConnections?.();
      for (const s of sockets) s.destroy();
      await gate.drain(6_000);
      await closed;
    },
  };
}
