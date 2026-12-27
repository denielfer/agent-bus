// De quem é a vez no laço de eventos do --http: mil pedidos de uma chave atrasam só a ela.

/** Ritmo de uma chave depois da rajada: 20 pedidos por segundo, e até 400 de uma vez. */
const TURN_MS = 50;
const BURST_MS = 400 * TURN_MS;
/** A chave descansa REST vezes o que o pedido dela ocupou do laço, por chave na fila. */
const REST = 2;
/** Descanso que ela pode dever sem parar: um pedido pesado de vez em quando não faz ninguém esperar. */
const MAX_DEBT_MS = 500;

/** Tempo de CPU do laço, em ms. */
function cpuTime() {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1_000;
}

export class FairTurn {
  /**
   * @param {object} opts
   * @param {number} opts.maxWaiting pedidos de uma chave na fila
   * @param {() => number} [opts.now] relógio monotônico em ms (injetável nos testes)
   * @param {() => number} [opts.cpu] tempo de CPU em ms (idem)
   */
  constructor({ maxWaiting, turnMs = TURN_MS, burstMs = BURST_MS, debtMs = MAX_DEBT_MS, now = () => performance.now(), cpu = cpuTime }) {
    Object.assign(this, { maxWaiting, turnMs, burstMs, debtMs, now, cpu });
    this.lines = new Map(); // chave → { waiting, readyAt, paidUntil, restedAt }
  }

  line(key) {
    let line = this.lines.get(key);
    if (!line) this.lines.set(key, (line = { waiting: [], readyAt: 0, paidUntil: 0, restedAt: 0 }));
    return line;
  }

  /**
   * Espera a vez de trabalhar. Devolve false se a fila da chave está cheia, se o sinal dispara antes ou se o servidor está
   * encerrando. Quem desiste sai da fila na hora: o corpo já lido não pode ficar preso até a vez chegar.
   */
  take(key, { signal, isFirst = false } = {}) {
    const { waiting } = this.line(key);
    if (this.isClosed || signal?.aborted || waiting.length >= this.maxWaiting) return Promise.resolve(false);
    return new Promise((resolve) => {
      const leave = () => {
        const i = waiting.indexOf(go);
        if (i >= 0) waiting.splice(i, 1);
        go(false);
      };
      const go = (isMine) => {
        signal?.removeEventListener('abort', leave);
        resolve(isMine);
      };
      signal?.addEventListener('abort', leave);
      waiting[isFirst ? 'unshift' : 'push'](go);
      this.serve();
    });
  }

  /**
   * Dá a vez a uma chave por volta do laço, a que está pronta há mais tempo: quem usa pouco passa na frente. Quem ocupa muito
   * o laço descansa entre um pedido e outro, para ele ter tempo de atender conexões novas.
   */
  serve() {
    if (this.isServing) return;
    clearTimeout(this.timer);
    const pending = [...this.lines.values()].filter((l) => l.waiting.length);
    if (!pending.length) return;
    const next = pending.reduce((x, y) => (y.readyAt < x.readyAt ? y : x));
    const wait = next.readyAt - this.now();
    if (wait > 0) {
      this.timer = setTimeout(() => this.serve(), wait);
      return;
    }
    this.isServing = true;
    const go = next.waiting.shift();
    let start;
    let cpu;
    // os dois rodam seguidos na mesma fase do laço: a conta não inclui o que as outras chaves mandaram nesse meio-tempo
    setImmediate(() => {
      start = this.now();
      cpu = this.cpu();
      go(true);
    });
    setImmediate(() => {
      const end = this.now();
      // só o relógio não serve: num computador ocupado, a espera por um núcleo entraria na conta
      const cost = Math.min(end - start, this.cpu() - cpu);
      next.restedAt = Math.max(next.restedAt, start) + cost * (1 + REST * pending.length);
      next.paidUntil = Math.max(next.paidUntil, start) + this.turnMs;
      next.readyAt = Math.max(end, next.restedAt - this.debtMs, next.paidUntil - this.burstMs);
      this.isServing = false;
      this.serve();
    });
  }

  /** Muda a conta do ritmo da chave, em número de pedidos: cobra um trabalho feito fora da vez ou, negativo, devolve o preço dela. */
  charge(key, turns) {
    const line = this.line(key);
    const now = this.now();
    line.paidUntil = Math.max(line.paidUntil, now) + turns * this.turnMs;
    line.readyAt = Math.max(now, line.restedAt - this.debtMs, line.paidUntil - this.burstMs);
  }

  /** Solta quem espera a vez: o servidor está encerrando. */
  close() {
    this.isClosed = true;
    clearTimeout(this.timer);
    for (const { waiting } of this.lines.values()) for (const go of waiting.splice(0)) go(false);
  }
}
