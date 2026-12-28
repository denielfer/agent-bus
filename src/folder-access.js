// O que as outras contas deste computador alcançam numa pasta: pela permissão dela no Windows, pelo modo no Linux e no macOS.
// Administradores ficam de fora: eles alcançam tudo de qualquer jeito.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * @typedef {object} Access o que outra conta consegue
 * @property {boolean} [canRead] ler o que está na pasta
 * @property {boolean} [canAlter] mudar o que está nela
 * @property {boolean} [canReplace] pôr outra no lugar dela, ou de uma que esteja nela
 */

const execFileAsync = promisify(execFile);
const ICACLS_TIMEOUT_MS = 10_000; // pasta de rede fora do ar

/** Regra que libera um grupo de que toda conta faz parte: Usuários autenticados, Usuários, Todos ou Interativo. */
const OPEN_ACE_RE = /\(X?A;([A-Z]*);([^;()]*);[^;()]*;[^;()]*;(?:AU|BU|WD|IU)[;)]/g;
const READ = 0x1;
const WRITE = 0x2;
const DELETE_INSIDE = 0x40;
const DELETE = 0x10000;
const CHANGE_RULES = 0xc0000; // mudar a permissão ou o dono
const ALTER = WRITE | DELETE_INSIDE | DELETE | CHANGE_RULES;
const ALL = READ | ALTER;
/** Os mesmos direitos, nas siglas que o Windows usa quando não escreve o número. */
const RIGHTS = { GA: ALL, FA: ALL, GR: READ, FR: READ, CC: READ, GW: WRITE, FW: WRITE, DC: WRITE, DT: DELETE_INSIDE, SD: DELETE, WD: 0x40000, WO: 0x80000 };

const pairs = (text) => text.match(/../g) ?? [];
const join = (list) => list.reduce((bits, x) => bits | x, 0);
const rightsOf = (text) => (text.startsWith('0x') ? Number(text) : join(pairs(text).map((r) => RIGHTS[r] ?? 0)));

/**
 * @param {string} sddl permissão da pasta, ou de várias coisas dentro dela, no formato que o Windows não traduz
 * @param {{ isRoot?: boolean }} [opts] raiz de uma unidade: ninguém a apaga
 * @returns {Access}
 */
export function accessFromSddl(sddl, { isRoot = false } = {}) {
  // sem permissão definida, como num pendrive, todos podem tudo. No fim da linha, em `S:`, isso fala só da auditoria.
  if (/D:[A-Z]*NO_ACCESS_CONTROL/.test(sddl)) return { canRead: true, canAlter: true, canReplace: true };
  const rules = [...sddl.matchAll(OPEN_ACE_RE)].map(([, flags, rights]) => ({ rights: rightsOf(rights), isForContents: pairs(flags).includes('IO') }));
  const inside = join(rules.map((r) => r.rights));
  const itself = join(rules.filter((r) => !r.isForContents).map((r) => r.rights));
  return {
    canRead: Boolean(inside & READ),
    canAlter: Boolean(inside & ALTER),
    canReplace: Boolean(itself & (DELETE_INSIDE | CHANGE_RULES | (isRoot ? 0 : DELETE))),
  };
}

/** Grupo sem gente de fora: os de administradores e o principal da conta, se é só dela (várias distribuições o criam com o número da conta). */
const isOwnGroup = (gid, me) => gid === 0 || (process.platform === 'darwin' && gid === 80) || (gid === me.gid && gid === me.uid);

/**
 * A leitura não entra: o modo de cada arquivo já a barra (private-file.js).
 * @param {{ mode: number, uid: number, gid: number }} stat
 * @param {{ uid: number, gid: number }} me esta conta
 * @returns {Access}
 */
export function accessFromMode({ mode, uid, gid }, me) {
  const isForeign = uid !== me.uid && uid !== 0;
  const canAlter = isForeign || Boolean(mode & 0o002) || Boolean(mode & 0o020 && !isOwnGroup(gid, me));
  // com o sticky bit, como no /tmp, cada conta só apaga o que é dela
  return { canAlter, canReplace: isForeign || (canAlter && !(mode & 0o1000)) };
}

/**
 * @param {string} folder pasta ou arquivo; no Windows, também `pasta\*`
 * @returns {Promise<Access>}
 */
export async function accessOf(folder, { signal } = {}) {
  if (process.platform !== 'win32') return accessFromMode(await fs.stat(folder), { uid: process.getuid(), gid: process.getgid() });
  const icacls = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
  const file = path.join(os.tmpdir(), `agent-bus-acl-${randomUUID()}.txt`); // ele só escreve SDDL em arquivo
  try {
    // /L: numa junção, a permissão dela mesma, porque quem a apaga põe outra no lugar
    await execFileAsync(icacls, [folder, '/save', file, '/L'], { timeout: ICACLS_TIMEOUT_MS, windowsHide: true, signal });
    const lines = (await fs.readFile(file, 'utf16le')).split('\n');
    const rules = lines.filter((line) => line.startsWith('D:')); // as outras são nomes, que não têm dois-pontos
    return accessFromSddl(rules.join(''), { isRoot: path.dirname(folder) === folder });
  } finally {
    await fs.rm(file, { force: true });
  }
}
