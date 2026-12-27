// Quem entrou no painel pelo navegador. O cookie leva uma sessão sorteada, nunca a chave do painel. A linha de comando do
// navegador, que outras contas leem no Linux e no macOS, leva um código que vale uma vez só e vira uma sessão.
import { randomBytes } from 'node:crypto';

/** Prazo para o navegador abrir e usar o código. */
const CODE_MS = 60_000;
/** Sessões guardadas, e outros tantos códigos: passou disso, sai o mais antigo. */
const MAX_KEPT = 1_000;

const newSecret = () => randomBytes(24).toString('hex');

export class WebSessions {
  /**
   * @param {object} opts
   * @param {(session: string) => void} opts.onEnd fecha o que a sessão deixou aberto
   * @param {number} [opts.maxKept]
   * @param {() => number} [opts.now] relógio monotônico em ms (injetável nos testes)
   */
  constructor({ onEnd, maxKept = MAX_KEPT, now = () => performance.now() }) {
    Object.assign(this, { onEnd, maxKept, now });
    this.sessions = new Set();
    this.codes = new Map(); // código → { until, session }; fica depois de usado, para reconhecer o segundo uso
  }

  has(session) {
    return this.sessions.has(session);
  }

  open() {
    if (this.sessions.size >= this.maxKept) this.end(this.sessions.values().next().value);
    const session = newSecret();
    this.sessions.add(session);
    return session;
  }

  /** Devolve false se ela já tinha acabado. */
  end(session) {
    if (!this.sessions.delete(session)) return false;
    this.onEnd(session);
    return true;
  }

  newCode() {
    if (this.codes.size >= this.maxKept) {
      const [oldest, { session }] = this.codes.entries().next().value;
      this.codes.delete(oldest);
      this.end(session); // sem o código guardado, o segundo uso dele não a derrubaria
    }
    const code = newSecret();
    this.codes.set(code, { until: this.now() + CODE_MS, session: null });
    return code;
  }

  /**
   * Troca o código por uma sessão. Se ele já foi usado, mais alguém o leu, e não há como saber quem chegou primeiro: a sessão
   * aberta com ele cai, e quem o trouxe de novo também não entra.
   * @returns {{ session?: string, isUsed?: boolean, hasEnded?: boolean }} `hasEnded`: a sessão caiu agora. Sem sessão nem
   *   `isUsed`, o código não existe ou venceu
   */
  redeem(code) {
    const entry = this.codes.get(code);
    if (entry?.session) return { isUsed: true, hasEnded: this.end(entry.session) };
    if (!entry || this.now() > entry.until) return {};
    entry.session = this.open();
    return { session: entry.session };
  }
}
