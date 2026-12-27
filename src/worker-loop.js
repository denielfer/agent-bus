// Laço do worker: apresenta-se ao hub, espera runs, confere cada um pelas regras desta máquina e sobe um
// runner destacado. Só faz conexões de saída.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { hashRunToken } from './db.js';
import { createHubClient, isTransient } from './hub-client.js';
import { spawnRemoteRunner } from './remote-runner.js';
import { RemoteRunStore } from './run-store-remote.js';
import { cleanText } from './untrusted-text.js';
import { WORKER_FILE, authorizeJob, loadWorkerConfig } from './worker-config.js';
import { WORKER_PROTOCOL } from './worker-routes.js';
import { WorkerState } from './worker-state.js';

const CLAIM_TIMEOUT_MS = 40_000; // o hub segura o claim por até 25 s
const HELLO_EVERY_MS = 10_000; // sem vaga não há claim: o hello mantém o worker ligado para o hub
const BUSY_POLL_MS = 1_000;
const RETRY_MAX_MS = 30_000;
/** Um worker que caiu ainda conta como ligado no hub por 30 s: espera isso antes de desistir. */
const CONFLICT_WAIT_MS = 40_000;

const FATAL = {
  401: 'o servidor não aceitou a chave (AGENT_BUS_WORKER_TOKEN)',
  403: 'esta chave não é de worker: falta "allow_worker": true na entrada dela no peers.json do servidor',
  404: 'o servidor não tem suporte a worker; atualize o agent-bus lá e reinicie o --http',
  409: 'já há outro worker ligado com esta chave (pare o outro, ou use --takeover)',
};
export const explainStatus = (res) => FATAL[res.status] ?? (cleanText(res.body?.error, 300) || `o servidor respondeu HTTP ${res.status}`);

const newLease = () => randomBytes(32).toString('base64url');

export class Worker {
  constructor({ baseUrl, token, dir, version = '', takeover = false, signal, log = () => {}, spawnRunner = spawnRemoteRunner, conflictWaitMs = CONFLICT_WAIT_MS }) {
    Object.assign(this, { baseUrl, dir, version, takeover, signal, log, spawnRunner, conflictWaitMs });
    this.request = createHubClient(baseUrl, token);
    this.instanceId = randomBytes(12).toString('hex');
    this.lastHello = -Infinity;
  }

  /** Roda até `signal`. Lança se não houver como continuar (chave recusada, outro worker no lugar). */
  async run() {
    this.cfg = loadWorkerConfig(this.dir);
    this.state = new WorkerState(this.dir);
    try {
      this.state.prune();
      await this.hello();
      this.log(`ligado a ${this.baseUrl}; launchers: ${[...this.cfg.launchers.keys()].join(', ')}`);
      let lease = newLease();
      while (!this.signal.aborted) {
        if (await this.step(lease)) lease = newLease(); // sem resposta, repete o mesmo: o claim pode ter valido
      }
    } catch (err) {
      if (!this.signal.aborted) throw err;
    } finally {
      this.state.close();
    }
  }

  /** Uma volta do laço. Devolve true se o lease foi usado. */
  async step(lease) {
    if (this.reload() || (this.isFull() && performance.now() - this.lastHello > HELLO_EVERY_MS)) await this.hello();
    if (this.isFull()) {
      await this.sleep(BUSY_POLL_MS);
      return false;
    }
    const asked = performance.now();
    const res = await this.request('POST', '/api/worker/claim', { instance_id: this.instanceId, lease_hash: hashRunToken(lease) }, { timeoutMs: CLAIM_TIMEOUT_MS, signal: this.signal });
    if (this.signal.aborted) return false;
    if (res.status === 204) {
      if (performance.now() - asked < BUSY_POLL_MS) await this.sleep(BUSY_POLL_MS); // o hub não segurou o pedido
      return false;
    }
    if (res.status !== 200) {
      if (!isTransient(res.status) && res.status !== 409) throw new Error(explainStatus(res));
      if (res.garbled) this.warnFormat();
      await this.sleep(BUSY_POLL_MS);
      await this.hello(); // hub reiniciado ou outra instância no lugar: o hello espera ou desiste
      return false;
    }
    const runId = res.body?.run_id;
    if (!Number.isSafeInteger(runId) || runId < 1) {
      this.warnFormat();
      await this.sleep(BUSY_POLL_MS);
      return false; // o claim pode ter valido: repete o mesmo lease
    }
    this.warnedFormat = false;
    await this.accept(runId, lease);
    return true;
  }

  /** Algo no caminho troca as respostas do hub: avisa uma vez e segue tentando. */
  warnFormat() {
    if (!this.warnedFormat) this.log('o servidor respondeu fora do formato (proxy no caminho?); tentando de novo');
    this.warnedFormat = true;
  }

  isFull() {
    return this.state.active().length >= this.cfg.maxConcurrent;
  }

  sleep(ms) {
    return sleep(ms, undefined, { signal: this.signal });
  }

  /** Relê o worker.json quando muda. Inválido: avisa uma vez e segue; cada run é conferido pelo arquivo atual. */
  reload() {
    let mtimeMs = null;
    try {
      ({ mtimeMs } = fs.statSync(path.join(this.dir, WORKER_FILE)));
    } catch {
      /* loadWorkerConfig explica */
    }
    if (mtimeMs === this.cfg.mtimeMs || mtimeMs === this.badMtime) return false;
    try {
      this.cfg = loadWorkerConfig(this.dir);
      this.badMtime = undefined;
      this.log(`${WORKER_FILE} relido`);
      return true;
    } catch (err) {
      this.badMtime = mtimeMs;
      this.log(`${err.message} (os pedidos serão recusados até corrigir)`);
      return false;
    }
  }

  async hello() {
    const conflictUntil = performance.now() + this.conflictWaitMs;
    for (let wait = 1_000, warned = null; ; wait = Math.min(wait * 2, RETRY_MAX_MS)) {
      const res = await this.request(
        'POST',
        '/api/worker/hello',
        { protocol: WORKER_PROTOCOL, version: this.version, instance_id: this.instanceId, catalog: this.cfg.catalog, takeover: this.takeover },
        { signal: this.signal },
      );
      this.signal.throwIfAborted();
      if (res.status === 200) {
        this.takeover = false; // só vale para entrar: dois workers não ficam se revezando
        this.lastHello = performance.now();
        return;
      }
      const conflict = res.status === 409 && performance.now() < conflictUntil;
      if (!isTransient(res.status) && !conflict) throw new Error(explainStatus(res));
      if (warned !== res.status) this.log(conflict ? 'outra instância consta como ligada; esperando ela sair' : `sem contato com o servidor (${res.error?.cause?.code ?? `HTTP ${res.status}`}); tentando de novo`);
      warned = res.status;
      await this.sleep(conflict ? 2_000 : wait);
    }
  }

  /** Confere o pedido pelo arquivo desta máquina e sobe o runner, ou devolve a recusa a quem pediu. */
  async accept(runId, lease) {
    const store = new RemoteRunStore({ request: createHubClient(this.baseUrl, lease), runId });
    const job = await store.load();
    if (!job) return void (await this.sleep(BUSY_POLL_MS)); // não gasta cota: sem pausa, o hub manteria o laço cheio
    const refuse = async (reason, detail = reason) => {
      this.log(`run ${runId} recusado: ${detail}`);
      await store.finish({ status: 'failed', reason });
      await this.sleep(BUSY_POLL_MS); // recusa não gasta cota: sem pausa, o hub encheria a saída
    };
    let cfg;
    try {
      cfg = loadWorkerConfig(this.dir);
    } catch (err) {
      return void (await refuse('launcher_invalid', err.message));
    }
    const { launcher, reason } = authorizeJob(cfg, job);
    if (!launcher) return void (await refuse(reason));
    if (!this.state.reserve(runId, launcher, cfg)) return void (await refuse('quota'));
    try {
      this.state.attach(runId, await this.spawnRunner({ baseUrl: this.baseUrl, runId, lease, dir: this.dir }));
      this.log(`run ${runId} (${launcher.name}) iniciado, a pedido de ${job.caller.name}`);
    } catch (err) {
      this.state.end(runId, null);
      await refuse('spawn_error', err.message);
    }
  }
}
