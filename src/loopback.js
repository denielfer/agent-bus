// Servidor HTTP na mesma porta em 127.0.0.1 e em ::1. O navegador leva *.localhost aos dois e tenta o ::1 primeiro: com um
// deles livre, outro programa da máquina atenderia ali no lugar do painel e receberia a chave.
import { once } from 'node:events';
import http from 'node:http';

/** A máquina está sem IPv6: em ::1 ninguém atende. */
const NO_IPV6 = new Set(['EADDRNOTAVAIL', 'EAFNOSUPPORT']);
/** Ele pode voltar com o servidor no ar (uma VPN o desliga e religa). */
const RETRY_V6_MS = 1_000;

const listen = async (server, port, address) => {
  server.listen(port, address); // com callback, cada tentativa que falha deixaria um ouvinte no servidor
  await once(server, 'listening');
};

/**
 * Ocupa a porta nos dois endereços, ou em nenhum.
 * @param {import('node:http').RequestListener} onRequest
 * @param {number} port 0 = porta livre: a que o sistema escolhe em 127.0.0.1 pode estar ocupada em ::1, e aí tenta outra
 * @returns {Promise<{ port: number, sockets: Set<import('node:net').Socket>, close: () => Promise<void> }>}
 */
export async function listenOnLoopback(onRequest, port, tries = 10) {
  const sockets = new Set();
  const create = () =>
    http.createServer(onRequest).on('connection', (s) => {
      sockets.add(s);
      s.on('close', () => sockets.delete(s));
    });
  const v4 = create();
  const v6 = create();
  let retry;
  const close = async () => {
    clearTimeout(retry);
    for (const s of sockets) s.destroy();
    await Promise.all([v4, v6].map((server) => new Promise((resolve) => server.close(resolve))));
  };

  await listen(v4, port, '127.0.0.1');
  const taken = v4.address().port;
  // numa nova tentativa, se outro programa chegou antes ao ::1, o erro fica sem dono e derruba o processo
  const takeV6 = () =>
    listen(v6, taken, '::1').catch((err) => {
      if (!NO_IPV6.has(err.code)) throw err;
      retry = setTimeout(takeV6, RETRY_V6_MS).unref();
    });
  try {
    await takeV6();
  } catch (err) {
    await close();
    if (port === 0 && tries > 1) return listenOnLoopback(onRequest, port, tries - 1);
    throw err;
  }
  return { port: taken, sockets, close };
}
