// Renderização do dashboard. Recebe o `document` por parâmetro para ser testável no Node sem DOM.
// Regra de segurança: dado do banco só entra via textContent; nada de HTML em string.
import { plainTitle, renderMarkdown, reveal } from './dashboard-markdown.js';

export function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = reveal(text);
  return node;
}

function button(doc, className, text) {
  const b = el(doc, 'button', className, text);
  b.type = 'button';
  return b;
}

// ---------- tempo ----------

const pad = (n) => String(n).padStart(2, '0');
export const formatClock = (ms) => `${pad(new Date(ms).getHours())}:${pad(new Date(ms).getMinutes())}`;
export const dayKey = (ms) => new Date(ms).toDateString();

/** "Hoje", "Ontem", "17 de dezembro" (com o ano, se for outro). */
export function formatDay(ms, now = Date.now()) {
  const d = new Date(ms);
  const today = new Date(now);
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  if (dayKey(ms) === today.toDateString()) return 'Hoje';
  if (dayKey(ms) === yesterday.toDateString()) return 'Ontem';
  return d.toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', ...(d.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }) });
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec} s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  if (m >= 60) return `${Math.floor(m / 60)} h ${pad(m % 60)} min`;
  return s ? `${m} min ${s} s` : `${m} min`;
}

/** Tempo que anda na tela, em segundos inteiros (sem piscar em ms). */
export const elapsed = (sinceMs, now = Date.now()) => formatDuration(Math.max(1, Math.floor((now - sinceMs) / 1000)) * 1000);

/** Hora de hoje, ou a data curta: o que cabe na lista. */
export const formatWhen = (ms, now = Date.now()) => (dayKey(ms) === dayKey(now) ? formatClock(ms) : `${pad(new Date(ms).getDate())}/${pad(new Date(ms).getMonth() + 1)}`);

// ---------- quem é quem ----------

const RUN_NAME = /^(.*)-run-(\d+)$/;
export const isRunAgent = (name) => RUN_NAME.test(name);
/** "antigravity-run-8" é o antigravity, na 8ª vez que foi chamado: o número vira detalhe. */
export const shortName = (name) => (name === 'human' ? 'você' : (RUN_NAME.exec(name)?.[1] ?? name));

export function family(name, provider = '') {
  if (name === 'human') return 'human';
  const s = `${provider} ${name}`;
  if (/antigravity|gemini/i.test(s)) return 'gemini';
  return /claude/i.test(s) ? 'claude' : 'other';
}

function who(doc, name, provider) {
  const node = el(doc, 'span', `who fam-${family(name, provider)}`, shortName(name));
  node.title = name;
  return node;
}

// ---------- conversas ----------

export const isActive = (run) => run.status === 'starting' || run.status === 'running';

export const conversationTitle = (t) => t.title || plainTitle(t.first_preview, 200) || plainTitle(t.last_preview, 200) || 'Conversa sem título';

/** Uma linha: o que o subagente faz agora (ou por que ainda não há o que mostrar). */
export function describeNow(activity) {
  const now = activity?.now;
  if (!now) return activity?.last_output_at ? 'Pensando…' : 'Sem saída ainda';
  if (now.kind === 'result') return 'Terminando…';
  if (now.kind === 'tool') {
    if (now.state !== 'active') return 'Pensando…';
    const { verb, target } = toolLabel(now);
    return `${verb} ${target}`.trim();
  }
  return plainTitle(now.label) || 'Pensando…';
}

/** Quem assina uma nota do próprio bus. Nome de agente não tem espaço: nenhum imita este. */
const noticeAuthor = (doc) => el(doc, 'span', 'who', 'aviso do agent-bus');

/** Item da lista: título, quem conversa com quem e, se há um subagente trabalhando, o que ele faz agora. */
export function renderConversation(doc, thread, runs = [], { selected = false, now = Date.now() } = {}) {
  const active = runs.filter(isActive);
  const a = el(doc, 'a', `conv${selected ? ' selected' : ''}${active.length ? ' live' : ''}`);
  a.href = `#t=${encodeURIComponent(thread.thread_id)}`;
  a.dataset.threadId = thread.thread_id;
  if (selected) a.ariaCurrent = 'page';
  const top = el(doc, 'span', 'conv-top');
  top.append(el(doc, 'span', 'conv-title', conversationTitle(thread)), el(doc, 'span', 'conv-when', active.length ? '' : formatWhen(thread.last_at, now)));
  const people = el(doc, 'span', 'conv-people');
  if (thread.is_notice) people.append(noticeAuthor(doc));
  const names = thread.is_notice ? [] : [...new Map(thread.participants.map((n) => [shortName(n), n])).values()];
  names.forEach((n, i) => {
    if (i) people.append(el(doc, 'span', 'sep', 'e'));
    people.append(who(doc, n));
  });
  a.append(top, people);
  for (const r of active) {
    const line = el(doc, 'span', 'conv-now', describeNow(r.activity));
    line.dataset.runId = String(r.id);
    a.append(line);
  }
  const last = runs.reduce((x, r) => (!x || r.id > x.id ? r : x), null);
  if (!active.length && last && ['failed', 'timeout'].includes(last.status)) a.append(el(doc, 'span', 'conv-flag bad', last.status === 'timeout' ? 'Tempo esgotado' : 'Falhou'));
  else if (thread.last_to === 'human') a.append(el(doc, 'span', 'conv-flag', 'Mensagem para você'));
  return a;
}

/** Avisos do que ficou de fora da lista e da conversa aberta, pelo estado que o servidor mandou. '' = nada a avisar. */
export const listHint = ({ threads, threads_truncated: isCut }) => (isCut ? `A lista mostra só ${threads.length} conversas; há mais.` : '');
export const feedHint = ({ messages, thread_total: total }) => (total > messages.length ? `Mostrando as ${messages.length} mensagens mais recentes de ${total.toLocaleString('pt-BR')}.` : '');

// ---------- agentes ----------

/** De quem é um agente de fora desta máquina. O começo do nome não prova: os de `ana-estudio` também começam com `ana-`. */
const ownerLabel = (owner) => (owner && owner !== 'local' ? `de ${owner}` : '');

const AGENT_STATUS = { online: 'conectado', waiting: 'esperando resposta', offline: 'desconectado' };

export function renderAgent(doc, agent) {
  const li = el(doc, 'li', `agent is-${agent.status}`);
  const a = el(doc, 'a', 'agent-link');
  a.href = `#new=${encodeURIComponent(agent.name)}`;
  const idle = agent.is_stale && agent.status !== 'offline' ? 'sem atividade há um tempo' : '';
  const unread = agent.unread_count ? `${agent.unread_count} não ${agent.unread_count === 1 ? 'lida' : 'lidas'}` : '';
  a.append(el(doc, 'span', 'dot'), who(doc, agent.name, agent.provider), el(doc, 'span', 'agent-meta', [ownerLabel(agent.owner), AGENT_STATUS[agent.status] ?? agent.status, idle, unread].filter(Boolean).join(' · ')));
  if (agent.role || agent.workspace) a.append(el(doc, 'span', 'agent-more', [agent.role, agent.workspace].filter(Boolean).join(' · ')));
  li.append(a);
  return li;
}

// ---------- mensagens ----------

/** Pedidos de um run costumam ser instruções longas: começam recolhidos. */
export const CLAMP_CHARS = 700;

export function renderMessage(doc, msg, { clamp = false, expanded = false, replyable = true } = {}) {
  const system = msg.via === 'broker' && isRunAgent(msg.from);
  const art = el(doc, 'article', `msg fam-${family(msg.from, msg.provider)}${system ? ' msg-system' : ''}`);
  art.dataset.id = String(msg.id);
  if (system) {
    // aviso automático do bus: o bloco do run já conta o que houve; o texto original fica na dica
    const line = el(doc, 'p', '', `O bus avisou ${shortName(msg.to)}: ${shortName(msg.from)} terminou sem responder.`);
    line.title = msg.body;
    art.append(line);
    return art;
  }
  // nota do próprio bus: leva o nome de um agente, mas não foi ele que escreveu
  const isNotice = msg.via === 'broker';
  const head = el(doc, 'header', 'msg-head');
  const time = el(doc, 'span', 'msg-time', formatClock(msg.created_at));
  time.title = [`#${msg.id}`, new Date(msg.created_at).toLocaleString('pt-BR'), msg.kind, `via ${msg.via}`, msg.hop_count ? `hop ${msg.hop_count}` : ''].filter(Boolean).join(' · ');
  const author = isNotice ? noticeAuthor(doc) : who(doc, msg.from, msg.provider);
  const to = [isNotice ? '' : ownerLabel(msg.from_owner), `para ${shortName(msg.to)}`].filter(Boolean).join(' ');
  head.append(author, el(doc, 'span', 'msg-to', to), time);
  if (!msg.read_at) head.append(el(doc, 'span', 'msg-unread', msg.to === 'human' ? '' : 'ainda não lida'));
  if (replyable && !isNotice) {
    const btn = button(doc, 'reply-btn quiet', 'Responder');
    btn.dataset.replyTo = String(msg.id);
    head.append(btn);
  }
  art.append(head);
  // clamp = pedido de um run desta conversa: o assunto dele é gerado pelo bus e o bloco do run já o conta
  if (msg.subject && !clamp) art.append(el(doc, 'div', 'msg-subject', msg.subject));
  const folded = clamp && !expanded && msg.body.length > CLAMP_CHARS;
  const body = el(doc, 'div', `msg-body${folded ? ' folded' : ''}`);
  body.append(renderMarkdown(doc, msg.body));
  art.append(body);
  if (clamp && msg.body.length > CLAMP_CHARS) {
    const more = button(doc, 'fold-btn quiet', folded ? 'Mostrar tudo' : 'Recolher');
    more.dataset.foldId = String(msg.id);
    art.append(more);
  }
  const fullButton = (text) => {
    const full = button(doc, 'full-btn quiet', text);
    full.dataset.fullId = String(msg.id);
    return full;
  };
  if (msg.body_truncated) art.append(fullButton(`Carregar a mensagem inteira (${msg.body_length.toLocaleString('pt-BR')} caracteres)`));
  if (msg.files?.length) {
    const ul = el(doc, 'ul', 'msg-files');
    for (const f of msg.files) ul.append(el(doc, 'li', '', f));
    art.append(ul);
    if (msg.files_total > msg.files.length) art.append(fullButton(`Ver os ${msg.files_total} arquivos`));
  }
  return art;
}

// ---------- trabalho de um subagente ----------

const FILE = true;
// [ferramentas do Claude Code e do Antigravity, enquanto faz, depois de feito, o alvo é um arquivo?]
const VERBS = [
  [/^(read|read_file|view_file|notebookread)$/i, 'Lendo', 'Leu', FILE],
  [/^(edit|multiedit|notebookedit|edit_file|replace_file_content|multi_replace_file_content)$/i, 'Editando', 'Editou', FILE],
  [/^(write|write_file|write_to_file|create_file)$/i, 'Escrevendo', 'Escreveu', FILE],
  [/^(bash|powershell|run_command)$/i, 'Executando', 'Executou'],
  [/^(grep|glob|grep_search|find_by_name|codebase_search)$/i, 'Buscando', 'Buscou'],
  [/^(ls|list_dir)$/i, 'Listando', 'Listou', FILE],
  [/^(websearch|search_web)$/i, 'Pesquisando na web', 'Pesquisou na web'],
  [/^(webfetch|read_url_content)$/i, 'Abrindo', 'Abriu'],
  [/^(task|agent|invoke_subagent|browser_subagent)$/i, 'Delegando', 'Delegou'],
  [/· register_agent$/, 'Entrando no bus', 'Entrou no bus', null],
  [/· read_inbox$/, 'Lendo as mensagens recebidas', 'Leu as mensagens recebidas', null],
  [/· get_thread$/, 'Lendo a conversa', 'Leu a conversa', null],
  [/· send_message$/, 'Enviando mensagem', 'Enviou mensagem', null],
];

/** { verb, target, full }: "Leu" + "soma.js" (o caminho inteiro em full). Aceita um passo ou o resumo `now`. */
export function toolLabel({ title, label, summary, state }) {
  let name = title;
  let target = summary ?? '';
  if (name === undefined) [name, target] = [/^[^:]*/.exec(label ?? '')[0], (label ?? '').replace(/^[^:]*:?\s*/, '')];
  const hit = VERBS.find(([re]) => re.test(name));
  if (!hit) return { verb: name, target, full: target };
  const [, doing, done, file] = hit;
  const short = file === null ? '' : file ? (target.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '') : target;
  return { verb: state === 'active' || state === 'interrupted' ? doing : done, target: short, full: target };
}

const STEP_STATE = { error: 'erro', interrupted: 'interrompido' };

/** Um passo do subagente. Ferramentas abrem para mostrar parâmetros e saída. */
export function renderStep(doc, step) {
  const node = el(doc, 'div', `step step-${step.kind} is-${step.state}${step.nested ? ' nested' : ''}`);
  node.dataset.stepId = String(step.id);
  if (step.kind === 'tool') {
    const { verb, target, full } = toolLabel(step);
    const box = el(doc, 'details');
    const head = el(doc, 'summary');
    const what = el(doc, 'span', 'step-target', target);
    what.title = full;
    // só o que chama atenção leva tempo: 300 ms em toda linha é ruído
    const slow = step.duration_ms >= 2000 ? formatDuration(step.duration_ms) : '';
    head.append(el(doc, 'span', 'dot'), el(doc, 'span', 'step-verb', verb), what, el(doc, 'span', 'step-meta', [STEP_STATE[step.state], slow].filter(Boolean).join(' · ')));
    box.append(head);
    const part = (label, text) => box.append(el(doc, 'div', 'step-label', label), el(doc, 'pre', '', text));
    if (step.input) part(step.title, step.input);
    if (step.output) part('Saída', step.output);
    node.append(box);
  } else if (step.kind === 'thinking') {
    const box = el(doc, 'details');
    const head = el(doc, 'summary');
    head.append(el(doc, 'span', 'dot'), el(doc, 'span', 'step-verb', 'Pensou'), el(doc, 'span', 'step-target', plainTitle(step.text)));
    box.append(head, renderMarkdown(doc, step.text));
    node.append(box);
  } else if (step.kind === 'result') {
    const parts = [step.state === 'error' ? 'Terminou com erro' : '', step.tokens ? `${step.tokens.toLocaleString('pt-BR')} tokens` : '', step.cost_usd ? `US$ ${step.cost_usd.toFixed(2)}` : ''].filter(Boolean);
    if (step.text) node.append(renderMarkdown(doc, step.text));
    if (parts.length) node.append(el(doc, 'div', 'step-end', parts.join(' · ')));
  } else if (step.kind === 'text') {
    node.append(renderMarkdown(doc, step.text));
  } else if (step.kind === 'output' && /\*\*|\]\(|^#{1,3} /m.test(step.text)) {
    node.append(renderMarkdown(doc, step.text)); // CLI em modo texto: a saída é a própria resposta do agente
  } else {
    node.append(el(doc, 'pre', '', step.text)); // saída solta do processo ou aviso do bus
  }
  return node;
}

/** O plano que o próprio agente mantém, com o andamento. */
export function renderPlan(doc, plan) {
  const box = el(doc, 'div', 'plan');
  box.append(el(doc, 'div', 'plan-count', `Plano: ${plan.filter((s) => s.status === 'done').length} de ${plan.length}`));
  const ol = el(doc, 'ol');
  for (const s of plan) ol.append(el(doc, 'li', `plan-${s.status}`, s.title));
  box.append(ol);
  return box;
}

/** O cabeçalho do bloco: "trabalhando há 32 s", "trabalhou por 3 min", "falhou depois de 4 s". */
export function runHeadline(run, now = Date.now()) {
  const start = run.started_at || run.created_at;
  if (isActive(run)) return run.cancel_requested_at ? 'parando…' : `trabalhando há ${elapsed(start, now)}`;
  const took = formatDuration(Math.max(0, (run.ended_at || start) - start));
  // sem pedido de parada, foi um sinal do sistema (no Linux e no macOS, ao desligar a máquina)
  const stopped = run.cancel_requested_at ? 'parado por você' : 'interrompido';
  return { failed: `falhou depois de ${took}`, timeout: `parou no limite de tempo, ${took}`, cancelled: `${stopped} depois de ${took}` }[run.status] ?? `trabalhou por ${took}`;
}

/** Aviso no bloco: por que está vazio, ou o que falta nele. '' = nada a avisar. */
export function activityHint({ run, streaming, live_output: liveOutput, dropped, stepCount }) {
  const parts = [];
  if (isActive(run) && streaming !== true && liveOutput === false) {
    parts.push(`O launcher "${run.launcher}" só escreve no fim. Para acompanhar os próximos ao vivo, use --output-format stream-json nos args dele no launchers.json (no claude, junto com --verbose).`);
  } else if (!stepCount && run.worker && !run.has_log) {
    parts.push(`O log deste run fica na máquina "${run.worker}". Para acompanhar os próximos aqui, use "send_log": true no launcher do worker.json de lá.`);
  } else if (!stepCount) {
    parts.push(isActive(run) ? 'Esperando a primeira saída…' : run.has_log ? 'Terminou sem escrever nada.' : 'Não há registro do que ele fez.');
  }
  if (dropped) parts.push(`${dropped} passos mais antigos ficaram de fora.`);
  return parts.join(' ');
}
