// Núcleo JSON-RPC 2.0 / MCP (servidor), independente de transporte.
import { BusError } from './db.js';
import { cleanText } from './untrusted-text.js';

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

/** Resultado de tool já serializado pela própria tool (ela trata a falha de serialização). */
export const SERIALIZED = Symbol.for('agent-bus.serialized-text');
/** Função que a tool deixa no resultado para devolver as mensagens que marcou, se a resposta não sair inteira. */
export const ON_LOST = Symbol.for('agent-bus.on-lost');

/** Tool calls em andamento por processo: cada espera é um laço de poll; milhares derrubariam o processo. */
export const MAX_INFLIGHT = 64;

export const ERR = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
};

/** O id e o token de progresso voltam em cada resposta e aviso: não podem ser enormes. */
const isShortText = (v) => typeof v === 'string' && v.length <= 256;
export const isId = (v) => isShortText(v) || Number.isFinite(v);
export const hasId = (msg) => Object.hasOwn(msg, 'id') && isId(msg.id);
export const isProgressToken = (t) => isShortText(t) || Number.isInteger(t);
/** Tem o campo `id`, mas inválido (null, objeto, texto enorme…): não é notificação, é Invalid Request (o MCP proíbe id null). */
const hasBadId = (msg) => Object.hasOwn(msg, 'id') && !hasId(msg);
/** Valor do cliente para o log: curto e sem caracteres de controle. */
const short = (v) => (typeof v === 'string' ? JSON.stringify(cleanText(v.slice(0, 256), 64)) : typeof v === 'number' ? v : '-');

export class McpServer {
  /**
   * @param {object} opts
   * @param {{name: string, version: string}} opts.serverInfo
   * @param {string} [opts.instructions]
   * @param {Array} opts.tools definições (tools/list)
   * @param {Map<string, string>} [opts.refused] tools que existem, mas não aqui: nome → o que dizer a quem as chamar mesmo assim
   * @param {(name: string, args: object, ctx: {signal: AbortSignal, progress?: Function}) => Promise<object>} opts.callTool
   * @param {(msg: object, onLost?: () => Promise<number>) => void} opts.send escreve uma mensagem JSON-RPC no transporte, que
   *   chama onLost se souber que ela não saiu inteira
   * @param {(...a: any[]) => void} [opts.log]
   */
  constructor({ serverInfo, instructions, tools, refused = new Map(), callTool, send, log = () => {} }) {
    this.serverInfo = serverInfo;
    this.instructions = instructions;
    this.tools = tools;
    this.refused = refused;
    this.callTool = callTool;
    this.send = send;
    this.log = log;
    this.inflight = new Map(); // id → AbortController
    this.running = new Set(); // Promises das tool calls em andamento (o shutdown espera elas fecharem)
    this.protocolVersion = null;
  }

  /** Recebe um valor já parseado do transporte. Nunca lança. */
  async handle(msg) {
    try {
      if (Array.isArray(msg)) {
        // batch JSON-RPC foi removido na spec 2025-06-18
        this.send({ jsonrpc: '2.0', id: null, error: { code: ERR.INVALID_REQUEST, message: 'Batch JSON-RPC não é suportado.' } });
        return;
      }
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
        this.send({ jsonrpc: '2.0', id: hasId(msg ?? {}) ? msg.id : null, error: { code: ERR.INVALID_REQUEST, message: 'Invalid Request' } });
        return;
      }
      if (typeof msg.method !== 'string') {
        // resposta do cliente (result/error) a algo que não pedimos: ignora; o resto é Invalid Request
        if (Object.hasOwn(msg, 'result') || Object.hasOwn(msg, 'error')) return;
        this.send({ jsonrpc: '2.0', id: hasId(msg) ? msg.id : null, error: { code: ERR.INVALID_REQUEST, message: 'Invalid Request: falta method.' } });
        return;
      }
      if (hasBadId(msg)) {
        this.send({ jsonrpc: '2.0', id: null, error: { code: ERR.INVALID_REQUEST, message: 'Invalid Request: id deve ser string de até 256 caracteres ou número (não null).' } });
        return;
      }
      if (!hasId(msg)) {
        this.handleNotification(msg);
        return;
      }
      await this.handleRequest(msg);
    } catch (err) {
      this.log('erro inesperado no handle:', err);
      if (msg && hasId(msg)) this.send({ jsonrpc: '2.0', id: msg.id, error: { code: ERR.INTERNAL, message: String(err?.message ?? err) } });
    }
  }

  handleNotification(msg) {
    switch (msg.method) {
      case 'notifications/initialized':
        return;
      case 'notifications/cancelled': {
        const id = msg.params?.requestId;
        const ctl = this.inflight.get(id);
        if (ctl) {
          this.log(`cancelado: request ${short(id)} (${short(msg.params.reason)})`);
          ctl.abort();
        }
        return;
      }
      default:
        return; // notificações desconhecidas são ignoradas
    }
  }

  reply(id, result, onLost) {
    this.send({ jsonrpc: '2.0', id, result }, onLost);
  }

  fail(id, code, message, data) {
    this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  }

  async handleRequest(msg) {
    const { id, method } = msg;
    const params = msg.params ?? {};
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion;
        this.protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
        // o clientInfo não é guardado: ele ficaria na memória enquanto a sessão existir
        this.log(`initialize: cliente=${short(params.clientInfo?.name)} ${short(params.clientInfo?.version)} pediu=${short(requested)} usando=${this.protocolVersion}`);
        return this.reply(id, {
          protocolVersion: this.protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo,
          ...(this.instructions ? { instructions: this.instructions } : {}),
        });
      }
      case 'ping':
        return this.reply(id, {});
      case 'tools/list':
        return this.reply(id, { tools: this.tools });
      case 'tools/call':
        return this.handleToolCall(id, params);
      default:
        return this.fail(id, ERR.METHOD_NOT_FOUND, `Método não suportado: ${method}`);
    }
  }

  async handleToolCall(id, params) {
    const name = params.name;
    if (typeof name !== 'string' || !this.tools.some((t) => t.name === name)) {
      return this.fail(id, ERR.INVALID_PARAMS, this.refused.get(name) ?? `Tool desconhecida: ${name}`);
    }
    if (this.inflight.size >= MAX_INFLIGHT) {
      const payload = { error: `Muitas chamadas em andamento neste processo (máx. ${MAX_INFLIGHT}); tente de novo.`, code: 'too_many_requests' };
      return this.reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true });
    }
    if (this.inflight.has(id)) {
      // o id identifica a request para o cancelamento; dois em voo seriam ambíguos
      return this.fail(id, ERR.INVALID_REQUEST, `id ${JSON.stringify(id)} já está em uso por outra request em andamento.`);
    }
    const ctl = new AbortController();
    this.inflight.set(id, ctl);
    const progressToken = params._meta?.progressToken;
    let lastProgress = -Infinity;
    const progress = isProgressToken(progressToken)
        ? (value, total, message) => {
            if (ctl.signal.aborted) return; // cancelada: nada mais sai para esta request
            const p = total ? Math.min(value, total) : value;
            if (!(p > lastProgress)) return; // progress precisa crescer e não passa do total
            lastProgress = p;
            this.send({
              jsonrpc: '2.0',
              method: 'notifications/progress',
              params: { progressToken, progress: p, ...(total ? { total } : {}), ...(message ? { message } : {}) },
            });
          }
        : undefined;
    const run = this.callTool(name, params.arguments ?? {}, { signal: ctl.signal, progress });
    this.running.add(run);
    try {
      const result = await run;
      if (ctl.signal.aborted) return; // cancelada: não responde
      const text = typeof result?.[SERIALIZED] === 'string' ? result[SERIALIZED] : JSON.stringify(result);
      this.reply(id, { content: [{ type: 'text', text }] }, result?.[ON_LOST]);
    } catch (err) {
      if (ctl.signal.aborted || err?.name === 'AbortError') return;
      if (err instanceof BusError) {
        const payload = { error: err.message, code: err.code, ...(err.extra ?? {}) };
        this.reply(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true });
        return;
      }
      this.log(`erro na tool ${name}:`, err);
      this.reply(id, { content: [{ type: 'text', text: `Erro interno: ${err?.message ?? err}` }], isError: true });
    } finally {
      this.running.delete(run);
      if (this.inflight.get(id) === ctl) this.inflight.delete(id);
    }
  }

  /** Aborta todas as esperas (shutdown). */
  abortAll() {
    for (const ctl of this.inflight.values()) ctl.abort();
  }

  /**
   * Espera as tool calls abortadas terminarem (até `ms`), para que desfaçam os claims antes de o banco
   * fechar: um claim já commitado sem resposta não pode virar mensagem lida e nunca entregue.
   */
  async drain(ms = 500) {
    if (!this.running.size) return;
    await Promise.race([Promise.allSettled([...this.running]), new Promise((r) => setTimeout(r, ms).unref?.())]);
  }
}
