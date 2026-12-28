// Lado navegador do dashboard: rota no hash, estado do servidor e o que se repinta. O desenho de cada
// peça está em dashboard-render.js e dashboard-run.js (textContent; nada de HTML em string).
import { conversationTitle, dayKey, describeNow, el, feedHint, formatDay, isActive, isRunAgent, listHint, renderAgent, renderConversation, renderMessage, shortName } from './dashboard-render.js';
import { reveal } from './dashboard-markdown.js';
import { RunBlock } from './dashboard-run.js';

const $ = (id) => document.getElementById(id);
const MAX_FULL = 50;
const ENDED = 'esta aba não vale mais: o dashboard parou ou foi ligado de novo, ou alguém usou o mesmo link depois de você. Copie a URL que está no terminal e cole numa aba nova: o que você digitou continua nesta. Se não tiver o terminal, rode node src/cli.js --open-web';
let state = null;
let route = { view: 'home' }; // home | thread { id } | new { to }
let shown = null; // conversa pintada na tela (thread_id, '\u0000new' ou null)
let requestSeq = 0; // descarta respostas que chegam depois de uma troca de conversa
let loading = false;
let pending = false;
let ended = false; // o servidor não aceita mais esta aba: insistir não adianta
let replyTo = null; // mensagem que está sendo respondida
let wanted = null; // quem recebe: pedido na rota ou na resposta, ou escolhido à mão; null = o padrão da conversa
let painted = null; // o `wanted` que o campo mostra agora
let blocks = new Map(); // run id → RunBlock da conversa aberta
const full = new Map(); // id → mensagem inteira, pedida pelo botão
const drafts = new Map(); // conversa → { text, to } não enviado
const unfolded = new Set(); // ids de pedidos longos abertos

// ---------- rota ----------

function parseRoute() {
  const m = /^#(t|new|run)=?(.*)$/.exec(location.hash);
  if (!m) return { view: 'home' };
  let value;
  try {
    value = decodeURIComponent(m[2]);
  } catch {
    return { view: 'home' };
  }
  if (m[1] === 't') return { view: 'thread', id: value };
  if (m[1] === 'new') return { view: 'new', to: value };
  return { view: 'run', id: Number(value) };
}

function go() {
  route = parseRoute();
  requestSeq++; // invalida a carga em andamento da conversa anterior
  loading = false;
  pending = false;
  setReply(null);
  wanted = route.view === 'new' ? route.to : null;
  $('agents-menu').open = false;
  loadState();
}
window.addEventListener('hashchange', go);

// ---------- estado ----------

async function loadState() {
  if (loading) {
    pending = true;
    return;
  }
  loading = true;
  const seq = ++requestSeq;
  try {
    const qs = route.view === 'thread' ? `?thread_id=${encodeURIComponent(route.id)}` : '';
    const res = await fetch(`/api/state${qs}`, { credentials: 'same-origin' });
    // sem JSON, quem atende na porta já é outro programa. A aba volta a valer se a pessoa entrar de novo em outra: o cookie é um só
    ended = res.status === 403 || !res.headers.get('content-type')?.startsWith('application/json');
    if (ended) throw new Error(ENDED);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const next = await res.json();
    if (seq !== requestSeq) return;
    state = next;
    if (redirect()) return;
    render();
    setNotice('');
  } catch (err) {
    if (seq === requestSeq) setNotice(`Não consegui carregar: ${err.message}`);
  } finally {
    if (seq === requestSeq) {
      loading = false;
      if (pending) {
        pending = false;
        loadState();
      }
    }
  }
}

/** Sem conversa escolhida, abre a que tem alguém trabalhando ou a mais recente (na tela estreita, fica a lista). */
function redirect() {
  let target;
  if (route.view === 'run') target = state.runs.find((r) => r.id === route.id)?.thread_id;
  else if (route.view !== 'home' || matchMedia('(max-width: 760px)').matches) return false;
  target ??= state.runs.find(isActive)?.thread_id ?? state.threads[0]?.thread_id;
  if (!target) return false;
  history.replaceState(null, '', `#t=${encodeURIComponent(target)}`);
  go();
  return true;
}

function setNotice(text) {
  $('notice').textContent = text;
  $('notice').hidden = !text;
}

// ---------- pintura ----------

/**
 * Deixa `box` com os itens dados, reusando os nós cuja assinatura não mudou: foco, seleção de texto e
 * detalhes abertos sobrevivem às atualizações. Um nó com texto selecionado só é trocado depois.
 */
function reconcile(box, items) {
  const old = box.keyed ?? new Map();
  const keyed = new Map();
  const sel = document.getSelection();
  // o que saiu vai antes: no caminho do cursor, faria todos os seguintes mudarem de lugar, e isso perde a rolagem, a seleção e o foco
  const kept = new Set(items.map((it) => it.key));
  for (const [key, { node }] of old) if (!kept.has(key)) node.remove();
  let cursor = box.firstChild;
  for (const it of items) {
    let entry = old.get(it.key);
    const selecting = entry && sel && !sel.isCollapsed && entry.node.contains(sel.anchorNode);
    if (!entry || (entry.sig !== it.sig && !selecting)) {
      const node = it.render();
      if (entry) {
        const focused = entry.node === document.activeElement;
        if (cursor === entry.node) cursor = node;
        entry.node.replaceWith(node);
        if (focused) node.focus();
      }
      entry = { node, sig: it.sig };
    }
    keyed.set(it.key, entry);
    if (entry.node === cursor) cursor = cursor.nextSibling;
    else box.insertBefore(entry.node, cursor);
  }
  while (cursor) {
    const next = cursor.nextSibling;
    cursor.remove();
    cursor = next;
  }
  box.keyed = keyed;
}

function render() {
  renderSidebar();
  renderAgents();
  renderMain();
  const active = state.runs.filter(isActive);
  for (const r of active) showActivity(r.id, r.activity); // a aba sem canal de eventos só recebe o andamento por aqui
  document.title = active.length ? `(${active.length}) agent-bus` : 'agent-bus';
}

const runsOf = (threadId) => state.runs.filter((r) => r.thread_id === threadId);

/** Linha de aviso na lista ou na conversa. Sem texto, nenhum item. */
const hint = (key, text) => (text ? [{ key, sig: text, render: () => el(document, 'p', 'empty', text) }] : []);

function renderSidebar() {
  const heading = (key, text) => ({ key, sig: text, render: () => el(document, 'h2', '', text) });
  const live = [];
  const rest = [];
  let group = '';
  for (const t of state.threads) {
    const runs = runsOf(t.thread_id);
    const selected = route.view === 'thread' && route.id === t.thread_id;
    const isLive = runs.some(isActive);
    // `activity` fica fora da assinatura: a linha "agora" é atualizada sozinha, sem refazer o item
    const sig = JSON.stringify([t, selected, dayKey(state.now), runs.map((r) => [r.id, r.status])]);
    const item = { key: t.thread_id, sig, render: () => renderConversation(document, t, runs, { selected, now: state.now }) };
    if (isLive) {
      live.push(item);
      continue;
    }
    const day = formatDay(t.last_at, state.now);
    const label = day === 'Hoje' || day === 'Ontem' ? day : 'Antes';
    if (label !== group) rest.push(heading(`\u0000${label}`, label));
    group = label;
    rest.push(item);
  }
  rest.push(...hint('\u0000limite', listHint(state)));
  const empty = hint('\u0000vazio', 'Nenhuma conversa ainda. Elas aparecem aqui quando um agente manda uma mensagem ou cria um subagente.');
  reconcile($('conversations'), live.length || rest.length ? [...(live.length ? [heading('\u0000live', 'Trabalhando agora'), ...live] : []), ...rest] : empty);
}

function renderAgents() {
  // agentes de run já aparecem nas conversas; aqui ficam os que se conectaram por conta própria
  const agents = state.agents.filter((a) => !isRunAgent(a.name)).sort((a, b) => (a.status === 'offline') - (b.status === 'offline'));
  const online = agents.filter((a) => a.status !== 'offline').length;
  const cut = state.agents_truncated ? ' (há mais: lista cortada pelo tamanho)' : '';
  $('agents-count').textContent = `${online === 1 ? '1 agente conectado' : `${online} agentes conectados`}${cut}`;
  $('agents-menu').classList.toggle('any-online', online > 0);
  reconcile($('agents'), agents.map((a) => ({ key: a.name, sig: JSON.stringify([a.status, a.is_stale, a.unread_count, a.provider, a.role, a.workspace]), render: () => renderAgent(document, a) })));
}

function renderMain() {
  const view = route.view === 'thread' ? route.id : route.view === 'new' ? '\u0000new' : null;
  const changed = view !== shown;
  const feed = $('feed');
  if (changed) {
    if (shown !== null) drafts.set(shown, { text: $('body').value, to: $('to').value });
    const draft = drafts.get(view);
    $('body').value = draft?.text ?? '';
    if (draft?.text) wanted ||= draft.to; // o texto volta com quem ia recebê-lo
    shown = view;
    for (const b of blocks.values()) b.closed = true;
    blocks = new Map();
    feed.keyed = undefined;
    feed.replaceChildren();
  }
  document.body.classList.toggle('has-main', view !== null);
  $('composer').hidden = view === null;
  $('subject').hidden = route.view !== 'new';
  if (route.view === 'thread') {
    const thread = state.threads.find((t) => t.thread_id === route.id);
    $('title').textContent = reveal(thread ? conversationTitle(thread) : (state.messages[0]?.subject || 'Conversa'));
    keepScroll(() => renderFeed());
    if (changed) openAt();
  } else {
    $('title').textContent = route.view === 'new' ? 'Nova mensagem' : '';
    if (changed && route.view === 'new') $('body').focus();
  }
  renderRecipients(changed);
  updateJump();
}

function renderFeed() {
  const runs = runsOf(route.id);
  const byTask = new Map(runs.map((r) => [r.task_message_id, r]));
  const items = [];
  let day = '';
  const block = (r) => {
    let b = blocks.get(r.id);
    if (b) b.update(r);
    else blocks.set(r.id, (b = new RunBlock({ doc: document, run: r, onError: setNotice, onChange: keepScroll })));
    return { key: `r${r.id}`, sig: '', render: () => b.root };
  };
  // run cujo pedido não está nesta página (conversa longa ou retenção): entra pela data
  const loose = runs.filter((r) => !state.messages.some((m) => m.id === r.task_message_id)).sort((a, b) => a.id - b.id);
  for (const raw of state.messages) {
    while (loose.length && loose[0].created_at < raw.created_at) items.push(block(loose.shift()));
    const m = full.has(raw.id) ? { ...raw, ...full.get(raw.id), body_truncated: false, files_total: undefined } : raw;
    if (dayKey(m.created_at) !== day) {
      day = dayKey(m.created_at);
      const text = formatDay(m.created_at, state.now);
      items.push({ key: `d${day}`, sig: text, render: () => el(document, 'div', 'day', text) });
    }
    const opts = { clamp: byTask.has(m.id), expanded: unfolded.has(m.id) };
    items.push({ key: `m${m.id}`, sig: `${m.read_at}|${opts.clamp}|${opts.expanded}|${full.has(m.id)}`, render: () => renderMessage(document, m, opts) });
    if (byTask.has(m.id)) items.push(block(byTask.get(m.id)));
  }
  items.push(...loose.map(block));
  items.unshift(...hint('antigas', feedHint(state)));
  if (!items.length) items.push(...hint('vazio', 'Esta conversa não tem mensagens guardadas.'));
  reconcile($('feed'), items);
}

// ---------- rolagem ----------

const scroller = $('scroll');
const fromBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;

/** Aplica a mudança; quem estava no fim continua no fim, quem lia mais acima não se mexe. */
function keepScroll(change) {
  const follow = fromBottom() < 60;
  change();
  if (follow) scroller.scrollTop = scroller.scrollHeight;
  updateJump();
}

/** Ao abrir: com alguém trabalhando, no fim; senão, no começo da última mensagem (que pode ser longa). */
function openAt() {
  const last = [...$('feed').querySelectorAll('.msg')].at(-1);
  if (runsOf(route.id).some(isActive) || !last) scroller.scrollTop = scroller.scrollHeight;
  else scroller.scrollTop = last.offsetTop - 24;
}

function updateJump() {
  $('jump').hidden = fromBottom() < 200;
}
scroller.addEventListener('scroll', updateJump, { passive: true });
$('jump').addEventListener('click', () => {
  scroller.scrollTop = scroller.scrollHeight;
});

$('feed').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  if (btn.dataset.foldId) {
    const id = Number(btn.dataset.foldId);
    if (!unfolded.delete(id)) unfolded.add(id);
    renderFeed();
  } else if (btn.dataset.replyTo) {
    setReply(state.messages.find((m) => String(m.id) === btn.dataset.replyTo) ?? null);
    $('body').focus();
  } else if (btn.dataset.fullId) {
    try {
      const res = await fetch(`/api/message?id=${encodeURIComponent(btn.dataset.fullId)}`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { message } = await res.json();
      full.set(message.id, { body: message.body, files: message.files });
      while (full.size > MAX_FULL) full.delete(full.keys().next().value);
      if (route.view === 'thread') renderFeed();
    } catch (err) {
      setNotice(`Não consegui abrir a mensagem: ${err.message}`);
    }
  }
});

// ---------- escrever ----------

/** Quem pode receber: run encerrado não lê mais nada, então fica de fora. */
function recipients() {
  const alive = new Set(state.runs.filter(isActive).map((r) => r.agent_name));
  const can = state.agents.filter((a) => !isRunAgent(a.name) || alive.has(a.name));
  if (route.view !== 'thread') return can;
  const people = new Set([...(state.threads.find((t) => t.thread_id === route.id)?.participants ?? []), ...state.messages.flatMap((m) => [m.from, m.to])]);
  return can.filter((a) => people.has(a.name));
}

function renderRecipients(changed) {
  const sel = $('to');
  const list = recipients();
  const sig = JSON.stringify(list.map((a) => [a.name, a.owner, a.status]));
  if (!changed) wanted ??= painted; // a mesma conversa outra vez: vale quem já estava no campo
  // lista nova espera você soltar o campo; destinatário novo, não
  if (changed || wanted !== painted || (sel.dataset.sig !== sig && document.activeElement !== sel)) {
    sel.replaceChildren(...list.map((a) => {
      const o = el(document, 'option', '', [a.name, a.owner !== 'local' && `de ${a.owner}`, a.status === 'offline' && '(desconectado)'].filter(Boolean).join(' '));
      o.value = a.name;
      return o;
    }));
    const names = list.map((a) => a.name);
    // Só uma conversa recém-aberta tem padrão: o último que falou e ainda pode ler. Depois, vale quem foi pedido ou
    // escolhido. Se ele saiu, fica por escolher: trocar calado mandaria ao agente errado, que pode ser de outra pessoa.
    wanted ??= [...state.messages].reverse().flatMap((m) => [m.from, m.to]).find((n) => names.includes(n)) ?? '';
    const gone = !names.includes(wanted);
    if (gone) {
      const o = el(document, 'option', '', wanted ? `${shortName(wanted)} não lê mais mensagens; escolha outro` : 'Escolha quem recebe');
      o.value = '';
      sel.prepend(o);
    }
    sel.value = gone ? '' : wanted;
    painted = wanted;
    sel.dataset.sig = sig;
  }
  const none = !list.length;
  $('composer').classList.toggle('is-closed', none);
  document.body.classList.toggle('no-reply', none);
  $('closed').hidden = !none;
  $('closed').textContent = route.view === 'new' ? 'Nenhum agente no bus para receber mensagens.' : 'Ninguém desta conversa está mais no bus para ler uma resposta.';
}

function setReply(msg) {
  replyTo = msg;
  $('replying').hidden = !msg;
  if (!msg) return;
  $('replying-text').textContent = reveal(`Respondendo a ${shortName(msg.from)}: ${(msg.subject || msg.body).slice(0, 80)}`);
  wanted = msg.from === 'human' ? msg.to : msg.from;
  renderRecipients(false); // se ele não lê mais, o próprio campo diz e fica por escolher
}
$('to').addEventListener('change', () => {
  wanted = painted = $('to').value;
  // o endereço acompanha a escolha: ao voltar no navegador, o antigo trocaria quem recebe o rascunho
  if (route.view === 'new') history.replaceState(null, '', `#new=${encodeURIComponent(wanted)}`);
});
$('to').addEventListener('blur', () => loading || renderRecipients(false)); // a lista que esperava entra agora
$('replying-cancel').addEventListener('click', () => setReply(null));

$('body').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) {
    ev.preventDefault();
    $('composer').requestSubmit();
  }
});

$('composer').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  if (!$('body').value.trim() || !$('to').value) return;
  const isNew = shown === '\u0000new'; // vale a conversa que está na tela: a do endereço pode ainda não ter carregado
  $('send').disabled = true;
  try {
    const res = await fetch('/api/messages', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: $('to').value,
        subject: isNew ? $('subject').value : '',
        body: $('body').value,
        reply_to: replyTo?.id,
        thread_id: !isNew && !replyTo ? shown : undefined,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    $('body').value = '';
    $('subject').value = '';
    setReply(null);
    setNotice('');
    if (isNew) location.hash = `#t=${encodeURIComponent(data.message.thread_id)}`;
    else {
      scroller.scrollTop = scroller.scrollHeight; // a mensagem enviada aparece no fim
      loadState();
    }
  } catch (err) {
    setNotice(`Não enviei: ${err.message}`);
  } finally {
    $('send').disabled = false;
  }
});

// ---------- menu de agentes ----------

document.addEventListener('click', (ev) => {
  if (!$('agents-menu').contains(ev.target)) $('agents-menu').open = false;
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') $('agents-menu').open = false;
});

// ---------- ao vivo ----------

setInterval(() => {
  for (const b of blocks.values()) if (isActive(b.run)) b.tick();
}, 1000);

/** O que um agente iniciado está fazendo, na lista e na conversa. */
function showActivity(id, activity) {
  const line = document.querySelector(`.conv-now[data-run-id="${Number(id)}"]`);
  if (line) line.textContent = reveal(describeNow(activity));
  blocks.get(id)?.activity(activity);
}

function listen() {
  const events = new EventSource('/api/events');
  events.addEventListener('changed', () => loadState());
  events.addEventListener('activity', (ev) => {
    for (const { id, activity } of JSON.parse(ev.data).runs) {
      const run = state?.runs.find((r) => r.id === id);
      if (run) run.activity = activity;
      showActivity(id, activity);
    }
  });
  events.addEventListener('error', () => {
    if (events.readyState !== EventSource.CLOSED) return setNotice('Sem conexão com o dashboard. Tentando de novo…');
    // o servidor recusou o canal, e o navegador não tenta mais sozinho: loadState avisa se a sessão acabou; se não, vale insistir
    loadState();
    const retry = () => setTimeout(() => (ended ? retry() : listen()), 5_000);
    retry();
  });
  events.addEventListener('open', () => setNotice(''));
}
listen();
go();
