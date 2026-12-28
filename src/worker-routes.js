// Rotas do --http para o worker remoto. Duas credenciais, cada uma com as próprias rotas:
//   /api/worker/*   chave do worker (allow_worker em peers.json)
//   /api/run/<id>/* lease daquele run, que só o runner dele conhece
import { setTimeout as sleep } from 'node:timers/promises';
import { BusError, LIMITS, RUN_ACTIVE, RUN_FINAL, WORKER_REASONS, runLogPath } from './db.js';
import { MAX_WORKER_ITEMS, parseJson } from './json-limit.js';
import { LOG_CHUNK_BYTES, LOG_FILE_MAX_BYTES, appendRunLog } from './run-log.js';
import { normalizeCatalog } from './worker-catalog.js';
import { beatTx, claimTx, closeRevokedTx, finishTx, hasPendingRun, helloTx, revokedRuns, runAssignment, runByLease, startedTx, touchWorkerTx } from './worker-runs.js';

export const WORKER_PROTOCOL = 1;
export const CLAIM_WAIT_MS = 25_000;
const TOUCH_MS = 10_000;
const MAX_SMALL_BODY = 256 * 1024;
const MAX_FINISH_BODY = 4 * 1024 * 1024; // resposta no limite de `body`, com folga para os escapes do JSON
const INSTANCE_RE = /^[A-Za-z0-9_-]{8,64}$/;
const LEASE_RE = /^Bearer\s+([A-Za-z0-9_-]{32,128})\s*$/i;
const HASH_RE = /^[0-9a-f]{64}$/;
const RUN_PATH_RE = /^\/api\/run\/([1-9]\d{0,14})(?:\/(started|beat|finish|log))?$/;
const HTTP_STATUS = { invalid_argument: 400, invalid_catalog: 400, protocol_mismatch: 400, worker_conflict: 409, busy: 503, invalid_peers: 503, revoked: 401 };

export const isRunPath = (pathname) => pathname.startsWith('/api/run/');
export const isWorkerPath = (pathname) => pathname.startsWith('/api/worker/');

const invalid = (msg) => new BusError(msg, 'invalid_argument');

function checkInstance(v) {
  if (typeof v !== 'string' || !INSTANCE_RE.test(v)) throw invalid('instance_id inválido.');
  return v;
}

function checkFinish(body) {
  const { status, exit_code: exitCode = null, reply = null, reason = null } = body;
  if (!RUN_FINAL.includes(status)) throw invalid(`status deve ser um de ${RUN_FINAL.join(', ')}.`);
  if (exitCode !== null && !Number.isSafeInteger(exitCode)) throw invalid('exit_code deve ser inteiro.');
  if (reply !== null && (typeof reply !== 'string' || reply.length > LIMITS.body)) throw invalid(`reply deve ser texto de até ${LIMITS.body} caracteres.`);
  if (reply && status !== 'done') throw invalid('reply só acompanha status "done".');
  if (reason !== null && (status === 'done' || !WORKER_REASONS.includes(reason))) throw invalid(`reason só em falha, e um de ${WORKER_REASONS.join(', ')}.`);
  return { status, exitCode, reply, reason };
}

/**
 * @param {object} opts
 * @param {import('./db.js').AgentBusDB} opts.db
 * @param {() => { peers: Map<string, any> }} opts.peersLoader
 * @param {(res: any, status: number, body: any, headers?: object) => void} opts.send
 * @param {import('./peer-gate.js').PeerGate} opts.gate
 */
export function createWorkerRoutes({ db, peersLoader, send, gate, claimWaitMs = CLAIM_WAIT_MS, pollMs = 400 }) {
  const allowedIn = (cfg) => (workerId) => Boolean(cfg.peers.get(workerId)?.allowWorker);
  const allowedNow = () => allowedIn(peersLoader());
  /** Transação que pede a vez de novo se precisar esperar a trava do banco. */
  const txOf = (workerId, fn, signal) => db.withTransactionAsync(fn, { signal, turn: () => gate.turns.take(workerId, { signal }) });
  /** A chave pode sair do peers.json, ou mudar, enquanto o corpo chega ou o claim espera: quem tem a antiga não toma o lugar do worker. */
  const assertKey = (peer) => {
    const current = peersLoader().peers.get(peer.id);
    if (!current?.allowWorker || current.hash !== peer.hash) throw new BusError('Chave do worker revogada.', 'revoked');
  };
  const keyTx = (peer, fn, signal) =>
    txOf(
      peer.id,
      () => {
        assertKey(peer);
        return fn();
      },
      signal,
    );

  /** Corpo JSON de um pedido, já na vez da chave. */
  async function readBody(workerId, req, res, maxBytes) {
    const raw = await gate.readBody(workerId, req, res, { maxBytes, maxItems: MAX_WORKER_ITEMS });
    await gate.turn(workerId, res);
    let body;
    try {
      body = parseJson(raw.toString('utf8') || '{}', MAX_WORKER_ITEMS);
    } catch {
      throw invalid('JSON inválido.');
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) throw invalid('o corpo deve ser um objeto JSON.');
    return body;
  }

  /** Erro de regra vira resposta com o código dele; o resto sobe para o servidor. */
  async function reply(workerId, res, fn) {
    try {
      const [status, body] = await fn();
      if (res.destroyed) return;
      if (!body) return send(res, status, '');
      // a tarefa de um run pode ter o tamanho de uma mensagem
      await gate.deliver(workerId, res, status, Buffer.from(JSON.stringify(body)), { 'Content-Type': 'application/json; charset=utf-8' });
    } catch (err) {
      const status = err instanceof BusError && !res.destroyed ? HTTP_STATUS[err.code] : undefined;
      if (!status) throw err;
      send(res, status, { error: err.message, code: err.code });
    }
  }

  async function hello(req, res, peer) {
    const body = await readBody(peer.id, req, res, MAX_SMALL_BODY);
    if (body.protocol !== WORKER_PROTOCOL) throw new BusError(`Protocolo do worker incompatível: este servidor fala o ${WORKER_PROTOCOL}.`, 'protocol_mismatch');
    const version = typeof body.version === 'string' ? body.version.slice(0, 40) : '';
    const instanceId = checkInstance(body.instance_id);
    const catalog = normalizeCatalog(body.catalog);
    await keyTx(peer, () => helloTx(db, { workerId: peer.id, instanceId, version, catalog, takeover: body.takeover === true }));
    return [200, { worker: peer.id, protocol: WORKER_PROTOCOL }];
  }

  /** Só os campos usados: o corpo inteiro não pode ficar na memória durante a espera do claim. */
  async function claimArgs(req, res, peer) {
    const { instance_id: instanceId, lease_hash: leaseHash } = await readBody(peer.id, req, res, MAX_SMALL_BODY);
    const who = { workerId: peer.id, instanceId: checkInstance(instanceId) };
    if (typeof leaseHash !== 'string' || !HASH_RE.test(leaseHash)) throw invalid('lease_hash deve ser o SHA-256 em hex do lease.');
    return { who, leaseHash };
  }

  async function claim(req, res, peer) {
    const { who, leaseHash } = await claimArgs(req, res, peer);
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    const tx = (fn) => keyTx(peer, fn, ac.signal);
    const tryClaim = () => tx(() => claimTx(db, { ...who, leaseHash }));

    const start = performance.now();
    let touched = start;
    let runId = await tryClaim();
    while (runId === null && performance.now() - start < claimWaitMs) {
      await sleep(pollMs, undefined, { signal: ac.signal });
      assertKey(peer);
      if (hasPendingRun(db, peer.id)) runId = await tryClaim();
      else if (performance.now() - touched > TOUCH_MS) {
        await tx(() => touchWorkerTx(db, who));
        touched = performance.now();
      }
    }
    return runId === null ? [204, ''] : [200, { run_id: runId }];
  }

  async function handleWorker(req, res, url, peer) {
    const action = { '/api/worker/hello': hello, '/api/worker/claim': claim }[url.pathname];
    if (!action) return send(res, 404, { error: 'Not Found' });
    if (req.method !== 'POST') return send(res, 405, { error: 'Method Not Allowed' }, { Allow: 'POST' });
    return reply(peer.id, res, () => action(req, res, peer));
  }

  /** Bloco do log, só para o dashboard. Offset errado: 409 com o tamanho daqui, e o runner continua dele. */
  async function appendLog(req, res, url, run) {
    const raw = url.searchParams.get('offset') ?? '';
    const offset = /^\d{1,9}$/.test(raw) ? Number(raw) : NaN;
    if (Number.isNaN(offset)) throw invalid('offset deve ser um inteiro.');
    await gate.turn(run.worker_id, res); // vale também pela leitura do bloco
    const isOpen = () => RUN_ACTIVE.includes(db.getRun(run.id)?.status) && allowedNow()(run.worker_id) && db.path !== ':memory:';
    const chunk = isOpen() ? await gate.readBody(run.worker_id, req, res, { maxBytes: LOG_CHUNK_BYTES, maxItems: 0, freeBytes: LOG_CHUNK_BYTES }) : null;
    if (!chunk || !isOpen()) return [409, { error: 'O run não aceita mais log.' }];
    if (offset + chunk.length > LOG_FILE_MAX_BYTES) return [413, { error: 'O log passou do limite.' }];
    const { ok, size } = appendRunLog(runLogPath(db.path, run.id), offset, chunk);
    // o log de um run já tem teto: vários logs grandes juntos não precisam esperar o ritmo
    if (ok && offset > 0 && chunk.length === LOG_CHUNK_BYTES) gate.turns.charge(run.worker_id, -1);
    return [ok ? 200 : 409, { size }];
  }

  async function handleRun(req, res, url) {
    const [, rawId, action] = RUN_PATH_RE.exec(url.pathname) ?? [];
    const lease = LEASE_RE.exec(req.headers.authorization ?? '')?.[1];
    const run = rawId && lease ? runByLease(db, Number(rawId), lease) : null;
    if (!run) return send(res, 401, { error: 'Não autenticado: informe o lease deste run.' }, { 'WWW-Authenticate': 'Bearer realm="agent-bus-run"' });
    const { worker_id: workerId } = run;
    gate.open(workerId, res);
    const method = action ? 'POST' : 'GET';
    if (req.method !== method) return send(res, 405, { error: 'Method Not Allowed' }, { Allow: method });
    if (action === 'log') return reply(workerId, res, () => appendLog(req, res, url, run));

    return reply(workerId, res, async () => {
      const finish = action === 'finish' ? checkFinish(await readBody(workerId, req, res, MAX_FINISH_BODY)) : null;
      if (!finish) await gate.turn(workerId, res);
      return txOf(workerId, () => {
        const isAllowed = allowedNow(); // o corpo pode ter demorado a chegar
        if (!isAllowed(workerId)) closeRevokedTx(db, isAllowed);
        if (finish) return [200, finishTx(db, run.id, finish)];
        if (action === 'started') return [200, startedTx(db, run.id)];
        if (action === 'beat') return [200, beatTx(db, run.id)];
        return [200, runAssignment(db, run.id)];
      });
    });
  }

  /** Manutenção: worker sem permissão não mantém run ativo, mesmo que o runner dele não fale mais com o hub. */
  async function closeRevoked(peersCfg) {
    const isAllowed = allowedIn(peersCfg);
    if (revokedRuns(db, isAllowed).length) await db.withTransactionAsync(() => closeRevokedTx(db, isAllowed));
  }

  return { handleWorker, handleRun, closeRevoked };
}
