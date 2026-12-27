// Log de um run em arquivo, com teto de tamanho e sem seguir links plantados na pasta.
import fs from 'node:fs';
import path from 'node:path';

export const LOG_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB por run (stream-json repete parâmetros e saídas das ferramentas)
/** Tamanho possível do arquivo: o teto mais os avisos do próprio runner. */
export const LOG_FILE_MAX_BYTES = LOG_MAX_BYTES + 4096;
/** Bloco do log de um run remoto, por requisição ao hub. */
export const LOG_CHUNK_BYTES = 256 * 1024;

/** Abre para escrita, sem esvaziar, um log que seja um arquivo comum só dele. Quem chamou fecha. */
function openLogFile(logPath) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
  const { O_WRONLY, O_CREAT, O_NOFOLLOW } = fs.constants;
  // sem O_NOFOLLOW (Windows), ao menos recusa um link simbólico que já esteja lá
  let pre = null;
  try {
    pre = fs.lstatSync(logPath);
  } catch {
    /* ainda não existe */
  }
  if (pre?.isSymbolicLink()) throw new Error(`log do run recusado: ${logPath} é um link`);
  // O_NOFOLLOW (só POSIX; no Windows não existe): um link simbólico plantado em run-logs/ não redireciona
  // a escrita. Hard link passa por qualquer flag: abre sem O_TRUNC, confere nlink e só então esvazia.
  const fd = fs.openSync(logPath, O_WRONLY | O_CREAT | (O_NOFOLLOW ?? 0), 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) throw new Error(`log do run recusado: ${logPath} não é um arquivo comum só dele`);
    return { fd, size: st.size };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

/**
 * Acrescenta um bloco ao log de um run remoto. O offset tem de ser o tamanho atual. Só o primeiro bloco pode vir de novo
 * (a resposta a ele se perdeu): se o arquivo pudesse recomeçar depois, o teto por run não limitaria o que se grava no disco.
 * Devolve { ok, size }: com `ok` false, `size` diz de onde continuar.
 */
export function appendRunLog(logPath, offset, chunk) {
  const { fd, size } = openLogFile(logPath);
  try {
    const isFirstAgain = offset === 0 && size <= chunk.length;
    if (offset !== size && !isFirstAgain) return { ok: false, size };
    if (offset === 0) fs.ftruncateSync(fd, 0);
    let done = 0;
    while (done < chunk.length) done += fs.writeSync(fd, chunk, done, chunk.length - done, offset + done);
    return { ok: true, size: offset + done };
  } finally {
    fs.closeSync(fd);
  }
}

export function removeRunLog(logPath) {
  try {
    fs.rmSync(logPath, { force: true });
  } catch {
    /* em uso por outro programa */
  }
}

/** Escritor de log com teto estrito de bytes para evitar disco cheio em loop de stdout/stderr. */
export function openCappedLog(logPath, maxBytes) {
  const { fd } = openLogFile(logPath);
  fs.ftruncateSync(fd, 0);
  let written = 0;
  let truncated = false;
  let broken = false;
  const put = (buf) => {
    try {
      fs.writeSync(fd, buf);
    } catch {
      broken = true; // disco cheio etc.: o run segue, só o log para
    }
  };
  return {
    write(chunk) {
      if (truncated || broken) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (!buf.length) return;
      const room = maxBytes - written;
      if (buf.length <= room) {
        put(buf);
        written += buf.length;
        return;
      }
      if (room > 0) {
        put(buf.subarray(0, room));
        written += room;
      }
      truncated = true;
      put(Buffer.from('\n[agent-bus: log truncado]\n', 'utf8'));
    },
    close() {
      try {
        fs.closeSync(fd);
      } catch {
        /* já fechado */
      }
    },
  };
}
