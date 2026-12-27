// Atividade de um run ao vivo: lê o log (run-logs/run-<id>.log) aos poucos e o converte em passos.
// Entende o `stream-json` do Claude Code e do Antigravity (agy); qualquer outra linha vira texto de saída.
// Tudo aqui é saída de OUTRO agente: só dado para exibir, sempre cortado, nunca interpretado.
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { RUN_ACTIVE, runLogPath } from './db.js';

export const ACTIVITY_LIMITS = {
  steps: 1000, // por run; acima disso os mais antigos saem (`dropped`)
  text: 16_000, // caracteres por fala ou bloco de saída
  input: 4_000,
  output: 4_000,
  summary: 200,
  plan: 50, // itens do plano do agente
  page: 300, // passos por resposta (`more` avisa que há mais)
  trackers: 50, // runs acompanhados em memória ao mesmo tempo (o mesmo teto de listRuns no painel)
};
const READ_CHUNK = 256 * 1024;
/** Cada linha que parece JSON e não é custa uma exceção: depois de tantas, o resto do log vai como texto. */
const MAX_BROKEN = 1_000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => s.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');

/** O slice do V8 seguraria o texto inteiro na memória. */
const copy = (s) => Buffer.from(s).toString();

function clip(s, max) {
  if (s.length <= max) return s;
  let end = max;
  if (/[\uD800-\uDBFF]/.test(s[end - 1])) end--; // não corta um emoji ao meio
  return `${copy(s.slice(0, end))}… [cortado: ${s.length} caracteres]`;
}

const isDeep = (v, left = 32) => v !== null && typeof v === 'object' && (left === 0 || Object.values(v).some((x) => isDeep(x, left - 1)));

/** Muito aninhado, o JSON.stringify custa o quadrado da profundidade ou estoura a pilha: fica só o aviso. */
const flat = (v) => (isDeep(v) ? '[estrutura muito aninhada; veja o log bruto]' : JSON.stringify(v));

function toText(v) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  // tool_result do Claude: lista de blocos { type: 'text', text } / imagens
  if (Array.isArray(v) && v.every((b) => isObj(b) && typeof b.type === 'string')) {
    return v.map((b) => (b.type === 'text' ? str(b.text) : `[${b.type}]`)).join('\n');
  }
  const s = flat(v);
  // o recuo multiplica o tamanho pela profundidade: só no que é pequeno e raso
  return s.length <= ACTIVITY_LIMITS.input && !isDeep(v) ? JSON.stringify(v, null, 2) : s;
}

const SUMMARY_KEYS = [
  'command', 'CommandLine', 'file_path', 'Path', 'AbsolutePath', 'TargetFile', 'notebook_path', 'pattern', 'Pattern',
  'query', 'Query', 'url', 'Url', 'SearchPath', 'DirectoryPath', 'description', 'Description',
];

/** Uma linha que diz o que a ferramenta está fazendo (o comando, o arquivo, a busca...). */
function summarize(input) {
  let s = '';
  if (isObj(input)) {
    const key = SUMMARY_KEYS.find((k) => typeof input[k] === 'string' && input[k]);
    s = key ? input[key] : Object.keys(input).length ? flat(input) : '';
  } else s = toText(input);
  s = s.replace(/\s+/g, ' ').trim();
  return s.length > ACTIVITY_LIMITS.summary ? `${copy(s.slice(0, ACTIVITY_LIMITS.summary))}…` : s;
}

/** Nome legível + parâmetros reais: chamadas MCP mostram o servidor e a tool, não o invólucro. */
function describeTool(name, input) {
  const mcp = /^mcp__(.+?)__(.+)$/s.exec(name);
  if (mcp) return { title: `${mcp[1]} · ${mcp[2]}`, input };
  if (name === 'call_mcp_tool' && isObj(input) && typeof input.ToolName === 'string') {
    let args = input.Arguments;
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args);
      } catch {
        /* fica como texto */
      }
    }
    return { title: `${str(input.ServerName) || 'mcp'} · ${input.ToolName}`, input: args };
  }
  return { title: name || 'ferramenta', input };
}

/** Lista de tarefas que o próprio agente mantém (update_steps do agy, TodoWrite do Claude). null = não é uma. */
function readPlan(name, input) {
  const list = name === 'update_steps' ? input?.steps : name === 'TodoWrite' ? input?.todos : null;
  if (!Array.isArray(list) || !list.length) return null;
  const plan = list.slice(0, ACTIVITY_LIMITS.plan).filter(isObj).map((s) => ({
    title: clip(str(s.title) || str(s.content), ACTIVITY_LIMITS.summary),
    status: ['done', 'completed'].includes(s.status) ? 'done' : s.status === 'in_progress' ? 'active' : 'pending',
  }));
  return plan.some((s) => s.title) ? plan : null;
}

/** Converte os bytes do log em passos. Cada mudança num passo aumenta `rev`; `since(rev)` devolve só o que mudou. */
export class ActivityParser {
  constructor() {
    this.steps = new Map(); // chave → passo, em ordem de aparição
    this.rev = 0;
    this.seq = 0;
    this.dropped = 0;
    /** null = nada ainda; true = o CLI transmite passos; false = só texto solto. */
    this.streaming = null;
    this.model = null;
    this.plan = null; // vai inteiro em toda resposta: é curto e muda por completo
    this.decoder = new StringDecoder('utf8');
    this.pending = [];
    this.last = null; // último passo criado
    this.said = false; // já houve uma fala do agente
    this.broken = 0; // linhas que pareciam JSON e não eram
  }

  feed(buf) {
    const parts = this.decoder.write(buf).split('\n');
    this.pending.push(parts[0]);
    if (parts.length === 1) return;
    this.line(this.pending.join(''));
    for (let i = 1; i < parts.length - 1; i++) this.line(parts[i]);
    this.pending = [parts[parts.length - 1]];
  }

  /** O run acabou: a última linha pode não ter \n, e o que ficou aberto não vai mais terminar. */
  finish() {
    const rest = this.pending.join('') + this.decoder.end();
    this.pending = [];
    if (rest) this.line(rest);
    for (const s of this.steps.values()) if (s.state === 'active') this.touch(s, { state: 'interrupted' });
  }

  touch(step, patch) {
    Object.assign(step, patch);
    step.rev = ++this.rev;
    return step;
  }

  upsert(key, patch) {
    if (patch.kind === 'text') this.said = true;
    const cur = this.steps.get(key);
    if (cur) return this.touch(cur, patch);
    const step = this.touch({ id: ++this.seq, kind: 'text', state: 'done' }, patch);
    this.steps.set(key, step);
    this.last = step;
    if (this.steps.size > ACTIVITY_LIMITS.steps) {
      this.steps.delete(this.steps.keys().next().value);
      this.dropped++;
    }
    return step;
  }

  add(patch) {
    return this.upsert(`#${this.seq + 1}`, patch);
  }

  line(raw) {
    const text = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    // os dois CLIs escrevem {"...} numa linha; tentar qualquer "{" custaria uma exceção por linha
    if (this.broken < MAX_BROKEN && text.startsWith('{"') && text.endsWith('}')) {
      let ev;
      try {
        ev = JSON.parse(text);
      } catch {
        this.broken++; // linha cortada pelo teto do log ou stderr no meio: mostra como texto
      }
      if (isObj(ev)) {
        try {
          if (typeof ev.event === 'string') return this.agyEvent(ev);
          if (typeof ev.type === 'string') return this.claudeEvent(ev);
        } catch {
          return this.add({ kind: 'notice', text: 'linha do log em formato inesperado; veja o log bruto' });
        }
      }
    }
    this.plain(text);
  }

  plain(text) {
    const clean = stripAnsi(text);
    const notice = /^\[agent-bus: (.*)\]$/.exec(clean);
    if (notice) return this.add({ kind: 'notice', text: clip(notice[1], ACTIVITY_LIMITS.text) });
    if (this.streaming === null && clean.trim()) this.streaming = false;
    const { last } = this;
    if (last?.kind === 'output') {
      if (last.text.length < ACTIVITY_LIMITS.text) this.touch(last, { text: clip(`${last.text}\n${clean}`, ACTIVITY_LIMITS.text) });
      return undefined;
    }
    if (clean.trim()) this.add({ kind: 'output', text: clip(clean, ACTIVITY_LIMITS.text) });
    return undefined;
  }

  tool(key, name, rawInput, patch) {
    const plan = readPlan(name, rawInput);
    if (plan) {
      this.plan = plan;
      this.rev++; // quem acompanha fica sabendo mesmo sem passo novo
      return undefined;
    }
    const { title, input } = describeTool(name, rawInput);
    return this.upsert(key, {
      kind: 'tool',
      title: clip(title, ACTIVITY_LIMITS.summary),
      summary: summarize(input),
      input: clip(toText(input), ACTIVITY_LIMITS.input),
      ...patch,
    });
  }

  result({ ok, text, durationMs, tokens, costUsd }) {
    const { said } = this;
    this.add({
      kind: 'result',
      state: ok ? 'done' : 'error',
      // a resposta final quase sempre já apareceu como fala: só repete se não apareceu (ou se é um erro)
      text: said && ok ? '' : clip(text, ACTIVITY_LIMITS.text),
      duration_ms: durationMs,
      tokens,
      cost_usd: costUsd,
    });
  }

  agyEvent(ev) {
    if (ev.event === 'init') {
      this.streaming = true;
      this.model = str(ev.init?.model) || str(ev.model) || this.model;
    } else if (ev.event === 'step_update' && isObj(ev.step_update)) {
      this.streaming = true;
      const u = ev.step_update;
      this.model = str(u.model) || this.model;
      const key = `agy:${str(u.conversation_id)}:${u.step_index}`;
      const state = u.state === 'DONE' ? 'done' : /ERR|FAIL|CANCEL|DENI/.test(str(u.state)) ? 'error' : 'active';
      const done = { state, duration_ms: finite(u.duration_seconds) === null ? null : Math.round(u.duration_seconds * 1000) };
      if (u.step_type === 'tool') {
        const info = isObj(u.tool_info) ? u.tool_info : {};
        this.tool(key, str(u.tool_name) || str(info.name), info.parameters, { ...done, output: clip(stripAnsi(toText(info.output ?? u.error)), ACTIVITY_LIMITS.output) });
      } else if (u.step_type === 'agent_response') {
        const cur = this.steps.get(key);
        const text = (cur?.text ?? '') + str(u.text_delta);
        // resposta sem texto = o modelo só pensou e chamou ferramentas: não vira passo
        if (cur || text) this.upsert(key, { kind: 'text', ...done, text: cur && cur.text.length >= ACTIVITY_LIMITS.text ? cur.text : clip(text, ACTIVITY_LIMITS.text) });
      }
    } else if (ev.event === 'result') {
      // também no formato `json` (uma linha só no fim): `streaming` não muda por causa dela
      const r = isObj(ev.result) ? ev.result : {};
      this.model = str(r.model) || this.model;
      const u = isObj(r.usage) ? r.usage : {};
      // No agy 1.6, total_tokens = input_tokens + output_tokens (sem cache_read_tokens); Math.max evita
      // contagem dupla caso versões futuras do agy passem a incluir o cache em total_tokens.
      const total = finite(u.total_tokens);
      const parts = [u.input_tokens, u.output_tokens, u.cache_read_tokens, u.cache_creation_tokens];
      const hasParts = parts.some((v) => finite(v) !== null);
      const sumParts = parts.reduce((n, v) => n + (finite(v) ?? 0), 0);
      const tokens = total === null && !hasParts ? null : finite(Math.max(total ?? 0, sumParts));
      this.result({
        ok: r.status === 'SUCCESS',
        text: str(r.response) || toText(r.error),
        durationMs: finite(r.duration_seconds) === null ? null : Math.round(r.duration_seconds * 1000),
        tokens,
        costUsd: null,
      });
    }
  }

  claudeEvent(ev) {
    const at = Date.parse(str(ev.timestamp)) || null;
    if (ev.type === 'system' && ev.subtype === 'init') {
      this.streaming = true;
      this.model = str(ev.model) || this.model;
    } else if (ev.type === 'assistant' || ev.type === 'user') {
      this.streaming = true;
      const content = ev.message?.content;
      if (!Array.isArray(content)) return;
      const nested = Boolean(ev.parent_tool_use_id); // passo de um subagente que o próprio run abriu
      for (const b of content) {
        if (!isObj(b)) continue;
        if (ev.type === 'user') {
          if (b.type !== 'tool_result') continue;
          const cur = this.steps.get(`claude:${b.tool_use_id}`);
          if (!cur) continue;
          this.touch(cur, {
            state: b.is_error ? 'error' : 'done',
            output: clip(stripAnsi(toText(b.content)), ACTIVITY_LIMITS.output),
            duration_ms: at && cur.started_at ? Math.max(0, at - cur.started_at) : null,
          });
        } else if (b.type === 'text' && str(b.text).trim()) this.add({ kind: 'text', text: clip(b.text, ACTIVITY_LIMITS.text), started_at: at, nested });
        else if (b.type === 'thinking' && str(b.thinking).trim()) this.add({ kind: 'thinking', text: clip(b.thinking, ACTIVITY_LIMITS.text), started_at: at, nested });
        else if (b.type === 'tool_use') this.tool(`claude:${b.id}`, str(b.name), b.input, { state: 'active', output: '', started_at: at, nested });
      }
    } else if (ev.type === 'result') {
      const u = isObj(ev.usage) ? ev.usage : {};
      const tokens = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens'].reduce((n, k) => n + (finite(u[k]) ?? 0), 0);
      this.result({
        ok: !ev.is_error && (ev.subtype === undefined || ev.subtype === 'success'),
        text: str(ev.result) || toText(ev.errors) || str(ev.subtype),
        durationMs: finite(ev.duration_ms),
        tokens: tokens || null,
        costUsd: finite(ev.total_cost_usd),
      });
    }
  }

  /** O que ele está fazendo agora, em uma linha (ferramenta aberta > última coisa que fez). */
  current() {
    let active;
    for (const s of this.steps.values()) if (s.state === 'active') active = s;
    const s = active ?? this.last;
    if (!s) return null;
    const text = s.kind === 'tool' ? [s.title, s.summary].filter(Boolean).join(': ') : (s.text ?? '').trimEnd().split('\n').pop();
    return { kind: s.kind, state: s.state, label: clip(text ?? '', ACTIVITY_LIMITS.summary) };
  }

  since(rev = 0) {
    const changed = [...this.steps.values()].filter((s) => s.rev > rev).sort((a, b) => a.rev - b.rev);
    const page = changed.slice(0, ACTIVITY_LIMITS.page);
    const more = changed.length > page.length;
    return { steps: page, rev: more ? page[page.length - 1].rev : this.rev, more };
  }
}

/**
 * Abre o log do run para leitura. O caminho vem do id, nunca do log_path gravado. Devolve null se não há
 * log ou se há um link no lugar (O_NOFOLLOW só existe no POSIX: no Windows, lstat antes; hard link é
 * recusado em qualquer SO). O_NONBLOCK: um FIFO no lugar do log não trava o servidor.
 */
export function openRunLog(dbPath, id) {
  if (dbPath === ':memory:') return null;
  const file = runLogPath(dbPath, id);
  let fd;
  try {
    if (fs.lstatSync(file).isSymbolicLink()) return null;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(file, O_RDONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
    const st = fs.fstatSync(fd);
    if (st.isFile() && st.nlink <= 1) {
      const out = { fd, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
      fd = undefined; // quem chamou fecha
      return out;
    }
    return null;
  } catch (err) {
    if (['ENOENT', 'ELOOP', 'EISDIR'].includes(err?.code)) return null;
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Um leitor incremental por run: cada consulta só lê o que o log cresceu desde a última. */
export class RunActivityStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    this.trackers = new Map(); // id → tracker, do menos ao mais usado
  }

  refresh(run) {
    let t = this.trackers.get(run.id);
    const log = openRunLog(this.dbPath, run.id);
    try {
      if (!log) {
        this.trackers.delete(run.id);
        return null;
      }
      if (!t || log.size < t.offset) t = { epoch: randomBytes(4).toString('hex'), parser: new ActivityParser(), offset: 0, finished: false, mtimeMs: 0 };
      const buf = log.size > t.offset ? Buffer.allocUnsafe(Math.min(READ_CHUNK, log.size - t.offset)) : null;
      while (t.offset < log.size) {
        const n = fs.readSync(log.fd, buf, 0, Math.min(buf.length, log.size - t.offset), t.offset);
        if (!n) break;
        t.offset += n;
        t.finished = false;
        t.parser.feed(buf.subarray(0, n));
      }
      t.mtimeMs = log.mtimeMs;
    } finally {
      if (log) fs.closeSync(log.fd);
    }
    if (!t.finished && !RUN_ACTIVE.includes(run.status)) {
      t.parser.finish();
      t.finished = true;
    }
    this.trackers.delete(run.id); // volta para o fim: o menos usado sai primeiro
    this.trackers.set(run.id, t);
    while (this.trackers.size > ACTIVITY_LIMITS.trackers) this.trackers.delete(this.trackers.keys().next().value);
    return t;
  }

  /** Resumo de uma linha para a lista de runs. */
  summary(run) {
    const t = this.refresh(run);
    if (!t) return null;
    return { cursor: `${t.epoch}.${t.parser.rev}`, last_output_at: t.offset ? t.mtimeMs : null, now: t.parser.current() };
  }

  /** Passos que mudaram depois de `cursor`. Cursor de outra leitura (servidor reiniciado) recebe tudo (`reset`). */
  read(run, cursor = '') {
    const t = this.refresh(run);
    if (!t) return { cursor: '', reset: true, steps: [], more: false, dropped: 0, streaming: null, model: null, plan: null, last_output_at: null };
    const [epoch, rev] = String(cursor).split('.');
    const known = epoch === t.epoch && /^\d+$/.test(rev ?? '');
    const page = t.parser.since(known ? Number(rev) : 0);
    return {
      cursor: `${t.epoch}.${page.rev}`,
      reset: !known,
      steps: page.steps,
      more: page.more,
      dropped: t.parser.dropped,
      streaming: t.parser.streaming,
      model: t.parser.model,
      plan: t.parser.plan,
      last_output_at: t.offset ? t.mtimeMs : null,
    };
  }
}
