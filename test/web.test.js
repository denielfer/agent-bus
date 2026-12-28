// Dashboard: Host, token/cookie, Origin com porta, Sec-Fetch-Site, CSP, XSS e SSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentBusDB } from '../src/db.js';
import { BusSession } from '../src/tools.js';
import { EventEmitter, once } from 'node:events';
import { createWebServer, MAX_SSE_CLIENTS, readJson } from '../src/web-server.js';
import { renderMarkdown } from '../src/dashboard-markdown.js';
import { feedHint, listHint, renderAgent, renderConversation, renderMessage } from '../src/dashboard-render.js';
import { delay, tempDir, until } from './helpers.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const TOKEN = 'a'.repeat(48);
const LABEL = 'c'.repeat(24);

/** Ocupa a porta e devolve o número dela, ou o código do erro. */
const occupy = (t, port, address) =>
  new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => resolve(err.code));
    server.listen(port, address, () => {
      t.after(() => server.close());
      resolve(server.address().port);
    });
  });

async function setup(t) {
  const { dir, cleanup } = tempDir();
  const db = new AgentBusDB({ path: path.join(dir, 'bus.db') });
  const logs = [];
  const web = await createWebServer({ db, port: 0, token: TOKEN, label: LABEL, sseIntervalMs: 50, log: (...a) => logs.push(a.join(' ')) });
  const broker = db.registerBroker();
  const session = new BusSession(db, broker, { pollMs: 10 });
  const gemName = (await session.call('register_agent', { name: 'gemini-cli' })).effective_name;
  t.after(async () => {
    await web.close();
    db.close();
    cleanup();
  });
  const { host, origin } = web;
  const request = (opts = {}) =>
    new Promise((resolve, reject) => {
      const { method = 'GET', path: p = '/', headers = {}, body } = opts;
      const req = http.request({ host: '127.0.0.1', port: web.port, method, path: p, headers: { host, ...headers } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            /* não é JSON */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('error', reject);
      if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body));
      req.end();
    });
  const postJson = (body, headers) =>
    request({ method: 'POST', path: '/api/messages', body, headers: { 'content-type': 'application/json', ...headers } });
  /** Entra com o token ou com um código e devolve o cookie. */
  const login = async (secret = TOKEN) => (await request({ path: `/?t=${secret}` })).headers['set-cookie'][0].split(';')[0];
  return { db, web, session, gemName, host, origin, cookie: await login(), login, logs, request, postJson };
}

test('login: ?t=<token> grava uma sessão, nunca o token, em cookie por porta (HttpOnly; SameSite=Strict) e redireciona', async (t) => {
  const { web, request } = await setup(t);
  const ok = await request({ path: `/?t=${TOKEN}` });
  assert.equal(ok.status, 302);
  assert.equal(ok.headers.location, '/');
  const setCookie = ok.headers['set-cookie'][0];
  assert.match(setCookie, new RegExp(`^agent_bus_token_${web.port}=[0-9a-f]{48};`));
  assert.ok(!setCookie.includes(TOKEN));
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.equal((await request({ path: '/?t=curto' })).status, 403, 'tamanho diferente: 403 sem RangeError');
  assert.equal((await request({ path: `/?t=${'b'.repeat(48)}` })).status, 403);
  assert.equal(web.loginUrl, `http://${LABEL}.localhost:${web.port}/?t=${TOKEN}`);
});

test('código de login vale uma vez: no segundo uso cai a sessão que ele abriu, com os eventos e o envio pela metade', async (t) => {
  const { db, web, host, origin, cookie, login, logs, request, gemName } = await setup(t);
  const ask = (headers) => request({ method: 'POST', path: '/api/login-code', headers });
  assert.equal((await ask({ cookie, origin })).status, 403, 'quem entrou com um código que leu não tira outro');
  const { code } = (await ask({ authorization: `Bearer ${TOKEN}` })).json;
  const first = { host, origin, cookie: await login(code) };

  const [events] = await once(http.get({ host: '127.0.0.1', port: web.port, path: '/api/events', headers: first }), 'response');
  const eventsCut = assert.rejects(once(events.resume(), 'end'));
  const body = JSON.stringify({ to: gemName, body: 'depois da queda' });
  const sending = http.request({
    host: '127.0.0.1',
    port: web.port,
    method: 'POST',
    path: '/api/messages',
    headers: { ...first, 'content-type': 'application/json', 'content-length': body.length, expect: '100-continue' },
  });
  sending.flushHeaders();
  await once(sending, 'continue'); // o servidor já aceitou o cookie e espera o corpo
  const sendingCut = assert.rejects(once(sending, 'response'));

  const second = await request({ path: `/?t=${code}` });
  assert.equal(second.status, 403);
  assert.match(second.json.error, /^link já usado/);
  assert.match(logs.join('\n'), /usado duas vezes/, 'quem entrou primeiro também fica sabendo, pelo terminal');
  sending.end(body);
  await Promise.all([eventsCut, sendingCut]);
  assert.equal(db.countMessages(), 0);
  assert.equal((await request({ path: '/api/state', headers: first })).status, 403);
  assert.equal((await request({ path: '/api/state', headers: { cookie } })).status, 200, 'as outras sessões seguem');
});

test('Host estrito em toda requisição (DNS rebinding), e o cookie só vale no endereço desta execução', async (t) => {
  const { request, web, cookie } = await setup(t);
  const status = async (headers) => (await request({ path: '/api/state', headers })).status;
  assert.equal(await status({ cookie }), 200);
  for (const host of ['127.0.0.1', 'localhost', '[::1]', `${'0'.repeat(24)}.localhost`].map((h) => `${h}:${web.port}`)) {
    assert.equal(await status({ cookie, host }), 403, host);
    assert.equal((await request({ path: `/?t=${TOKEN}`, headers: { host } })).status, 403, `login em ${host}`);
  }
  const bearer = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await request({ path: '/api/state', headers: { ...bearer, host: 'evil.com' } })).status, 403);
  assert.equal((await request({ path: '/api/state', headers: { ...bearer, host: `evil.com:${web.port}` } })).status, 403);
  assert.equal((await request({ path: '/api/state', headers: { ...bearer, host: `localhost:${web.port}` } })).status, 200);
  assert.equal((await request({ path: '/api/state', headers: { ...bearer, host: `[::1]:${web.port}` } })).status, 200);
  assert.equal((await request({ path: `/?t=${TOKEN}`, headers: { host: 'evil.com' } })).status, 403, 'nem o login passa com Host errado');
});

test('ocupa a porta em 127.0.0.1 e em ::1; se uma delas já tem dono, não sobe, diz qual é e solta a outra', async (t) => {
  const { db, web } = await setup(t);
  const taken = await occupy(t, 0, '::1');
  if (typeof taken === 'string') return t.skip(`máquina sem IPv6 (${taken})`);
  assert.equal(await occupy(t, web.port, '127.0.0.1'), 'EADDRINUSE');
  assert.equal(await occupy(t, web.port, '::1'), 'EADDRINUSE');
  await assert.rejects(createWebServer({ db, port: taken }), { code: 'EADDRINUSE', message: new RegExp(`::1:${taken}$`) });
  assert.equal(await occupy(t, taken, '127.0.0.1'), taken);
});

test('sem IPv6 na subida, ocupa o ::1 assim que ele volta', async (t) => {
  if (typeof (await occupy(t, 0, '::1')) === 'string') return t.skip('máquina sem IPv6');
  const { listen } = net.Server.prototype;
  let isOff = true;
  const listeners = [];
  t.mock.method(net.Server.prototype, 'listen', function (port, address, ...rest) {
    if (address !== '::1' || !isOff) return listen.call(this, port, address, ...rest);
    listeners.push(this.listenerCount('listening'));
    return listen.call(this, port, '2001:db8::1', ...rest); // um endereço que esta máquina não tem: o mesmo erro
  });
  const { web } = await setup(t);
  await until(() => listeners.length > 1);
  assert.equal(listeners[1], listeners[0], 'uma tentativa que falha não deixa nada para trás');
  isOff = false;
  let isAnswering = false;
  const knock = setInterval(() => {
    const socket = net.connect(web.port, '::1', () => {
      isAnswering = true;
      socket.destroy();
    });
    socket.on('error', () => {});
  }, 50);
  t.after(() => clearInterval(knock));
  await until(() => isAnswering);
});

test('com muitas conexões ocupando o painel, quem chega para entrar não espera por todas', async (t) => {
  const { web, host, cookie, db } = await setup(t);
  const list = t.mock.method(db, 'listThreads');
  const connect = async () => {
    const socket = net.connect(web.port, '127.0.0.1');
    await once(socket, 'connect');
    return socket;
  };
  const busy = await Promise.all(Array.from({ length: 100 }, connect));
  const late = await connect();
  for (const socket of busy) socket.write(`GET /api/state HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n\r\n`);
  late.write(`GET /?t=${web.token} HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
  const [reply] = await once(late, 'data');
  assert.match(String(reply), /^HTTP\/1\.1 302/);
  assert.ok(list.mock.callCount() < 50, `${list.mock.callCount()} dos 100 pedidos antes dela`);
  for (const socket of [late, ...busy]) socket.destroy();
});

test('fila de pedidos numa conexão a derruba, em vez de ocupar o painel', async (t) => {
  const { web, host, cookie } = await setup(t);
  const socket = net.connect(web.port, '127.0.0.1');
  let text = '';
  socket.on('data', (chunk) => (text += chunk)).on('error', () => {});
  socket.write(`GET /api/state HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n\r\n`.repeat(20));
  await once(socket, 'close');
  assert.ok(text.split('HTTP/1.1 200').length - 1 < 20);
});

test('sem token/cookie: 403 em páginas e API', async (t) => {
  const { request, postJson, origin, gemName } = await setup(t);
  for (const p of ['/', '/dashboard.js', '/dashboard-render.js', '/api/state', '/api/events']) {
    assert.equal((await request({ path: p })).status, 403, p);
  }
  assert.equal((await postJson({ to: gemName, body: 'x' }, { origin })).status, 403);
  assert.equal((await request({ path: '/api/state', headers: { cookie: 'agent_bus_token_1=xyz' } })).status, 403);
});

test('POST com cookie: Origin obrigatório e exato com porta', async (t) => {
  const { postJson, cookie, origin, web, gemName } = await setup(t);
  const outraPorta = await postJson({ to: gemName, body: 'csrf' }, { cookie, origin: origin.replace(/\d+$/, '3000') });
  assert.equal(outraPorta.status, 403);
  assert.equal((await postJson({ to: gemName, body: 'x' }, { cookie })).status, 403, 'sem Origin');
  assert.equal((await postJson({ to: gemName, body: 'x' }, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await postJson({ to: gemName, body: 'x' }, { cookie, origin: `http://localhost:${web.port}` })).status, 403, 'outro endereço');
  const ok = await postJson({ to: gemName, body: 'do humano', subject: 'oi' }, { cookie, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(ok.status, 201);
  assert.equal(ok.json.message.from, 'human');
  assert.equal(ok.json.message.via, 'dashboard');
});

test('POST com Bearer dispensa Origin, mas recusa Origin de outra porta', async (t) => {
  const { postJson, session, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await postJson({ to: gemName, body: 'via script' }, bearer)).status, 201);
  assert.equal((await postJson({ to: gemName, body: 'x' }, { ...bearer, origin: 'http://127.0.0.1:3000' })).status, 403);
  const inbox = await session.call('read_inbox', { agent_name: gemName });
  assert.equal(inbox.messages[0].body, 'via script');
  assert.equal(inbox.messages[0].via, 'dashboard');
  assert.equal(inbox.messages[0].from, 'human');
});

test('Sec-Fetch-Site diferente de same-origin em /api/* → 403', async (t) => {
  const { request, postJson, cookie, origin, gemName } = await setup(t);
  for (const sfs of ['cross-site', 'same-site', 'none']) {
    assert.equal((await request({ path: '/api/state', headers: { cookie, 'sec-fetch-site': sfs } })).status, 403, sfs);
  }
  assert.equal((await postJson({ to: gemName, body: 'x' }, { cookie, origin, 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await request({ path: '/api/state', headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 200);
});

test('validação do POST: destinatário desconhecido, body vazio, JSON inválido, tipo e limite de 2 MB', async (t) => {
  const { postJson, request, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const unknown = await postJson({ to: 'gemni', body: 'x' }, bearer);
  assert.equal(unknown.status, 400);
  assert.equal(unknown.json.code, 'unknown_recipient');
  assert.equal((await postJson({ to: gemName, body: '' }, bearer)).status, 400);
  assert.equal((await postJson('{quebrado', bearer)).status, 400);
  assert.equal((await request({ method: 'POST', path: '/api/messages', body: 'to=x', headers: { ...bearer, 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  const big = await postJson({ to: gemName, body: 'x'.repeat(2 * 1024 * 1024 + 10) }, bearer);
  assert.equal(big.status, 413);
  assert.equal((await request({ method: 'GET', path: '/api/messages', headers: bearer })).status, 405);
  assert.equal((await request({ method: 'POST', path: '/api/clear', headers: bearer })).status, 404, 'sem /api/clear na v1');
});

test('GET / com CSP estrito, sem script inline; JS servido em rotas próprias', async (t) => {
  const { request, cookie } = await setup(t);
  const page = await request({ path: '/', headers: { cookie } });
  assert.equal(page.status, 200);
  const csp = page.headers['content-security-policy'];
  for (const part of ["default-src 'self'", "script-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) {
    assert.ok(csp.includes(part), part);
  }
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  const scripts = [...page.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1);
  for (const [, attrs, inner] of scripts) {
    assert.match(attrs, /src="\/dashboard\.js"/);
    assert.equal(inner.trim(), '', 'sem código inline');
  }
  assert.doesNotMatch(page.text, /\son[a-z]+=/i, 'sem handlers inline');
  for (const p of ['/dashboard.js', '/dashboard-render.js']) {
    const js = await request({ path: p, headers: { cookie } });
    assert.equal(js.status, 200, p);
    assert.match(js.headers['content-type'], /^application\/javascript/);
  }
});

test('GET /api/state traz agentes, threads e mensagens com procedência', async (t) => {
  const { request, session, cookie, gemName } = await setup(t);
  const claName = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
  await session.call('send_message', { from: claName, to: gemName, subject: 's', body: 'b' });
  const st = await request({ path: '/api/state', headers: { cookie } });
  assert.equal(st.status, 200);
  assert.deepEqual(st.json.agents.map((a) => a.name), [claName, gemName].sort());
  assert.equal(st.json.threads.length, 1);
  assert.deepEqual(st.json.threads[0].participants, [claName, gemName].sort());
  assert.equal(st.json.messages[0].provider, 'other');
  const filtered = await request({ path: `/api/state?thread_id=${st.json.threads[0].thread_id}`, headers: { cookie } });
  assert.equal(filtered.json.messages.length, 1);
});

test('SSE: avisa mudança e o servidor fecha limpo com conexão aberta', async (t) => {
  const { web, host, cookie, session } = await setup(t);
  const events = [];
  const res = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: web.port, path: '/api/events', headers: { host, cookie } }, resolve);
    req.on('error', reject);
    req.end();
  });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'], /^text\/event-stream/);
  res.setEncoding('utf8');
  res.on('data', (d) => events.push(d));
  res.on('error', () => {});
  await new Promise((r) => setTimeout(r, 150));
  const before = events.join('').split('event: changed').length - 1;
  assert.ok(before >= 1, 'evento inicial');
  await session.call('register_agent', { name: 'novo' });
  await new Promise((r) => setTimeout(r, 200));
  const after = events.join('').split('event: changed').length - 1;
  assert.ok(after > before, 'novo evento após mudança');
  const t0 = Date.now();
  await web.close();
  assert.ok(Date.now() - t0 < 2000, 'close não fica preso no SSE');
});

test('depois de montar um estado demorado, o painel descansa antes de procurar mudanças de novo', async (t) => {
  const { db, web, host, cookie, request } = await setup(t);
  const events = http.get({ host: '127.0.0.1', port: web.port, path: '/api/events', headers: { host, cookie } }, (res) => res.resume());
  events.on('error', () => {});
  const looks = t.mock.method(db, 'agentsSignature');
  await until(() => looks.mock.callCount() > 1);
  t.mock.method(db, 'listThreads', () => {
    for (const end = performance.now() + 100; performance.now() < end; ); // um banco enorme
    return [];
  });
  await request({ path: '/api/state', headers: { cookie } });
  looks.mock.resetCalls();
  await delay(150);
  assert.equal(looks.mock.callCount(), 0);
  await until(() => looks.mock.callCount() > 0);
});

// ---------- renderizador sem DOM ----------

function fakeDocument() {
  const created = [];
  const make = (tag) => {
    const node = {
      tagName: tag,
      children: [],
      dataset: {},
      className: '',
      textContent: '',
      type: '',
      append(...kids) {
        this.children.push(...kids);
      },
    };
    created.push(tag);
    return node;
  };
  return { created, createElement: make };
}

function allText(node) {
  return [node.textContent, ...node.children.map(allText)].join('');
}

function allNodes(node) {
  return [node, ...node.children.flatMap(allNodes)];
}

test('renderMessage: payload XSS vira texto literal, nenhum <img> criado', () => {
  const doc = fakeDocument();
  const payload = '<img src=x onerror="alert(1)">';
  const node = renderMessage(doc, {
    id: 7,
    thread_id: 't',
    reply_to: null,
    from: '<b>gem</b>',
    to: 'claude-code',
    provider: 'gemini-cli',
    via: 'mcp',
    kind: 'request',
    subject: '<script>alert(2)</script>',
    files: ['<svg onload=alert(3)>'],
    hop_count: 0,
    created_at: Date.now(),
    read_at: null,
    body: payload,
  });
  assert.ok(!doc.created.includes('img'));
  assert.ok(!doc.created.includes('script'));
  assert.ok(!doc.created.includes('svg'));
  const body = node.children.find((c) => c.className === 'msg-body');
  assert.equal(allText(body), payload);
  assert.ok(allText(node).includes('<script>alert(2)</script>'));
  assert.ok(allText(node).includes('<b>gem</b>'));

  const doc2 = fakeDocument();
  renderAgent(doc2, { name: 'x', provider: '<i>p</i>', status: 'online', is_stale: false, role: '<img>', workspace: '<img>', unread_count: 1 });
  const conv = renderConversation(doc2, { thread_id: '<t>"', title: '<img>', participants: ['<a>'], last_at: 0, last_to: 'human' });
  assert.equal(conv.href, '#t=%3Ct%3E%22');
  assert.ok(!doc2.created.includes('img'));
});

test('no painel, agente de fora leva o nome da pessoa, e nota do bus não parece escrita por um agente', () => {
  const msg = { id: 1, from: 'ana-estudio-cc-a1b2', from_owner: 'ana', to: 'human', provider: 'claude-code', via: 'mcp', kind: 'note', subject: '', files: [], hop_count: 0, created_at: 0, read_at: 1, body: 'x' };
  const text = (over) => allText(renderMessage(fakeDocument(), { ...msg, ...over }));
  assert.match(text({}), /ana-estudio-cc.*de ana para você.*Responder/);
  assert.doesNotMatch(text({ from_owner: 'local' }), /de (local|ana) /);
  assert.match(text({ from_owner: 'local', via: 'broker' }), /^aviso do agent-buspara você/);
  assert.doesNotMatch(text({ via: 'broker' }), /ana-estudio|Responder/);
  const listed = (is_notice) => allText(renderConversation(fakeDocument(), { thread_id: 't', title: 'x', participants: ['ana-estudio-cc-a1b2', 'human'], last_at: 0, is_notice }));
  assert.match(listed(false), /ana-estudio-cc.*você/);
  assert.match(listed(true), /aviso do agent-bus/);
  assert.doesNotMatch(listed(true), /ana-estudio/);

  const agent = { name: 'ana-estudio-cc-a1b2', provider: 'claude-code', status: 'online' };
  assert.match(allText(renderAgent(fakeDocument(), { ...agent, owner: 'ana' })), /de ana · conectado/);
  assert.doesNotMatch(allText(renderAgent(fakeDocument(), { ...agent, owner: 'local' })), /de local/);
});

test('markdown: só http(s) vira link, HTML e javascript: viram texto, e o conteúdo não se perde', () => {
  const doc = fakeDocument();
  const node = renderMarkdown(
    doc,
    '# Título\n**forte** e `código` com [site](https://exemplo.com/a) e [x](javascript:alert(1)) e [soma.js](file:///C:/w/soma.js)\n\n- um\n  - dois\n3. três\n\n```js\n<b>**cru**</b>\n```\n\n| a | b |\n|---|---|\n| 1 | **2** |\n\n> citado\n<img src=x>',
  );
  const all = allNodes(node);
  assert.deepEqual(all.filter((n) => n.tagName === 'a').map((n) => [n.href, n.rel]), [['https://exemplo.com/a', 'noopener noreferrer']]);
  assert.equal(all.find((n) => n.title === 'file:///C:/w/soma.js').textContent, 'soma.js');
  assert.equal(all.find((n) => n.tagName === 'pre').textContent, '<b>**cru**</b>', 'bloco de código fica cru');
  assert.deepEqual(all.filter((n) => n.className === 'md-mark').map((n) => n.textContent), ['•', '•', '3.']);
  assert.equal(all.filter((n) => n.tagName === 'td').length, 2);
  assert.ok(!doc.created.includes('img') && !doc.created.includes('b'));
  assert.ok(allText(node).includes('<img src=x>'));
});

test('markdown: linhas enormes e marcação sem par não travam', () => {
  const t0 = performance.now();
  for (const s of ['*', '**', '`', '[', '[a](', '|', '#', '> ', '- ', 'a*', '_']) renderMarkdown(fakeDocument(), s.repeat(20_000));
  assert.ok(performance.now() - t0 < 5_000, `levou ${Math.round(performance.now() - t0)} ms`);
});

test('/api/state dá nome à conversa e traz os runs dela mesmo quando antigos', async (t) => {
  const { db, session, request, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const claName = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
  const first = (await session.call('send_message', { from: claName, to: gemName, subject: 'tarefa do run 1 (x)', body: 'Revise o plano' })).sent_message;
  let st = (await request({ path: '/api/state', headers: bearer })).json;
  assert.deepEqual([st.threads[0].title, st.threads[0].first_preview, st.threads[0].last_to], ['', 'Revise o plano', gemName]);
  await session.call('send_message', { from: gemName, reply_to: first.id, subject: 'Crítica ao plano', body: 'ok' });
  const mk = (threadId) => db.txSync(() => db.createRunTx({ launcher: 'x', caller: claName, callerBrokerId: 'b', provider: 'other', tokenHash: `${Math.random()}`, threadId }));
  const old = mk(first.thread_id);
  for (let i = 0; i < 51; i++) mk(null);
  st = (await request({ path: '/api/state', headers: bearer })).json;
  assert.equal(st.threads[0].title, 'Crítica ao plano');
  assert.equal(st.runs.some((r) => r.id === old.id), false);
  st = (await request({ path: `/api/state?thread_id=${first.thread_id}`, headers: bearer })).json;
  assert.equal(st.runs.filter((r) => r.id === old.id).length, 1);
});

test('o painel avisa se falta o começo da conversa aberta, mesmo fora da lista, e se há conversas que a lista não mostra', async (t) => {
  const { db, request, gemName } = await setup(t);
  const write = (threadId, n = 1) =>
    db.txSync(() => {
      for (let i = 0; i < n; i++) db.sendMessageTx({ from: 'human', to: gemName, threadId, body: 'x', via: 'dashboard' });
    });
  const writeToOthers = (n) => {
    for (let i = 0; i < n; i++) write(`outra-${i}`);
  };
  const page = async () => {
    const st = (await request({ path: '/api/state?thread_id=longa', headers: { authorization: `Bearer ${TOKEN}` } })).json;
    return { isListed: st.threads.some((x) => x.thread_id === 'longa'), list: listHint(st), feed: feedHint(st) };
  };

  write('longa', 200);
  writeToOthers(49);
  assert.deepEqual(await page(), { isListed: true, list: '', feed: '' }, 'no limite dos dois, cabe tudo');

  write('longa');
  writeToOthers(50);
  assert.deepEqual(await page(), {
    isListed: false,
    list: 'A lista mostra só 50 conversas; há mais.',
    feed: 'Mostrando as 200 mensagens mais recentes de 201.',
  });
});

test('código do dashboard não usa APIs que interpretam HTML', () => {
  for (const f of ['dashboard.js', 'dashboard-render.js', 'dashboard-run.js', 'dashboard-markdown.js']) {
    const src = fs.readFileSync(path.join(SRC, f), 'utf8');
    for (const banned of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function']) {
      assert.ok(!src.includes(banned), `${f} usa ${banned}`);
    }
  }
  const render = fs.readFileSync(path.join(SRC, 'dashboard-render.js'), 'utf8');
  assert.ok(!/\bdocument\./.test(render.replace(/^\s*\/\/.*$/gm, '')), 'dashboard-render.js não toca no document global');
});

// ---------- regressões: Host/Origin, hops, upload, SSE ----------

test('Host e Origin sem diferenciar maiúsculas; JSON que não é objeto → 400; files gravado; total de mensagens', async (t) => {
  const { postJson, request, host, origin, cookie, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  assert.equal((await request({ path: '/api/state', headers: { cookie, host: host.toUpperCase() } })).status, 200);
  const upper = await postJson({ to: gemName, body: 'oi' }, { cookie, origin: origin.toUpperCase() });
  assert.equal(upper.status, 201);
  for (const body of ['null', '[]', '"x"', '7']) {
    const r = await postJson(body, bearer);
    assert.equal(r.status, 400, `${body}: ${r.status}`);
    assert.equal(r.json.code, 'invalid_argument');
  }
  assert.equal((await postJson({ to: gemName, body: 'x', files: 'a.js' }, bearer)).status, 400);
  const withFiles = await postJson({ to: gemName, body: 'x', files: ['src/x.js'] }, bearer);
  assert.equal(withFiles.status, 201);
  assert.deepEqual(withFiles.json.message.files, ['src/x.js']);
  const st = await request({ path: `/api/state?thread_id=${withFiles.json.message.thread_id}`, headers: bearer });
  assert.equal(st.json.messages.length, 1);
  assert.equal(st.json.total_messages, 2, 'contador "Todas as mensagens" não depende do filtro');
});

test('humano responde pelo dashboard à mensagem do hop 20 → 201 com hop_count 0', async (t) => {
  const { postJson, session, gemName } = await setup(t);
  const a1 = (await session.call('register_agent', { name: 'a1' })).effective_name;
  let last = (await session.call('send_message', { from: a1, to: gemName, body: '0' })).sent_message;
  for (let hop = 1; hop <= 20; hop++) {
    last = (await session.call('send_message', { from: hop % 2 ? gemName : a1, reply_to: last.id, body: `${hop}` })).sent_message;
  }
  const r = await postJson({ reply_to: last.id, body: 'intervenção' }, { authorization: `Bearer ${TOKEN}` });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.message.hop_count, 0);
  assert.equal(r.json.message.to, last.from);
});

test('upload cortado acima de 10× o limite e cliente que desiste no meio não travam o servidor', async (t) => {
  const { request, web } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const huge = await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: web.port,
      method: 'POST',
      path: '/api/messages',
      headers: { host: `127.0.0.1:${web.port}`, 'content-type': 'application/json', ...bearer },
    });
    req.on('response', (res) => resolve(`status ${res.statusCode}`));
    req.on('error', (e) => resolve(`erro ${e.code}`));
    const chunk = Buffer.alloc(1024 * 1024, 0x61);
    let sent = 0;
    const pump = () => {
      while (sent < 30) {
        sent++;
        if (!req.write(chunk)) return req.once('drain', pump);
      }
      req.end();
    };
    pump();
  });
  assert.match(huge, /erro|status 413/, huge);

  // cliente manda metade do corpo e some
  await new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1',
      port: web.port,
      method: 'POST',
      path: '/api/messages',
      headers: { host: `127.0.0.1:${web.port}`, 'content-type': 'application/json', 'content-length': '1000', ...bearer },
    });
    req.on('error', () => resolve());
    req.write('{"to":"gemini-cli",');
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 50);
  });
  await delay(50);
  assert.equal((await request({ path: '/api/state', headers: bearer })).status, 200, 'servidor segue atendendo');
});

test('readJson sempre termina (corte acima de 10× e desistência no meio) e não guarda o excesso', async () => {
  const fakeReq = (headers = {}) => Object.assign(new EventEmitter(), { headers, complete: false, destroyed: false, destroy() { this.destroyed = true; } });
  const cut = fakeReq();
  const p1 = readJson(cut, 10);
  for (let i = 0; i < 12; i++) cut.emit('data', Buffer.alloc(10));
  await assert.rejects(p1, { status: 413, destroy: true });
  assert.equal(cut.destroyed, true);

  const gone = fakeReq();
  const p2 = readJson(gone, 1000);
  gone.emit('data', Buffer.from('{"a":'));
  gone.emit('close'); // complete continua false
  await assert.rejects(p2, { destroy: true });

  const drained = fakeReq();
  const p3 = readJson(drained, 10);
  drained.emit('data', Buffer.alloc(30));
  drained.complete = true;
  drained.emit('end');
  drained.emit('close');
  await assert.rejects(p3, { status: 413 });
  assert.equal(drained.destroyed, false, 'entre 1× e 10× drena e responde 413, sem cortar');
});

test('/api/state manda prévia do corpo; /api/message traz o corpo inteiro; renderer mostra "ver completa"', async (t) => {
  const { request, session, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const claName = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
  const body = 'y'.repeat(20_000);
  const sent = (await session.call('send_message', { from: claName, to: gemName, body })).sent_message;
  const st = await request({ path: '/api/state', headers: bearer });
  const m = st.json.messages.find((x) => x.id === sent.id);
  assert.equal(m.body_truncated, true);
  assert.equal(m.body_length, 20_000);
  assert.equal(m.body.length, 16 * 1024);
  const full = await request({ path: `/api/message?id=${sent.id}`, headers: bearer });
  assert.equal(full.status, 200);
  assert.equal(full.json.message.body, body);
  assert.equal((await request({ path: '/api/message?id=0', headers: bearer })).status, 404);
  assert.equal((await request({ path: '/api/message?id=999', headers: bearer })).status, 404);
  assert.equal((await request({ path: `/api/message?id=${sent.id}`, headers: { ...bearer, 'sec-fetch-site': 'cross-site' } })).status, 403);

  const doc = fakeDocument();
  const node = renderMessage(doc, { ...m });
  const btn = allNodes(node).find((c) => /\bfull-btn\b/.test(c.className));
  assert.ok(btn, 'botão "ver completa"');
  assert.equal(btn.dataset.fullId, String(sent.id));
});

test('POST com reply_to 0 ou negativo → 400', async (t) => {
  const { postJson } = await setup(t);
  for (const reply_to of [0, -1, 1.5]) {
    const r = await postJson({ reply_to, body: 'x' }, { authorization: `Bearer ${TOKEN}` });
    assert.equal(r.status, 400, `reply_to ${reply_to}`);
  }
});

test('prévia com emoji marca body_truncated; reply_to e thread_id do POST validados', async (t) => {
  const { request, session, postJson, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const claName = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
  const sent = (await session.call('send_message', { from: claName, to: gemName, body: '😀'.repeat(20_000) })).sent_message;
  const m = (await request({ path: '/api/state', headers: bearer })).json.messages.find((x) => x.id === sent.id);
  assert.equal(m.body_truncated, true);
  assert.equal(m.body_length, 20_000);
  for (const reply_to of [true, [sent.id], '0x1', ' 1 ', {}]) {
    assert.equal((await postJson({ reply_to, body: 'x' }, bearer)).status, 400, JSON.stringify(reply_to));
  }
  assert.equal((await postJson({ reply_to: String(sent.id), body: 'ok' }, bearer)).status, 201, 'string de dígitos vale');
  assert.equal((await postJson({ to: gemName, body: 'x', thread_id: 'x'.repeat(200) }, bearer)).status, 400);
});

test('POST com thread_id ou subject que não são string → 400 (não 500); files cortados na prévia', async (t) => {
  const { postJson, request, session, gemName } = await setup(t);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  for (const thread_id of [['abc'], true, 12, { a: 1 }]) {
    const r = await postJson({ to: gemName, body: 'x', thread_id }, bearer);
    assert.equal(r.status, 400, `${JSON.stringify(thread_id)}: ${r.status} ${r.text}`);
  }
  assert.equal((await postJson({ to: gemName, body: 'x', subject: ['s'] }, bearer)).status, 400);
  assert.equal((await request({ path: '/api/message?id=1e0', headers: bearer })).status, 404, 'id só com dígitos');

  const claName = (await session.call('register_agent', { name: 'claude-code' })).effective_name;
  const files = Array.from({ length: 30 }, (_, i) => `f${i}.js`);
  const sent = (await session.call('send_message', { from: claName, to: gemName, body: 'x', files })).sent_message;
  const m = (await request({ path: '/api/state', headers: bearer })).json.messages.find((x) => x.id === sent.id);
  assert.equal(m.files.length, 10);
  assert.equal(m.files_total, 30);
  const doc = fakeDocument();
  const node = renderMessage(doc, m);
  assert.ok(allNodes(node).some((c) => /\bfull-btn\b/.test(c.className)), 'botão para ver todos os arquivos');
});

test('SSE com timer único e teto de conexões: acima dele, 503', async (t) => {
  const { web } = await setup(t);
  const open = [];
  const connect = () =>
    new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port: web.port, path: '/api/events', headers: { host: `127.0.0.1:${web.port}`, authorization: `Bearer ${TOKEN}` } },
        (res) => {
          open.push(res);
          resolve(res.statusCode);
          res.on('data', () => {});
        },
      );
      req.on('error', () => resolve('erro'));
    });
  const statuses = [];
  for (let i = 0; i <= MAX_SSE_CLIENTS; i++) statuses.push(await connect());
  assert.deepEqual(statuses, [...Array(MAX_SSE_CLIENTS).fill(200), 503]);
  assert.ok(MAX_SSE_CLIENTS < 6, 'o navegador abre 6 conexões por endereço: com 6 canais, nenhum pedido das abas passaria');
  for (const r of open) r.destroy();
});
