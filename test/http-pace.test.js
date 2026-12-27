// Ritmo de cada conexão (http-pace.js), com sockets de verdade.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { Writable } from 'node:stream';
import { MAX_HEADERS, cutUnreadBody, endInChunks, oneAtATime } from '../src/http-pace.js';
import { delay } from './helpers.js';

const GET = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n';
const POST = 'POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n';
/** O mesmo pedido, com mais cabeçalhos do que o permitido. */
const crowded = (request) => request.replace('\r\n\r\n', `\r\n${'a: b\r\n'.repeat(MAX_HEADERS)}\r\n`);

async function serve(t, handler, options = {}) {
  const server = http.createServer(options, handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return server.address().port;
}

/** Manda o texto numa conexão nova e devolve o que voltou, com `answers` respostas ou até a conexão cair. */
async function talk(port, text, answers) {
  const socket = net.connect(port, '127.0.0.1');
  const count = await ask(socket, text, answers);
  socket.destroy();
  return count;
}

/** O mesmo, numa conexão que fica aberta. */
async function ask(socket, text, answers = 1) {
  let received = '';
  const count = () => received.split('HTTP/1.1 200').length - 1;
  await new Promise((resolve) => {
    socket.on('data', (d) => (received += d) && count() === answers && resolve());
    socket.on('error', () => {});
    socket.on('close', resolve);
    socket.write(text);
  });
  return count();
}

test('quem para de ler é cortado, e a resposta conta como não entregue', async (t) => {
  const body = Buffer.alloc(32 * 1024 * 1024, 'a'); // mais do que o sistema guarda por conexão
  let isSent;
  let isCut;
  const port = await serve(t, async (req, res) => {
    isSent = await endInChunks(res, body, 300);
    isCut = res.destroyed;
  });
  const stuck = net.connect(port, '127.0.0.1');
  stuck.on('error', () => {});
  stuck.pause();
  stuck.write(GET);
  for (let i = 0; i < 100 && isSent === undefined; i++) await delay(50);
  assert.equal(isSent, false);
  assert.equal(isCut, true);
});

test('quem lê devagar recebe tudo: o prazo é de cada parada, não do total', async () => {
  // sem socket: com a CPU ocupada, o do sistema leva centenas de ms para esvaziar
  let size = 0;
  let most = 0; // o que já saiu daqui e ele ainda não leu
  const slow = new Writable({
    highWaterMark: 1,
    write(chunk, _, done) {
      size += chunk.length;
      setTimeout(() => {
        most = Math.max(most, this.writableLength);
        done();
      }, 100);
    },
  });
  const body = Buffer.alloc(6 * 64 * 1024);
  assert.equal(await endInChunks(slow, body, 500), true);
  assert.equal(size, body.length);
  assert.ok(most <= 64 * 1024, `${most} bytes esperando a leitura`);
});

test('conexão derrubada com o fim da resposta ainda na fila não conta como entrega', async () => {
  const res = new Writable({
    write(_, __, done) {
      res.socket.destroyed = true; // como no Node: o destroy solta as escritas da fila, e o 'finish' dispara
      done();
    },
  });
  res.socket = { destroyed: false };
  assert.equal(await endInChunks(res, Buffer.from('fim'), 1_000), false);

  const dropped = new Writable({ write: () => setImmediate(() => dropped.destroy()) });
  assert.equal(await endInChunks(dropped, Buffer.from('fim'), 1_000), false);
});

test('pedidos em fila numa conexão são atendidos um por vez; fila longa demais derruba a conexão', async (t) => {
  let running = 0;
  let most = 0;
  let served = 0;
  let seen = 0;
  const paced = oneAtATime(async (req, res) => {
    most = Math.max(most, ++running);
    await delay(20);
    running--;
    served++;
    res.end('ok');
  });
  const port = await serve(t, (req, res) => {
    seen++;
    return paced(req, res);
  });
  assert.equal(await talk(port, GET.repeat(2), 2), 2);
  assert.equal(most, 1);
  served = seen = 0;
  await talk(port, GET.repeat(40), 40);
  while (running) await delay(5); // o que já estava em serviço termina
  assert.ok(served <= 1, `atendeu ${served} depois de cortar a conexão`);
  assert.equal(seen, 3, 'o resto do bloco nem chega ao servidor');
  assert.equal(await talk(port, GET + crowded(GET), 2), 0, 'na fila, cabeçalhos demais ocupariam memória fora da conta');
  const socket = net.connect(port, '127.0.0.1');
  for (const request of [GET, crowded(GET)]) assert.equal(await ask(socket, request), 1, 'fora dela, quem decide é o servidor');
  socket.destroy();
});

test('pedidos com corpo, colados num bloco, também enchem a fila, mesmo que cada resposta feche antes do pedido seguinte', async (t) => {
  let served = 0;
  const port = await serve(
    t,
    oneAtATime((req, res) => {
      served++;
      res.end('ok');
    }),
  );
  const tiny = 'POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nx';
  await talk(port, tiny.repeat(1_000), 1_000);
  assert.ok(served <= 2, `atendeu ${served} pedidos de um bloco só`);
  assert.equal(await talk(port, tiny.repeat(2), 2), 2);
});

test('pedido em fila não é atendido se a conexão caiu ou vai fechar: a resposta nunca sairia, e a vaga da chave ficaria presa', async (t) => {
  const endings = {
    'vai fechar': ({ socket }, res) => {
      socket.destroySoon = () => setTimeout(() => socket.destroy(), 100); // ainda está de pé na vez do segundo
      res.setHeader('Connection', 'close');
    },
    'cai antes da vez': ({ socket }, res) => res.on('close', () => socket.destroy()),
  };
  for (const [name, end] of Object.entries(endings)) {
    let served = 0;
    const port = await serve(
      t,
      oneAtATime((req, res) => {
        served++;
        end(req, res);
        res.end('ok');
      }),
    );
    await talk(port, GET.repeat(2), 2);
    assert.equal(served, 1, name);
  }
});

/** Antes do 24.24, nem destroy nem parser.remove interrompem o bloco que já chegou. Vale uma vez: o parser volta para a reserva do Node. */
function behaveLikeOldNode(socket) {
  const { parser, destroy } = socket;
  parser.remove = () => delete parser.remove;
  socket.destroy = () => setImmediate(() => destroy.call(socket));
}

test('derrubar a conexão ignora o resto do bloco também num Node antigo', async (t) => {
  let seen = 0;
  let read = 0;
  class IncomingMessage extends http.IncomingMessage {
    constructor(socket) {
      super(socket);
      read++;
    }
  }
  const paced = oneAtATime(() => delay(20));
  const onRequest = (req, res) => {
    if (!seen++) behaveLikeOldNode(req.socket);
    return paced(req, res);
  };
  const port = await serve(t, onRequest, { IncomingMessage });
  await talk(port, GET.repeat(40), 40);
  assert.equal(seen, 3);
  assert.equal(read, 4, 'o Node larga o bloco no primeiro pedido ignorado, em vez de ler um por um');
});

test('num Node antigo, um Upgrade no bloco ignorado não tira o ouvinte de erro da conexão: um erro nela derrubaria o processo', async (t) => {
  let socket;
  const port = await serve(
    t,
    oneAtATime((req, res) => {
      ({ socket } = req);
      behaveLikeOldNode(socket);
      cutUnreadBody(res);
      res.writeHead(401);
      res.end();
    }),
  );
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => {});
  client.write(`${POST}1\r\nx\r\n0\r\n\r\n${GET.replace('\r\n\r\n', '\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n')}`);
  await once(client, 'data');
  assert.ok(socket.listenerCount('error') > 0);
  client.destroy();
});

test('depois de uma recusa, para de ler a conexão e não atende mais nada do bloco que já chegou', async (t) => {
  let seen = 0;
  let socket;
  let isHidden = false;
  const refuse = oneAtATime((req, res) => {
    socket = req.socket;
    if (isHidden) delete req.headers['transfer-encoding']; // um Node antigo descarta calado os últimos cabeçalhos
    cutUnreadBody(res);
    res.writeHead(401);
    res.end();
  });
  const port = await serve(t, (req, res) => {
    seen++;
    refuse(req, res);
  });
  await talk(port, `${POST}1\r\nx\r\n0\r\n\r\n${GET}`, 2);
  assert.equal(seen, 1);

  isHidden = true;
  const client = net.connect(port, '127.0.0.1');
  client.on('error', () => {});
  client.write(crowded(POST));
  await once(client, 'data');
  client.write(`1000000\r\n${'x'.repeat(2 * 1024 * 1024)}`);
  await once(client, 'close');
  assert.ok(socket.bytesRead < 1024 * 1024, `leu ${socket.bytesRead} bytes depois da recusa`);
});

test('corpo em migalhas derruba a conexão, e em pedaços pequenos também, se ninguém o lê; com quem leia, passa', async (t) => {
  let received = 0;
  let pieces = 0;
  const port = await serve(
    t,
    oneAtATime(async (req, res) => {
      if (req.headers.host === 'ninguem-le') return new Promise(() => {});
      const { push } = req;
      req.push = (...args) => {
        pieces++;
        return push(...args);
      };
      try {
        for await (const chunk of req) received += chunk.length;
        res.end('ok');
      } catch {
        /* cortado no meio */
      }
    }),
  );
  const crumbs = `${'1\r\nx\r\n'.repeat(2_000)}0\r\n\r\n`;
  assert.equal(await talk(port, POST + crumbs, 1), 0);
  assert.ok(pieces < 300, 'não processa nem o resto do bloco que já chegou');
  received = 0;
  const small = `${`3c\r\n${'x'.repeat(60)}\r\n`.repeat(2_000)}0\r\n\r\n`;
  const socket = net.connect(port, '127.0.0.1');
  for (let i = 0; i < 3; i++) assert.equal(await ask(socket, POST + small), 1, 'também os pedidos seguintes da mesma conexão');
  socket.destroy();
  assert.equal(received, 3 * 2_000 * 60);
  assert.equal(await talk(port, POST.replace('Host: x', 'Host: ninguem-le') + small, 1), 0);
});
