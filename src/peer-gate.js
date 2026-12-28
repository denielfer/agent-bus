// Porta de entrada de cada chave no --http: o que passa do limite recebe 429, o resto espera a vez, e as outras pessoas
// seguem. Os agentes desta máquina não passam por aqui.
import { setTimeout as sleep } from 'node:timers/promises';
import { FairTurn } from './fair-turn.js';
import { cutUnreadBody, endInChunks } from './http-pace.js';
import { jsonMemory } from './json-limit.js';
import { PeerBudget } from './peer-budget.js';
import { readRaw } from './web-server.js';

/** No log, um aviso de limite por chave neste intervalo, e até MAX_LOG_LINES das sessões dela: quem abusa não pode enchê-lo. */
const LOG_EVERY_MS = 60_000;
const MAX_LOG_LINES = 60;
/** Quem espera a vez por mais que isto passou do ritmo: o dono do servidor precisa saber por que aquele cliente está lento. */
const SLOW_TURN_MS = 5_000;
/** Ler também ocupa o laço. O começo de um corpo chega sem esperar, e depois cada BODY_BYTES_PER_TURN espera uma vez antes de ser lido. */
const FREE_BODY_BYTES = 64 * 1024;
const BODY_BYTES_PER_TURN = 256 * 1024;
/** Um pedaço pequeno do corpo dá tanto trabalho quanto um deste tamanho. */
const PIECE_BYTES = 256;
/** Primeira reserva de um corpo que chega sem dizer o tamanho. */
const FIRST_PART_BYTES = 64 * 1024;
/** Resposta perdida: cada tanto de mensagem que volta à caixa conta como um pedido. Uma resposta inteira, de 4 MiB, ainda cabe na rajada. */
const LOST_BYTES_PER_TURN = 16 * 1024;
const TOO_MUCH_DATA = 'Muitos dados em andamento no servidor; espere as chamadas anteriores terminarem e tente de novo.';

const signals = new WeakMap(); // resposta → sinal: um ouvinte só, por mais vezes que o mesmo pedido espere
/** Sinal que dispara quando a resposta fecha. */
function closeSignal(res) {
  if (!signals.has(res)) {
    const ctl = new AbortController();
    if (res.closed) ctl.abort();
    else res.once('close', () => ctl.abort());
    signals.set(res, ctl.signal);
  }
  return signals.get(res);
}

export class PeerGate {
  /**
   * @param {object} opts
   * @param {(res: any, status: number, body: any, headers?: object) => void} opts.send
   * @param {object} [opts.limits] limites por chave (testes)
   * @param {(...a: any[]) => void} [opts.log]
   */
  constructor({ send, limits = {}, log = () => {} }) {
    this.send = send;
    this.log = log;
    this.budget = new PeerBudget(limits);
    this.turns = new FairTurn({ ...limits, maxWaiting: this.budget.maxOpen });
    this.warnedAt = new Map(); // chave → último aviso
    this.logged = new Map(); // chave → { until, lines } do minuto atual
    this.sending = new Set(); // respostas a caminho
  }

  /** Avisa no log que a chave chegou a um limite. */
  warn(peerId, message) {
    const now = performance.now();
    if (now - (this.warnedAt.get(peerId) ?? -Infinity) < LOG_EVERY_MS) return;
    this.warnedAt.set(peerId, now);
    this.log(`a chave "${peerId}" chegou a um limite: ${message}`);
  }

  /** Erro 429, com o aviso no log. */
  limit(peerId, message, retryAfter = 5) {
    this.warn(peerId, message);
    return Object.assign(new Error(message), { status: 429, retryAfter });
  }

  /** O log das sessões de uma chave. Passando do teto, o resto do minuto vira uma linha só. */
  logOf(peerId) {
    return (...args) => {
      const now = performance.now();
      let minute = this.logged.get(peerId);
      if (!minute || now >= minute.until) this.logged.set(peerId, (minute = { until: now + LOG_EVERY_MS, lines: 0 }));
      minute.lines++;
      if (minute.lines <= MAX_LOG_LINES) this.log(...args);
      else if (minute.lines === MAX_LOG_LINES + 1) this.log(`a chave "${peerId}" gerou linhas demais; as próximas dela ficam de fora por até um minuto`);
    };
  }

  /** Conta o pedido em nome da chave, até a resposta fechar. */
  open(peerId, res) {
    if (this.budget.open(peerId, res)) return;
    throw this.limit(peerId, `Pedidos demais abertos com esta chave (máximo de ${this.budget.maxOpen}, contando esperas e streams). Tente de novo em alguns segundos.`);
  }

  /** Lê um corpo JSON contando a memória que ele vai ocupar, antes de ler: corpos pela metade também contam. */
  async readBody(peerId, req, res, { maxBytes, maxItems, freeBytes = FREE_BODY_BYTES }) {
    let expected = Math.min(Number(req.headers['content-length'] ?? FIRST_PART_BYTES) || 0, maxBytes);
    const resize = this.budget.hold(peerId, jsonMemory(expected, maxItems), res);
    if (!resize) throw this.limit(peerId, TOO_MUCH_DATA);
    let allowed = freeBytes;
    let pieces = 0;
    const onSize = (size) => {
      if (size > expected) {
        // sem o tamanho declarado, a reserva cresce com o que chega
        expected = Math.min(2 * size, maxBytes);
        if (!resize(jsonMemory(expected, maxItems))) throw this.limit(peerId, TOO_MUCH_DATA);
      }
      if (Math.max(size, ++pieces * PIECE_BYTES) <= allowed) return null;
      allowed += BODY_BYTES_PER_TURN;
      return this.turn(peerId, res);
    };
    const raw = await readRaw(req, maxBytes, { isPatient: false, onSize });
    resize(jsonMemory(raw.length, maxItems));
    return raw;
  }

  /** Espera a vez da chave. Rejeita se a fila dela está cheia ou se o pedido acabou antes: o cliente caiu ou cancelou. */
  async turn(peerId, res, { isFirst } = {}) {
    const start = performance.now();
    const isMine = await this.turns.take(peerId, { signal: closeSignal(res), isFirst });
    if (performance.now() - start > SLOW_TURN_MS) this.warn(peerId, 'pedidos demais em pouco tempo; os dela estão esperando a vez.');
    if (res.destroyed || res.writableEnded) throw new DOMException('O pedido acabou antes da vez dele.', 'AbortError');
    if (this.turns.isClosed) throw Object.assign(new Error('servidor encerrando'), { status: 503 });
    if (!isMine) throw this.limit(peerId, `Pedidos demais na fila desta chave (máximo de ${this.budget.maxOpen}).`);
  }

  /** Conta um envio de mensagem. Devolve a função que desfaz a conta. */
  countSend(peerId, bytes) {
    try {
      return this.budget.countSend(peerId, bytes);
    } catch (err) {
      this.limit(peerId, err.message);
      throw err;
    }
  }

  /**
   * Manda a resposta no ritmo de quem lê, contando a memória dela. Se ela não sai inteira, `onLost` devolve à caixa as
   * mensagens que iam nela e diz quantos bytes regravou.
   */
  deliver(peerId, res, status, body, headers, onLost) {
    return this.track(
      this.write(peerId, res, status, body, headers)
        .catch((err) => this.fail(res, err))
        .then((isSent) => isSent || !onLost || this.giveBack(peerId, onLost)),
    );
  }

  /** Devolve à caixa o que ia numa resposta que não vai mais sair. */
  discard(peerId, onLost) {
    if (onLost) this.track(this.giveBack(peerId, onLost));
  }

  /** O encerramento espera por isto antes de o banco fechar. */
  track(work) {
    const sending = work.finally(() => this.sending.delete(sending));
    this.sending.add(sending);
    return sending;
  }

  /** Uma devolução por vez, em fila própria. Ela regrava as mensagens no disco: quem lê e larga sem parar paga isso no ritmo dele. */
  async giveBack(peerId, onLost) {
    const turn = () => this.turns.take(`devolver ${peerId}`); // com o servidor encerrando, não espera
    await turn();
    this.turns.charge(peerId, (await onLost(turn)) / LOST_BYTES_PER_TURN);
  }

  async write(peerId, res, status, body, headers) {
    if (!this.budget.hold(peerId, body.length, res)) {
      this.fail(res, this.limit(peerId, TOO_MUCH_DATA));
      return false;
    }
    if (!res.headersSent) {
      cutUnreadBody(res);
      res.writeHead(status, headers);
    }
    return endInChunks(res, body);
  }

  /** Responde a um pedido que falhou. */
  fail(res, err) {
    if (res.destroyed || res.writableEnded) return;
    if (err?.destroy || res.headersSent) {
      res.destroy();
      return;
    }
    if (!err?.status) this.log('erro inesperado no servidor --http:', err);
    this.send(res, err?.status ?? 500, { error: String(err?.message ?? err) }, err?.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {});
  }

  /** Solta quem espera a vez: o servidor está encerrando. */
  close() {
    this.turns.close();
  }

  /** Espera o fim das respostas a caminho, e a devolução do que elas levavam, antes de o banco fechar. */
  async drain(ms) {
    await Promise.race([Promise.allSettled([...this.sending]), sleep(ms, undefined, { ref: false })]);
    if (this.sending.size) this.log(`${this.sending.size} resposta(s) cortada(s) no encerramento, com o banco preso por outro processo: as mensagens delas ficaram como lidas`);
  }
}
