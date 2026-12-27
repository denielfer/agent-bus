// Markdown mínimo para o texto dos agentes, montado nó a nó com textContent (nunca HTML em string).
// O texto é de outro agente: só links http(s) viram link; `file:///...` e o resto viram texto.
// Repetições com teto nas expressões: uma linha enorme não vira custo quadrático.

/** Invisíveis e de controle: o agente os recebe, você não os vê. Fica de fora só o que monta um símbolo ou emoji (FE0E ou FE0F depois dele, ZWJ entre dois). */
const HIDDEN = /(?<![\p{Emoji}\p{S}])[\uFE0E\uFE0F]|(?<!\p{ExtPict}\uFE0F?|\p{EMod})\u200D|\u200D(?!\p{ExtPict})|[[\p{DI}\p{Cc}\u2800\uFFFC\u2028\u2029]--[\t\n\r\uFE0E\uFE0F\u200D]]/gv;
export const reveal = (text) => String(text).replace(HIDDEN, (c) => `[U+${c.codePointAt(0).toString(16).toUpperCase()}]`);

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = reveal(text);
  return node;
}

const INLINE = /`([^`\n]{1,2000})`|\*\*([^\n]{1,2000}?)\*\*|\[([^\]\n]{1,300})\]\(([^)\s]{1,1000})\)|(?<![\w*])\*([^\s*][^*\n]{0,300})\*(?![\w*])|(https?:\/\/[^\s<>()[\]"'`*]{1,1000})/g;

function link(doc, label, url) {
  const isWeb = /^https?:\/\//i.test(url);
  const node = el(doc, isWeb ? 'a' : 'code', isWeb ? '' : 'md-ref', label);
  node.title = reveal(url);
  if (isWeb) {
    node.href = url;
    node.target = '_blank';
    node.rel = 'noopener noreferrer';
  }
  if (label === url) return node;
  // o destino também é texto que o agente recebe: só na dica do mouse, "[ ](...)" o esconderia
  const both = el(doc, 'span');
  both.append(node, el(doc, 'span', 'md-url', ` (${url})`));
  return both;
}

function inline(doc, parent, text, depth = 0) {
  let last = 0;
  const plain = (s) => s && parent.append(el(doc, 'span', '', s));
  for (const m of text.matchAll(INLINE)) {
    plain(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (m[1] !== undefined) parent.append(el(doc, 'code', '', m[1]));
    else if (m[2] !== undefined || m[5] !== undefined) {
      const node = el(doc, m[2] !== undefined ? 'strong' : 'em');
      if (depth < 2) inline(doc, node, m[2] ?? m[5], depth + 1);
      else node.textContent = m[2] ?? m[5];
      parent.append(node);
    } else if (m[3] !== undefined) parent.append(link(doc, m[3].replace(/^`|`$/g, ''), m[4]));
    else parent.append(link(doc, m[6], m[6]));
  }
  plain(text.slice(last));
  return parent;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/s;
const HEADING = /^(#{1,6})\s+(.*)$/s;
const ITEM = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/s;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*(?:\|\s*)?:?--[\s|:-]*$/;
const MAX_CELLS = 50; // o navegador leva o quadrado das colunas para desenhar: o que passar fica junto na última
const cells = (line) => {
  const all = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  return all.length > MAX_CELLS ? [...all.slice(0, MAX_CELLS - 1), all.slice(MAX_CELLS - 1).join('|')] : all;
};

/** Devolve um <div class="md"> com o texto formatado. */
export function renderMarkdown(doc, text) {
  const root = el(doc, 'div', 'md');
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
    } else if (FENCE.test(line)) {
      const [, mark, info] = FENCE.exec(line);
      const start = ++i;
      while (i < lines.length && !(lines[i].trim().startsWith(mark) && !lines[i].trim().replaceAll(mark[0], ''))) i++;
      if (info.trim()) root.append(el(doc, 'div', 'md-lang', info.trim()));
      root.append(el(doc, 'pre', '', lines.slice(start, i).join('\n')));
      i++;
    } else if (RULE.test(line)) {
      root.append(el(doc, 'hr'));
      i++;
    } else if (HEADING.test(line)) {
      const [, hashes, title] = HEADING.exec(line);
      root.append(inline(doc, el(doc, 'p', `md-h md-h${Math.min(hashes.length, 3)}`), title));
      i++;
    } else if (line.includes('|') && TABLE_SEP.test(lines[i + 1] ?? '') && lines[i + 1].includes('|')) {
      const table = el(doc, 'table');
      const row = (src, tag) => {
        const tr = el(doc, 'tr');
        for (const c of cells(src)) tr.append(inline(doc, el(doc, tag), c));
        table.append(tr);
      };
      row(line, 'th');
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim()) row(lines[i++], 'td');
      const wrap = el(doc, 'div', 'md-table');
      wrap.append(table);
      root.append(wrap);
    } else if (ITEM.test(line)) {
      // lista: um <div> por item, com o recuo e o marcador originais (a numeração do autor não muda)
      const list = el(doc, 'div', 'md-list');
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]);
        if (!m) break;
        let body = m[3];
        i++;
        while (i < lines.length && lines[i].trim() && /^\s/.test(lines[i]) && !ITEM.test(lines[i]) && !FENCE.test(lines[i])) body += `\n${lines[i++].trim()}`;
        const item = el(doc, 'div', `md-item md-in${Math.min(3, Math.floor(m[1].replace(/\t/g, '    ').length / 2))}`);
        item.append(el(doc, 'span', 'md-mark', /\d/.test(m[2]) ? m[2] : '•'), inline(doc, el(doc, 'span', 'md-body'), body));
        list.append(item);
      }
      root.append(list);
    } else if (/^\s*>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) quote.push(lines[i++].replace(/^\s*>\s?/, ''));
      root.append(inline(doc, el(doc, 'blockquote'), quote.join('\n')));
    } else {
      const para = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !ITEM.test(lines[i]) && !/^\s*>/.test(lines[i])) para.push(lines[i++]);
      root.append(inline(doc, el(doc, 'p'), para.join('\n')));
    }
  }
  return root;
}

/** Primeira linha com conteúdo, sem a marcação: serve de título. */
export function plainTitle(text, max = 110) {
  const first = String(text ?? '').split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  const s = first.replace(/^#{1,6}\s+|^[-*>]\s+/, '').replace(/\*\*|`/g, '').replace(/\[([^\]]{1,300})\]\([^)]{1,1000}\)/g, '$1');
  return s.length > max ? `${s.slice(0, max).replace(/\s+\S*$/, '')}…` : s;
}
