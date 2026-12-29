// Cliente HTTP do worker e do runner remoto para o hub.
import { parseJson } from './json-limit.js';
import { normalizeRemoteBaseUrl } from './notify.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** Falha que pode passar sozinha: sem resposta (status 0), servidor reiniciando, túnel fora do ar. */
export const isTransient = (status) => status === 0 || status === 408 || status === 429 || status >= 500;

/**
 * URL base do hub. `http://` fora desta máquina é recusado sem autorização explícita: sem TLS, quem se passar
 * pelo hub escolhe a tarefa que roda aqui e lê a chave.
 */
export function hubBaseUrl(rawUrl, { allowInsecureHttp = false } = {}) {
  const base = normalizeRemoteBaseUrl(rawUrl);
  const { protocol, hostname, username } = new URL(base);
  if (username) throw new Error('--url não leva usuário nem senha.');
  if (protocol === 'http:' && !LOOPBACK.has(hostname) && !allowInsecureHttp) {
    throw new Error(`${base} usa http sem criptografia. Use https; para aceitar mesmo assim, numa VPN ou rede sua, passe --allow-insecure-http e veja "Quando a chave sai fora da VPN" em docs/avancado.md.`);
  }
  return base;
}

/** Maior que qualquer resposta legítima: a tarefa tem até 512 Ki caracteres, com folga para os escapes do JSON. */
const MAX_RESPONSE = 4 * 1024 * 1024;
/** Itens por resposta: a legítima tem uns 12. */
const MAX_ITEMS = 64;

async function readText(res) {
  const chunks = [];
  let size = 0;
  for await (const c of res.body ?? []) {
    if ((size += c.length) > MAX_RESPONSE) throw new Error('resposta do servidor grande demais');
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * `request(método, caminho, corpo)` → { status, body }. Corpo em Buffer vai cru; o resto, em JSON. Nunca lança por falha
 * de rede: devolve status 0, com `garbled` se veio uma resposta que não é a do hub.
 */
export function createHubClient(baseUrl, token) {
  return async function request(method, path, body, { timeoutMs = 10_000, signal } = {}) {
    const isRaw = Buffer.isBuffer(body);
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': isRaw ? 'application/octet-stream' : 'application/json' }) },
        body: body === undefined || isRaw ? body : JSON.stringify(body),
        redirect: 'error', // um redirecionamento levaria a tarefa ou a resposta a outro servidor
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
      });
      const text = await readText(res);
      if (res.status === 200 && !text) throw new Error('resposta 200 sem corpo'); // o hub sempre manda um: algo no caminho o perdeu
      return { status: res.status, body: text ? parseJson(text, MAX_ITEMS) : null };
    } catch (err) {
      return { status: 0, body: null, error: err, garbled: Boolean(res) };
    }
  };
}
