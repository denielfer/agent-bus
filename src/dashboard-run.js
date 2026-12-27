// Bloco de um subagente dentro da conversa: cabeçalho que anda, plano, passos ao vivo.
// O nó fica o mesmo enquanto a conversa está aberta; só os passos que mudam são trocados.
import { activityHint, el, elapsed, family, isActive, renderPlan, renderStep, runHeadline, shortName } from './dashboard-render.js';
import { reveal } from './dashboard-markdown.js';

const QUIET_MS = 60_000; // sem saída há mais que isto: o bloco avisa
const CONFIRM_MS = 4_000;

export class RunBlock {
  /** @param {{ doc: Document, run: object, onError: (text: string) => void, onChange: (fn: () => void) => void }} opts `onChange` aplica a mudança mantendo a rolagem. */
  constructor({ doc, run, onError, onChange }) {
    Object.assign(this, { doc, run, onError, onChange, cursor: '', nodes: new Map(), data: null, loading: false, pending: false, closed: false });
    this.open = isActive(run);
    this.root = el(doc, 'section', '');
    this.root.dataset.runId = String(run.id);
    this.toggle = el(doc, 'button', 'run-toggle');
    this.toggle.type = 'button';
    this.headline = el(doc, 'span', 'run-headline');
    const name = el(doc, 'span', `who fam-${family(run.agent_name)}`, shortName(run.agent_name));
    name.title = `${run.agent_name} · run ${run.id}, launcher ${run.launcher}${run.worker ? `, máquina ${run.worker}` : ''}${run.caller_key ? `, chave ${run.caller_key}` : ''}`;
    this.toggle.append(el(doc, 'span', 'dot'), name, ...(run.worker ? [el(doc, 'span', 'run-machine', `em ${run.worker}`)] : []), this.headline, el(doc, 'span', 'chevron'));
    this.stopBtn = el(doc, 'button', 'stop-btn', 'Parar');
    this.stopBtn.type = 'button';
    const head = el(doc, 'header', 'run-head');
    head.append(this.toggle, this.stopBtn);
    this.quiet = el(doc, 'p', 'run-hint');
    this.hint = el(doc, 'p', 'run-hint');
    this.plan = el(doc, 'div');
    this.steps = el(doc, 'div', 'steps');
    this.foot = el(doc, 'div', 'run-foot');
    this.log = el(doc, 'a', '', 'Abrir o log bruto');
    this.log.href = `/api/runs/${run.id}/log`;
    this.log.target = '_blank';
    this.log.rel = 'noopener';
    this.model = el(doc, 'span', '');
    this.foot.append(this.model, this.log);
    this.body = el(doc, 'div', 'run-body');
    this.body.append(this.hint, this.plan, this.steps, this.quiet, this.foot);
    this.root.append(head, this.body);
    this.toggle.addEventListener('click', () => this.setOpen(!this.open));
    this.stopBtn.addEventListener('click', () => this.stop());
    this.paint();
    if (this.open) this.load();
  }

  setOpen(open) {
    this.open = open;
    this.paint();
    if (open) this.load();
  }

  /** Estado novo do run (vindo da lista). Quem terminou busca o fim e fica aberto para ser lido. */
  update(run) {
    const finished = isActive(this.run) && !isActive(run);
    this.run = run;
    this.paint();
    if (finished && this.open) this.load();
  }

  paint() {
    const { run } = this;
    this.root.className = `run is-${isActive(run) ? 'active' : run.status}`;
    this.toggle.ariaExpanded = String(this.open);
    this.body.hidden = !this.open;
    this.log.hidden = !run.has_log || !this.data?.last_output_at; // log vazio abriria uma página em branco
    this.stopBtn.hidden = !isActive(run) || Boolean(run.cancel_requested_at);
    this.tick();
  }

  /** Roda a cada segundo: só os textos que dependem do relógio. */
  tick() {
    this.headline.textContent = runHeadline(this.run);
    const act = this.run.activity;
    const last = act?.last_output_at ?? this.data?.last_output_at;
    const silent = isActive(this.run) && this.data?.streaming && last && Date.now() - last > QUIET_MS;
    this.quiet.hidden = !silent;
    if (silent) {
      const toolOpen = act?.now?.kind === 'tool' && act.now.state === 'active';
      this.quiet.textContent = toolOpen ? `Sem novidade há ${elapsed(last)}.` : `Sem saída nova há ${elapsed(last)} (o modelo pode estar pensando).`;
    }
  }

  /** O SSE avisou que o log cresceu. */
  activity(summary) {
    this.run.activity = summary;
    if (this.open && summary && summary.cursor !== this.cursor) this.load();
  }

  /** Busca só os passos novos. Uma busca por vez; avisos no meio dela pedem outra no fim. */
  async load() {
    if (this.loading) {
      this.pending = true;
      return;
    }
    this.loading = true;
    try {
      let more;
      do {
        this.pending = false;
        const res = await fetch(`/api/runs/${this.run.id}/activity?cursor=${encodeURIComponent(this.cursor)}`, { credentials: 'same-origin' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (this.closed) return; // a conversa foi trocada
        this.onChange(() => this.apply(data));
        more = data.more;
      } while (more || this.pending);
    } catch (err) {
      if (!this.closed) this.onError(`Não consegui carregar a atividade do run ${this.run.id}: ${err.message}`);
    } finally {
      this.loading = false;
    }
  }

  apply(data) {
    if (data.reset) {
      this.nodes.clear();
      this.steps.replaceChildren();
    }
    this.cursor = data.cursor;
    this.data = data;
    this.run = { ...this.run, ...data.run };
    // as páginas vêm por ordem de mudança; na tela, a ordem é a dos ids
    for (const step of [...data.steps].sort((a, b) => a.id - b.id)) {
      const node = renderStep(this.doc, step);
      const old = this.nodes.get(step.id);
      if (old) {
        if (old.querySelector('details')?.open) node.querySelector('details').open = true;
        old.replaceWith(node);
      } else {
        let next = null;
        for (let n = this.steps.lastElementChild; n && Number(n.dataset.stepId) > step.id; n = n.previousElementSibling) next = n;
        this.steps.insertBefore(node, next);
      }
      this.nodes.set(step.id, node);
    }
    const hint = data.more ? '' : activityHint({ ...data, stepCount: this.nodes.size });
    this.hint.textContent = hint;
    this.hint.hidden = !hint;
    this.plan.replaceChildren(...(data.plan ? [renderPlan(this.doc, data.plan)] : []));
    this.model.textContent = reveal(data.model ?? '');
    this.paint();
  }

  /** Parar joga fora o trabalho em andamento: pede um segundo clique. */
  async stop() {
    if (!this.confirming) {
      this.confirming = setTimeout(() => {
        this.confirming = null;
        this.stopBtn.textContent = 'Parar';
      }, CONFIRM_MS);
      this.stopBtn.textContent = 'Parar mesmo?';
      return;
    }
    clearTimeout(this.confirming);
    this.confirming = null;
    this.stopBtn.disabled = true;
    try {
      const res = await fetch(`/api/runs/${this.run.id}/stop`, { method: 'POST', credentials: 'same-origin' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      this.update(data.run);
    } catch (err) {
      this.onError(`Não consegui parar o run ${this.run.id}: ${err.message}`);
    } finally {
      this.stopBtn.disabled = false;
      this.stopBtn.textContent = 'Parar';
    }
  }
}
