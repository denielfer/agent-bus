// Bancos que só a conta do usuário abre, no Linux e no macOS. No Windows quem protege é a pasta (shared-folder.js).
import fs from 'node:fs';

/** Cria o banco vazio com 0600, se ele não existe: o SQLite o criaria com 0644. */
export function createPrivate(dbFile) {
  if (process.platform === 'win32') return;
  try {
    // 'wx' só cria: abrir e fechar um banco em uso soltaria as travas que o SQLite tem nele neste processo
    fs.closeSync(fs.openSync(dbFile, 'wx', 0o600));
  } catch {
    /* já existe, ou não dá para criar: aí o SQLite diz por quê */
  }
}

/**
 * Tira o acesso das outras contas de um banco que já existia. Só com ele aberto: antes disso, um --db errado mudaria o modo de
 * um arquivo qualquer. O -wal e o -shm nascem com o modo do banco, mas os antigos duram enquanto alguém os usar.
 */
export function makePrivate(dbFile) {
  if (process.platform === 'win32') return;
  try {
    if (fs.statSync(dbFile).uid !== process.getuid()) return; // de outra conta: ela decide o modo, e precisa ler o -wal que este processo criou
    for (const file of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) {
      const { mode } = fs.statSync(file);
      if (mode & 0o077) fs.chmodSync(file, mode & 0o700);
    }
  } catch {
    /* sem -wal, ou num disco que não guarda o modo: o banco abre do mesmo jeito */
  }
}
