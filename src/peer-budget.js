// Contas de cada chave no --http: pedidos abertos, memória e envios. Ficam na memória e recomeçam com o processo.
import { getHeapStatistics } from 'node:v8';
import { BusError } from './db.js';

const MIB = 1024 * 1024;
/** Pedidos abertos por chave, contando esperas e streams: com até 32 sessões, sobram 8 para cada uma. */
const MAX_OPEN_PER_PEER = 256;
/** Memória que uma chave pode prender, somando corpos em andamento e respostas que ela ainda não leu. */
const MAX_HELD_PER_PEER = 256 * MIB;
/** Cada janela de envios anda em fatias: se zerasse de uma vez, quem emendasse duas mandaria o dobro. */
const SLICES = 12;
/** Envios de uma chave, somando todos os nomes dela: trocar de nome não zera a conta. */
export const SEND_LIMITS = [
  { label: '5 minutos', windowMs: 5 * 60_000, messages: 300, bytes: 32 * MIB },
  { label: '24 horas', windowMs: 24 * 60 * 60_000, messages: 3_000, bytes: 100 * MIB },
];

/** O limite do V8 menos a geração jovem (até 192 MiB), que só recebe o que acabou de nascer: num limite pequeno, ela é quase metade. */
function usableHeap() {
  const { heap_size_limit: limit } = getHeapStatistics();
  return Math.max(limit - 192 * MIB, limit / 2);
}

const onClose = (res, fn) => (res.closed ? fn() : res.once('close', fn));

export class PeerBudget {
  /**
   * @param {object} [opts]
   * @param {number} [opts.heapLimit] memória deste processo: uma chave prende até 1/4 dela, e todas juntas, a metade
   * @param {() => number} [opts.now] relógio monotônico em ms (injetável nos testes)
   */
  constructor({ heapLimit = usableHeap(), maxOpen = MAX_OPEN_PER_PEER, now = () => performance.now() } = {}) {
    Object.assign(this, { maxOpen, now });
    this.maxHeld = Math.min(MAX_HELD_PER_PEER, heapLimit / 4);
    this.maxHeldTotal = heapLimit / 2;
    this.heldTotal = 0;
    this.peers = new Map();
  }

  usage(peerId) {
    let u = this.peers.get(peerId);
    if (!u) this.peers.set(peerId, (u = { open: 0, held: 0, sends: [] }));
    return u;
  }

  /** Conta o pedido até a resposta fechar. Devolve false se a chave já tem pedidos demais. */
  open(peerId, res) {
    const u = this.usage(peerId);
    if (u.open >= this.maxOpen) return false;
    u.open++;
    onClose(res, () => u.open--);
    return true;
  }

  /**
   * Reserva memória até a resposta fechar. Devolve a função que muda o valor (false se não couber), ou null se já não coube.
   * O teto de todas juntas não vale para quem usa menos de 1/16 do seu: senão, algumas chaves cheias parariam as outras.
   */
  hold(peerId, bytes, res) {
    const u = this.usage(peerId);
    let held = 0;
    const resize = (n) => {
      const more = (res.closed ? 0 : n) - held;
      const mine = u.held + more;
      if (more > 0 && (mine > this.maxHeld || (mine > this.maxHeld / 16 && this.heldTotal + more > this.maxHeldTotal))) return false;
      u.held = mine;
      this.heldTotal += more;
      held += more;
      return true;
    };
    if (!resize(bytes)) return null;
    onClose(res, () => resize(0));
    return resize;
  }

  /** Conta um envio, ou lança `quota_exceeded`. Devolve a função que desfaz a conta de um envio recusado depois. */
  countSend(peerId, bytes) {
    const { sends } = this.usage(peerId);
    const now = this.now();
    const slices = SEND_LIMITS.map(({ label, windowMs, messages, bytes: max }, i) => {
      const window = (sends[i] = (sends[i] ?? []).filter((s) => s.until > now));
      const sum = (what) => window.reduce((n, s) => n + s[what], 0);
      if (sum('messages') >= messages || sum('bytes') + bytes > max) {
        const minutes = Math.ceil((window[0].until - now) / 60_000);
        throw new BusError(`Limite de envio desta chave atingido: ${messages} mensagens ou ${max / MIB} MiB a cada ${label}, somando todos os nomes dela. Começa a liberar em ${minutes} min.`, 'quota_exceeded');
      }
      const isCurrent = (s) => s && s.until > now + windowMs * (1 - 1 / SLICES);
      if (!isCurrent(window.at(-1))) window.push({ until: now + windowMs, messages: 0, bytes: 0 });
      return window.at(-1);
    });
    const add = (n) => {
      for (const s of slices) {
        s.messages += n;
        s.bytes += n * bytes;
      }
    };
    add(1);
    return () => add(-1);
  }
}
