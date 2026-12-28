// Abrir o dashboard no navegador e os arquivos que ele deixa ao lado do banco.
import fs from 'node:fs';
import path from 'node:path';

/**
 * Arquivo com a URL de login do dashboard no ar, ao lado do banco: quem sobe o dashboard sem ver o
 * terminal (um gerenciador de processos, o logon do Windows) consegue abri-lo depois com --open-web. Não enfraquece o
 * token: ele protege contra páginas no navegador (CSRF, DNS rebinding), e um processo local do
 * usuário já lê o próprio banco.
 */
export const dashboardUrlFile = (dbPath) => path.join(path.dirname(dbPath), 'dashboard-url.txt');

/** Atalho de internet (.url) com a mesma URL, que o explorer.exe abre no navegador (ver openInBrowser). */
export const dashboardShortcutFile = (dbPath) => path.join(path.dirname(dbPath), 'dashboard.url');

export const shortcutContent = (url) => `[InternetShortcut]\r\nURL=${url}\r\n`;

/** Atalho desta URL: o \r\n final impede que a URL de outra porta/token case por prefixo. */
export const isShortcutFor = (content, url) => content.includes(`URL=${url}\r\n`);

/**
 * Apaga `file` só se `isOurs(conteúdo)`: outro dashboard do mesmo banco pode ter subido em outra
 * porta depois. Arquivo ausente ou ilegível não é erro.
 */
export function removeIfOwned(file, isOurs) {
  try {
    if (isOurs(fs.readFileSync(file, 'utf8'))) fs.unlinkSync(file);
  } catch {
    /* já não existe */
  }
}

/** Erros de gravar por cima que somem apagando antes: atributo somente leitura/oculto, handle sem compartilhar escrita. */
const RETRY_AFTER_RM = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Grava um arquivo que leva o token (dashboard-url.txt, dashboard.url). Primeiro por cima, que
 * funciona com o arquivo aberto por outro processo que compartilha escrita mas não exclusão; se
 * recusar (somente leitura, oculto, aberto sem compartilhar escrita), apaga e grava de novo, que
 * funciona quando o outro compartilha exclusão.
 *
 * Um link no lugar (symlink, junção ou hardlink) sai antes: gravar por cima poria o token também no
 * outro nome. No Linux e no macOS, também sai o arquivo que outras contas leem: o `mode` só vale para um novo. A 2ª gravação usa `wx` e falha em vez de seguir um link criado depois do rm. Entre o
 * lstat e a 1ª gravação ainda sobra uma janela, mas quem consegue usá-la escreve na pasta do banco
 * e já lê o próprio banco.
 */
export function writeTokenFile(file, content) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  const isOpen = process.platform !== 'win32' && st?.mode & 0o077;
  if (st && (st.isSymbolicLink() || st.nlink > 1 || isOpen)) fs.rmSync(file);
  // O mode é só o bit de somente leitura no Windows; quem protege o token é a ACL da pasta.
  try {
    fs.writeFileSync(file, content, { mode: 0o600 });
  } catch (err) {
    if (!RETRY_AFTER_RM.has(err.code)) throw err;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      throw err; // o erro da gravação diz mais (EBUSY: em uso por outro processo) que o EPERM do rm
    }
    fs.writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
  }
}

/**
 * Comando que abre o alvo no navegador padrão. No Windows o caminho do atalho vai entre aspas e
 * literal: o Node só põe aspas em argumento com espaço, e o explorer.exe separa os próprios
 * argumentos por vírgula (`/select,`), então `C:\a,b\dashboard.url` sem aspas abria a pasta `C:\a`.
 * Caminho no Windows não tem `"`, então as aspas não precisam de escape.
 *
 * O explorer.exe vai pelo caminho completo: só pelo nome, o spawn o procuraria também na pasta
 * atual quando NoDefaultCurrentDirectoryInExePath não está ligado. Em modo literal o Node também
 * não põe aspas no executável, o que serve porque o SystemRoot não tem espaço. SystemRoot relativo
 * (`.`) voltaria a ser procurado na pasta atual, então só vale absoluto; ausente ou vazio na prática
 * não chega aqui (o Node nem sobe sem ele), mas cai no mesmo padrão.
 */
export function openCommand(platform, url, shortcut, systemRoot = process.env.SystemRoot) {
  if (platform === 'win32') {
    const root = systemRoot && path.win32.isAbsolute(systemRoot) ? systemRoot : 'C:\\Windows';
    return { cmd: path.win32.join(root, 'explorer.exe'), args: [`"${shortcut}"`], verbatim: true };
  }
  return { cmd: platform === 'darwin' ? 'open' : 'xdg-open', args: [url], verbatim: false };
}

/**
 * A URL de login com um código de uso único no lugar do token. O pedido vai a 127.0.0.1, que o dashboard sempre ocupa: o Node
 * não resolve *.localhost em todo sistema. Quem responde pode não ser o dashboard, e o `open` do macOS também executa
 * programas: só vale um código bem formado, e a URL é montada aqui.
 */
async function oneTimeUrl(loginUrl) {
  const { origin, hostname, port, searchParams } = new URL(loginUrl);
  if (!hostname.endsWith('.localhost')) throw new Error('é de uma versão anterior');
  // só aqui: no topo, atrasariam todo comando do cli.js, até o --check que roda a cada pedido
  const [{ default: http }, { json }] = await Promise.all([import('node:http'), import('node:stream/consumers')]);
  const options = {
    host: '127.0.0.1',
    port: port || 80,
    method: 'POST',
    path: '/api/login-code',
    headers: { Authorization: `Bearer ${searchParams.get('t')}` },
    agent: false, // com o agente comum, um proxy do ambiente (NODE_USE_ENV_PROXY) receberia o token
    signal: AbortSignal.timeout(5_000),
  };
  const res = await new Promise((resolve, reject) => {
    http.request(options, resolve).on('error', reject).end();
  });
  const body = await json(res).catch(() => null);
  if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
  if (!/^[0-9a-f]{48}$/.test(body?.code)) throw new Error('resposta inesperada');
  return `${origin}/?t=${body.code}`;
}

/**
 * Abre a URL no navegador padrão, sem console e sem prender este processo. No Windows vai pelo
 * explorer.exe, que entrega o pedido ao shell já aberto: o navegador nasce fora da árvore deste
 * processo. Quem sobe o dashboard dentro de um job que mata os filhos (um gerenciador de processos) não leva junto um
 * navegador aberto por ele.
 *
 * O explorer.exe descarta calado uma URL com query (`/?t=<token>`): sai sem erro e nenhuma aba
 * abre. Por isso ele recebe um atalho .url (gravado ao lado do banco, como dashboard-url.txt, que
 * já guarda o mesmo token) e o shell abre a URL inteira a partir dele.
 *
 * Fora do Windows a URL vai na linha de comando, que outras contas da máquina conseguem ler: leva um código de uso
 * único, nunca o token.
 *
 * Devolve false se nem chegou a pedir a abertura (o atalho não pôde ser gravado, ou o painel não deu o código). A falha
 * do spawn em si chega depois, só no log.
 */
export async function openInBrowser(url, dbPath, { log = () => {}, platform = process.platform, spawn } = {}) {
  spawn ??= (await import('node:child_process')).spawn;
  const shortcut = dashboardShortcutFile(dbPath);
  if (platform === 'win32') {
    try {
      writeTokenFile(shortcut, shortcutContent(url));
    } catch (err) {
      log('não consegui gravar dashboard.url para abrir o navegador:', err.message);
      return false;
    }
  } else {
    try {
      url = await oneTimeUrl(url);
    } catch (err) {
      log(`o dashboard não deu um link para o navegador (${err.cause?.message ?? err.message}); reinicie-o`);
      return false;
    }
  }
  const { cmd, args, verbatim } = openCommand(platform, url, shortcut);
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: verbatim });
  child.on('error', (err) => log('não consegui abrir o navegador:', err.message));
  child.unref();
  return true;
}
