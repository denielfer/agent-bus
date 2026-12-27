// Envia ao hub o log de um run remoto, aos poucos, a partir do arquivo que o runner já grava aqui. É só para
// acompanhar no dashboard: falha no envio nunca para o agente.
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { isTransient } from './hub-client.js';
import { LOG_CHUNK_BYTES } from './run-log.js';

const FLUSH_WAIT_MS = 10_000;

export class LogUploader {
  constructor({ request, runId, file, intervalMs = 1_000 }) {
    this.request = request;
    this.path = `/api/run/${runId}/log`;
    this.fd = fs.openSync(file, 'r');
    this.offset = 0; // quanto o hub já tem
    this.refused = false;
    this.timer = setInterval(() => this.send().catch(() => (this.refused = true)), intervalMs);
  }

  /** Manda o próximo bloco, um por vez. Devolve true se o hub avançou (ou recuou) e vale tentar o seguinte. */
  send() {
    return (this.sending ??= this.sendNext().finally(() => (this.sending = null)));
  }

  async sendNext() {
    if (this.refused || this.fd === null) return false;
    const buf = Buffer.allocUnsafe(LOG_CHUNK_BYTES);
    const chunk = buf.subarray(0, fs.readSync(this.fd, buf, 0, buf.length, this.offset));
    if (!chunk.length) return false;
    const { status, body } = await this.request('POST', `${this.path}?offset=${this.offset}`, chunk);
    // 409 com `size`: a resposta anterior se perdeu ou o hub perdeu o arquivo; segue de onde ele está
    if ((status === 200 || status === 409) && Number.isSafeInteger(body?.size) && body.size >= 0 && body.size !== this.offset) {
      this.offset = body.size;
      return true;
    }
    if (!isTransient(status)) this.refused = true;
    return false;
  }

  /** Últimos blocos, antes de fechar o run. Com prazo: a resposta do agente não espera o log. */
  async flush(waitMs = FLUSH_WAIT_MS) {
    clearInterval(this.timer);
    const until = performance.now() + waitMs;
    while (!this.refused && this.offset < fs.fstatSync(this.fd).size && performance.now() < until) {
      if (!(await this.send())) await sleep(200);
    }
  }

  close() {
    clearInterval(this.timer);
    if (this.fd !== null) fs.closeSync(this.fd);
    this.fd = null;
  }
}
