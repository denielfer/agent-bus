// Transporte stdio: uma mensagem JSON-RPC por linha. stdout só recebe JSON; logs vão para stderr.
import { ERR } from './mcp-core.js';

/** Maior linha aceita no stdin. Acima disso a linha é descartada (sem acumular em RAM) e vira Invalid Request. */
export const MAX_LINE_BYTES = 8 * 1024 * 1024;

/**
 * @param {object} opts
 * @param {NodeJS.ReadableStream} [opts.input]
 * @param {NodeJS.WritableStream} [opts.output]
 * @param {(msg: any) => void} opts.onMessage chamado sem await: despacho concorrente (ping/cancel não esperam uma espera longa)
 * @param {() => void} [opts.onClose]
 * @param {(err: Error) => void} [opts.onOutputError] erro no stdout (ex.: EPIPE)
 * @param {number} [opts.maxLineBytes]
 */
export function runStdio({ input = process.stdin, output = process.stdout, onMessage, onClose, onOutputError, maxLineBytes = MAX_LINE_BYTES }) {
  let broken = false;
  const write = (msg) => {
    if (broken) return; // leitor do stdout foi embora: nada a fazer com a resposta
    output.write(`${JSON.stringify(msg)}\n`);
  };

  const handleLine = (text) => {
    text = text.trim(); // aceita \r\n e espaços
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      write({ jsonrpc: '2.0', id: null, error: { code: ERR.PARSE, message: 'Parse error' } });
      return;
    }
    onMessage(msg);
  };

  // Divisão por '\n' no nível de bytes: '\n' nunca aparece dentro de um caractere UTF-8 multibyte.
  let parts = [];
  let size = 0;
  let oversized = false;
  const append = (buf) => {
    if (oversized || !buf.length) return;
    size += buf.length;
    if (size > maxLineBytes) {
      oversized = true;
      parts = [];
      return;
    }
    parts.push(buf);
  };
  const endLine = () => {
    if (oversized) {
      write({ jsonrpc: '2.0', id: null, error: { code: ERR.INVALID_REQUEST, message: `Mensagem maior que ${maxLineBytes} bytes descartada.` } });
    } else if (size > 0) {
      handleLine(Buffer.concat(parts).toString('utf8'));
    }
    parts = [];
    size = 0;
    oversized = false;
  };

  input.on('data', (chunk) => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    let start = 0;
    for (;;) {
      const nl = buf.indexOf(10, start);
      if (nl === -1) {
        append(buf.subarray(start));
        return;
      }
      append(buf.subarray(start, nl));
      endLine();
      start = nl + 1;
    }
  });

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    if (size > 0 || oversized) endLine(); // última linha sem '\n'
    // onClose no próximo giro: a última request (despachada agora) commita o que tiver de commitar
    // antes de o shutdown abortar e esperar as chamadas em andamento
    setImmediate(() => onClose?.());
  };
  input.on('end', close);
  input.on('close', close);
  // EPIPE: o cliente fechou a leitura. Sem handler, o erro derrubava o processo sem marcar offline.
  output.on?.('error', (err) => {
    broken = true;
    onOutputError?.(err);
  });
  return { write, close: () => input.destroy?.() };
}
