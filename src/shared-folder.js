// Aviso de que outra conta deste computador lê as mensagens ou troca o que roda aqui com a conta do usuário.
import fs from 'node:fs/promises';
import path from 'node:path';
import { readConfigFile } from './config-file.js';
import { accessOf } from './folder-access.js';
import { LAUNCHERS_FILE } from './launchers.js';
import { WORKER_FILE } from './worker-config.js';

const APP_DIR = path.resolve(import.meta.dirname, '..');

/**
 * @typedef {object} Place uma pasta de que depende o que roda aqui
 * @property {string} folder
 * @property {string} [content] o que importa dentro dela: pode ter permissão própria
 * @property {boolean} [isSecret] ninguém mais pode nem ler
 */

/** @returns {Place} */
const placeOf = (file) => ({ folder: path.dirname(file), content: path.basename(file) });

/** Da raiz até a pasta de cima. */
function parentsOf(folder) {
  const parent = path.dirname(folder);
  return parent === folder ? [] : [...parentsOf(parent), parent];
}

/**
 * A pasta de trabalho e a do programa de cada launcher. Sem validar o arquivo: quem o usa diz o que há de errado nele.
 * @returns {Promise<Place[]>}
 */
async function launcherPlaces(file) {
  try {
    const read = readConfigFile(file, (msg) => {
      throw new Error(msg);
    });
    const places = Object.values(read?.cfg.launchers ?? {}).map(async (l) => {
      const command = String(l?.command);
      const target = await fs.realpath(command).catch(() => command); // o npm põe um link no bin: vale também a pasta do programa de verdade
      return [{ folder: String(l?.cwd) }, { folder: path.dirname(command) }, placeOf(target)];
    });
    return (await Promise.all(places)).flat().filter(({ folder }) => path.isAbsolute(folder));
  } catch {
    return [];
  }
}

/**
 * A pasta aberta que dá acesso a um lugar: uma de cima, que outra conta troca inteira, ou ela mesma. A mais de cima vem antes:
 * fechar ou mudar essa resolve as de dentro.
 * @param {Place} place
 */
async function openFolder({ folder: dir, content, isSecret }, access) {
  for (const folder of new Set([await fs.realpath(dir), dir])) {
    const parents = parentsOf(folder);
    const open = (await Promise.all(parents.map((p) => access(p)))).findIndex((a) => a.canReplace);
    if (open >= 0) return { folder: parents[open], verb: 'alterar' };
    const itself = await access(folder);
    if (itself.canAlter) return { folder, verb: 'alterar' };
    // um arquivo que veio de uma pasta aberta pode guardar a permissão de lá, e no Windows se chega nele mesmo com a pasta fechada
    const inside = content ? await access(path.join(folder, content)) : {};
    if (inside.canAlter) return { folder, verb: 'alterar arquivos de' };
    if (isSecret && itself.canRead) return { folder, verb: 'ler' };
    if (isSecret && inside.canRead) return { folder, verb: 'ler arquivos de' };
  }
  return null;
}

/**
 * Um aviso por pasta aberta, entre as de que depende o que roda aqui: a do banco ou do worker (`dir`), a do agent-bus, a do Node e
 * as dos launchers. O que não dá para conferir fica sem aviso.
 */
export async function sharedFolderWarnings(dir, { signal } = {}) {
  const dataDir = path.resolve(dir);
  const places = [
    { folder: dataDir, content: '*', isSecret: true },
    { folder: APP_DIR, content: 'src' },
    placeOf(process.argv[1] ?? APP_DIR), // o caminho que o cliente usou pode passar por um link
    placeOf(process.execPath),
    ...(await launcherPlaces(path.join(dataDir, LAUNCHERS_FILE))),
    ...(await launcherPlaces(path.join(dataDir, WORKER_FILE))),
  ];
  const checked = new Map(); // as de cima se repetem
  const access = (folder) => {
    if (!checked.has(folder)) checked.set(folder, accessOf(folder, { signal }).catch(() => ({})));
    return checked.get(folder);
  };
  const warnings = new Map();
  for (const place of places) {
    const folder = path.resolve(place.folder);
    const open = await openFolder({ ...place, folder }, access).catch(() => null);
    if (!open || warnings.has(open.folder)) continue;
    const inside = open.folder === folder ? '' : `, onde fica ${folder}`;
    warnings.set(
      open.folder,
      `aviso: outras contas deste computador podem ${open.verb} ${open.folder}${inside}. Se mais alguém usa este computador, veja "Pasta aberta a outras contas" em docs/avancado.md.`,
    );
  }
  return [...warnings.values()];
}

/** O mesmo na subida de um servidor: ninguém espera pela conferência, e ela nunca o derruba. */
export function logSharedFolders(dir, log, opts) {
  sharedFolderWarnings(dir, opts)
    .then((warnings) => warnings.forEach((w) => log(w)))
    .catch(() => {});
}
