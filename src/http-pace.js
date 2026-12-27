// Ritmo de cada conexão: corpos em migalhas, corpos que ninguém vai ler e respostas que o cliente não lê não podem se juntar
// na memória do servidor.
import { once } from 'node:events';
import { setImmediate as nextLoop, setTimeout as sleep } from 'node:timers/promises';

const CHUNK_BYTES = 64 * 1024;
/** Prazo sem o cliente ler nada. */
const READ_STALL_MS = 30_000;
/** Pedidos em fila numa conexão (pipelining): ainda não estão na conta de ninguém. Nenhum cliente MCP usa; acima disso, a conexão cai. */
const MAX_QUEUED_PER_SOCKET = 1;
/**
 * Cada pedaço de um corpo ocupa uns 400 bytes, por menor que seja, e a conta de memória da chave reserva 6 vezes o texto:
 * depois dos primeiros, a média precisa ser maior que isto.
 */
const FREE_PIECES = 256;
const MIN_PIECE_BYTES = 50;
/** Cabeçalhos por pedido. Um proxy acrescenta uns 20; os mil que o Node aceita ocupariam uns 80 KiB, fora da conta da chave. */
export const MAX_HEADERS = 100;
/** Tempo para o cliente ler uma recusa. Fechar com dados dele ainda por ler apaga a resposta, e ele só vê a conexão cair. */
const LINGER_MS = 1_000;

/**
 * Escreve em blocos, no ritmo de quem lê, e corta quem para de ler. Num res.end() só, o Windows copia a resposta inteira
 * para o kernel, e ela fica presa lá. Devolve true se a resposta saiu inteira.
 */
export async function endInChunks(res, buf, stallMs = READ_STALL_MS) {
  const { socket } = res;
  const next = async (event) => {
    const stop = new AbortController();
    const opts = { signal: stop.signal };
    const isRead = await Promise.race([
      once(res, event, opts).then(() => true, () => false),
      once(res, 'close', opts).then(() => false, () => false),
      sleep(stallMs, false, { ...opts, ref: false }).catch(() => false),
    ]);
    stop.abort();
    return isRead;
  };
  for (let i = 0; !res.destroyed; i += CHUNK_BYTES) {
    const chunk = buf.subarray(i, i + CHUNK_BYTES);
    const isLast = i + CHUNK_BYTES >= buf.length;
    if (isLast) res.end(chunk);
    else if (res.write(chunk)) continue;
    if (!(await next(isLast ? 'finish' : 'drain'))) break;
    if (isLast) return !socket?.destroyed; // derrubar a conexão também dispara o 'finish', com o fim da resposta ainda na fila
  }
  res.destroy();
  return false;
}

export const hasTooManyHeaders = (req) => req.rawHeaders.length > 2 * MAX_HEADERS;

/**
 * Tamanho do corpo anunciado no cabeçalho; sem limite, se ele vem em partes. Com cabeçalhos demais, também: antes do 24.18.1,
 * o Node descarta os últimos sem avisar, e o anúncio pode estar entre eles.
 */
const bodySize = (req) => ('transfer-encoding' in req.headers || hasTooManyHeaders(req) ? Infinity : Number(req.headers['content-length'] ?? 0));
export const hasBody = (req) => bodySize(req) > 0;

/**
 * Ignora o resto do bloco que já chegou de uma conexão que vai cair. O Node ainda entregaria, um a um, os milhares de pedidos
 * ou de pedaços de corpo que cabem ali, e o servidor pararia para todos.
 */
function ignoreRest({ parser }) {
  if (!parser) return;
  // antes do 24.24, os pedidos continuariam mesmo com a conexão derrubada
  parser.onIncoming = (req) => {
    req.upgrade = false; // um Upgrade ignorado tiraria os ouvintes da conexão, e um erro nela derrubaria o processo
    return 2; // o Node larga o resto do bloco; com 0, ele ainda leria cada pedido
  };
  parser.remove?.();
}

function drop(socket) {
  ignoreRest(socket);
  socket.destroy();
}

/**
 * Corta quem manda o corpo em migalhas. Conta na chegada: o corpo de um pedido em fila, que ninguém lê ainda, também ocupa,
 * e fica só com os primeiros pedaços.
 */
function limitPieces(req) {
  const push = req.push.bind(req);
  let pieces = 0;
  let bytes = 0;
  req.push = (chunk, encoding) => {
    bytes += chunk?.length ?? 0;
    const isRead = req.readableFlowing !== null;
    if (!chunk || ++pieces <= FREE_PIECES || (isRead && bytes >= pieces * MIN_PIECE_BYTES)) return push(chunk, encoding);
    if (!req.socket.destroyed) drop(req.socket);
    return false;
  };
}

/** Chamar antes de responder. Se um corpo grande não chegou inteiro, para de ler e fecha a conexão logo depois da resposta. */
export function cutUnreadBody(res) {
  const { req } = res;
  if (bodySize(req) <= CHUNK_BYTES || req.complete) return;
  const { socket } = req;
  // no fim da resposta, o Node leria o resto do corpo, sem limite, e chamaria destroySoon
  ignoreRest(socket);
  socket.pause();
  req._read = () => {};
  res.setHeader('Connection', 'close');
  socket.destroySoon = () => {
    socket.end();
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  };
}

/**
 * Atende um pedido por vez em cada conexão: numa fila, todas as respostas ficariam prontas na memória antes de a
 * primeira ser lida.
 */
export function oneAtATime(handler) {
  const turns = new WeakMap(); // socket → { last, open, began }
  return async (req, res) => {
    limitPieces(req);
    const turn = turns.get(req.socket) ?? { last: null, open: 0, began: null };
    turns.set(req.socket, turn);
    // sem resposta pronta, o Node não segura a leitura: a fila cresceria sem limite na memória
    if (turn.open > MAX_QUEUED_PER_SOCKET || (turn.open && hasTooManyHeaders(req))) return drop(req.socket);
    turn.open++;
    const before = turn.last;
    const closed = once(res, 'close').catch(() => {}).then(() => turn.open--);
    // um por volta do laço: num bloco de pedidos com corpo, cada resposta fecha antes do pedido seguinte, e eles seriam atendidos
    // todos de uma vez, sem a fila encher
    turn.last = closed.then(() => turn.began);
    if (before) {
      await before;
      // a conexão caiu, ou o Node vai fechá-la: sem `res.socket`, esta resposta nunca sairia, e a vaga da chave ficaria presa
      if (!res.socket || res.socket.destroyed) return;
    }
    turn.began = nextLoop();
    return handler(req, res);
  };
}
