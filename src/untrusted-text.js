// Texto de fora (outro agente, cliente ou servidor), limpo e curto antes de ir para o terminal, o log ou o contexto de um agente.

// Controles, caracteres invisíveis (bidi, zero-width, seletores de variação: \p{DI}) e separadores de linha viram espaço.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{DI}\u2028\u2029]/gu;
const LOG_MAX = 4_000;
const LOG_LINE_MAX = 1_000; // num erro, para a mensagem não tomar o lugar da pilha

const flat = (text) => text.replace(UNSAFE_CHARS, ' ');

/** Até `max` code points: não corta par substituto ao meio. */
function cut(text, max) {
  if (text.length <= max) return text;
  const chars = [...text.slice(0, 2 * max + 2)]; // cada code point ocupa até 2 posições
  return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : text;
}

/** Texto numa linha só: sem controles/bidi, espaços colapsados, até `max` code points. */
export function cleanText(text, max) {
  return cut(flat(String(text ?? '')).replace(/\s+/g, ' ').trim(), max);
}

/** Texto que mantém as quebras de linha: cada linha limpa, até `max` code points ao todo. */
export function cleanLines(text, max) {
  return cut(text.split('\n').map((line) => cleanText(line, max)).join('\n'), max);
}

/**
 * Um valor no log, curto e numa linha só. De um erro ficam as quebras da pilha, mas não as da mensagem: uma delas abriria
 * uma linha igual às nossas.
 */
export function logText(value) {
  if (!(value instanceof Error)) return cut(flat(String(value).slice(0, 2 * LOG_MAX)), LOG_MAX);
  const lines = String(value.stack || value).split(/\n(?= +at )/, 30);
  return cut(lines.map((line) => cut(flat(line.slice(0, 2 * LOG_LINE_MAX)), LOG_LINE_MAX)).join('\n'), LOG_MAX);
}

/** Começo do corpo de uma resposta HTTP, até `max` caracteres. O resto não é lido: sair do laço fecha a conexão. */
export async function readText(res, max) {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of res.body ?? []) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length >= max) break;
  }
  return text.slice(0, max);
}
