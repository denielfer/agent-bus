// JSON que vem de outra máquina: conta os itens antes do parse. Muitos itens pequenos ocupam dezenas de vezes o tamanho
// do texto, e um objeto com centenas de milhares de chaves prende o processo só para ser montado.
const [QUOTE, BACKSLASH, BRACKET, BRACE, COMMA] = [34, 92, 91, 123, 44];

/** Itens num pedido de agente ao --http: os do MCP têm menos de 200. */
export const MAX_RPC_ITEMS = 1_000;
/** Itens num pedido de worker: o catálogo tem menos de 5 mil. */
export const MAX_WORKER_ITEMS = 10_000;

/**
 * Memória que um corpo pode ocupar depois do parse. Como texto, 6 vezes o tamanho: o corpo, a string dele e a do campo, com
 * 2 bytes por letra. Cada item soma até 350 bytes, e o menor deles ({"34":…}) tem 7 letras.
 */
export const jsonMemory = (bytes, maxItems) => 6 * bytes + 350 * Math.min(bytes / 7, maxItems);

/** `JSON.parse` que recusa texto com mais de `maxItems` itens: cada lista, objeto e vírgula conta um. */
export function parseJson(text, maxItems) {
  let items = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString && c === BACKSLASH) i++; // o caractere escapado não fecha a string
    else if (c === QUOTE) inString = !inString;
    else if (!inString && (c === BRACKET || c === BRACE || c === COMMA) && ++items > maxItems) throw new Error('JSON com itens demais');
  }
  return JSON.parse(text);
}
