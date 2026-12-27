// Estado de um run que vive no hub, com a mesma interface do run-store.js. O controle do processo é síncrono:
// ele lê o estado em memória, que cada batida atualiza em segundo plano.
import { setTimeout as sleep } from 'node:timers/promises';
import { isTransient } from './hub-client.js';

/** Sem contato por isto, o agente é encerrado aqui antes de o hub dar o run como morto (75 s). */
export const HUB_LOST_MS = 60_000;
const START_WAIT_MS = 12_000; // o hub espera 20 s entre o claim e o started
const FINISH_WAIT_MS = 5 * 60_000;

export class RemoteRunStore {
  /** @param {(method: string, path: string, body?: object, opts?: object) => Promise<{status: number, body: any}>} request */
  constructor({ request, runId, mono = () => performance.now(), hubLostMs = HUB_LOST_MS, retryMs = 1_000 }) {
    this.request = request;
    this.path = `/api/run/${runId}`;
    this.mono = mono;
    this.hubLostMs = hubLostMs;
    this.retryMs = retryMs;
    this.state = { active: true, cancelRequested: false };
    this.lastContact = mono();
    this.beating = false;
    this.hubLost = false;
  }

  /** Guarda a resposta do hub. 401 = o run não existe mais ou o lease não vale: não há por que seguir. */
  apply({ status, body }) {
    if (status === 200 && body) {
      this.lastContact = this.mono();
      if (typeof body.active === 'boolean') this.state = { active: body.active, cancelRequested: Boolean(body.cancel_requested) };
    } else if (!isTransient(status)) this.state = { ...this.state, active: false };
    return this.state.active;
  }

  /** Insiste enquanto a falha parecer passageira. */
  async retry(method, path, body, waitMs) {
    const until = this.mono() + waitMs;
    for (;;) {
      const res = await this.request(method, path, body);
      if (!isTransient(res.status) || this.mono() + this.retryMs > until) return res;
      await sleep(this.retryMs);
    }
  }

  /** A tarefa e quem pediu, ou null se o run não está mais à espera deste runner. */
  async load() {
    const res = await this.retry('GET', this.path, undefined, START_WAIT_MS);
    return this.apply(res) && res.status === 200 ? res.body : null;
  }

  /** Só com o `started` confirmado a tarefa é entregue ao agente. */
  async started() {
    const res = await this.retry('POST', `${this.path}/started`, {}, START_WAIT_MS);
    if (res.status !== 200) this.hubLost = isTransient(res.status);
    return this.apply(res) && res.status === 200;
  }

  beat() {
    if (!this.beating) {
      this.beating = true;
      this.request('POST', `${this.path}/beat`, {})
        .then((res) => this.apply(res))
        .finally(() => (this.beating = false));
    }
    return this.poll().active;
  }

  poll() {
    if (this.state.active && this.mono() - this.lastContact > this.hubLostMs) {
      this.hubLost = true;
      this.state = { ...this.state, active: false };
    }
    return this.state;
  }

  /** Entrega o resultado. Insiste por minutos: o hub pode estar só reiniciando. */
  async finish({ status, exitCode = null, reply = null, reason = null }) {
    const send = (r) => this.retry('POST', `${this.path}/finish`, { status, exit_code: exitCode, reply: r, reason }, FINISH_WAIT_MS);
    let res = await send(reply);
    if (reply && (res.status === 400 || res.status === 413)) res = await send(null); // resposta recusada: o run ainda precisa fechar
    return res.status === 200;
  }
}
