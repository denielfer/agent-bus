// Resposta final de um agente remoto, tirada do stdout dele. Com `--output-format stream-json` (ou json) vale o
// evento `result`; num CLI que só imprime texto, vale o texto.
import { StringDecoder } from 'node:string_decoder';
import { LIMITS } from './db.js';

const MAX_LINE = 4 * 1024 * 1024; // um evento maior que isto é descartado: não é a resposta
const CUT = '\n[agent-bus: resposta cortada no limite de tamanho]';

const clean = (s) => {
  const text = s.replaceAll('\0', '').trim();
  return text.length > LIMITS.body ? text.slice(0, LIMITS.body - CUT.length) + CUT : text;
};

function parseEvent(line) {
  if (!line.startsWith('{')) return null;
  try {
    const ev = JSON.parse(line);
    return typeof ev?.type === 'string' ? ev : null;
  } catch {
    return null;
  }
}

export class ResultCollector {
  constructor() {
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
    this.skipping = false; // no meio de uma linha grande demais
    this.streaming = false;
    this.text = '';
    this.final = null;
  }

  feed(chunk) {
    const lines = (this.pending + this.decoder.write(chunk)).split('\n');
    this.pending = lines.pop();
    for (const line of lines) {
      if (this.skipping) this.skipping = false;
      else this.line(line);
    }
    if (this.pending.length > MAX_LINE) {
      this.pending = '';
      this.skipping = true;
    }
  }

  line(raw) {
    const ev = parseEvent(raw.trimEnd());
    if (ev) {
      this.streaming = true;
      if (ev.type === 'result') this.final = { reply: typeof ev.result === 'string' ? ev.result : '', isError: Boolean(ev.is_error) };
    } else if (this.text.length <= LIMITS.body) this.text += `${raw}\n`;
  }

  /** { reply, isError }; `reply` é null se o agente terminou sem dizer nada. */
  end() {
    const rest = this.pending + this.decoder.end();
    if (rest && !this.skipping) this.line(rest);
    this.pending = '';
    const { reply, isError } = this.final ?? { reply: this.streaming ? '' : this.text, isError: false };
    return { reply: clean(reply) || null, isError };
  }
}
