// Leitura dos arquivos de regras do usuário (launchers.json, peers.json, worker.json): quem escreve neles
// decide o que roda, então em POSIX um arquivo gravável por outros é recusado.
import fs from 'node:fs';

/** Devolve { cfg, mtimeMs, size }, ou null se o arquivo não existe. Qualquer problema passa por `fail`. */
export function readConfigFile(file, fail) {
  let fd;
  try {
    // um só descritor para conferir e ler: a permissão vista é a do arquivo lido (sem troca no meio)
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    fail(`não consegui ler ${file}: ${err.message}`);
  }
  let raw;
  let st;
  try {
    st = fs.fstatSync(fd);
    if (!st.isFile()) fail(`${file} não é um arquivo comum`);
    if (st.size > 1024 * 1024) fail(`${file} passa de 1 MiB`);
    if (process.platform !== 'win32') {
      if (st.mode & 0o022) fail(`${file} pode ser alterado por outros usuários (permissão ${(st.mode & 0o777).toString(8)}); use chmod 600`);
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) fail(`${file} não pertence ao usuário que roda o broker`);
    }
    raw = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  try {
    // o Bloco de Notas grava BOM
    return { cfg: JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw), mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    return fail(`JSON inválido (${err.message})`);
  }
}
