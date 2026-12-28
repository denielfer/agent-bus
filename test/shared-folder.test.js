// Quem mais, no mesmo computador, alcança os arquivos: a permissão ou o modo da pasta, e o modo dos arquivos no Linux e no macOS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeTokenFile } from '../src/browser.js';
import { AgentBusDB } from '../src/db.js';
import { accessFromMode, accessFromSddl } from '../src/folder-access.js';
import { launchersPath } from '../src/launchers.js';
import { hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { sharedFolderWarnings } from '../src/shared-folder.js';
import { WORKER_FILE } from '../src/worker-config.js';
import { WorkerState } from '../src/worker-state.js';
import { CLI, delay, tempDir } from './helpers.js';

const isWin = process.platform === 'win32';
const icacls = (...args) => execFileSync('icacls.exe', args);

/** Pasta que todas as contas alteram, como a que se cria numa unidade de dados do Windows. */
function openFolder(...parts) {
  const folder = path.join(...parts);
  fs.mkdirSync(folder);
  if (isWin) icacls(folder, '/grant', '*S-1-5-11:(OI)(CI)M');
  else fs.chmodSync(folder, 0o777);
  return folder;
}

function openFile(file) {
  if (isWin) icacls(file, '/grant', '*S-1-5-11:M');
  else fs.chmodSync(file, 0o777);
}

function closeFolder(folder) {
  if (isWin) icacls(folder, '/inheritance:r', '/grant:r', `${os.userInfo().username}:(OI)(CI)F`, '/remove:g', '*S-1-5-11');
  else fs.chmodSync(folder, 0o700);
}

/** Pasta do teste, pelo caminho que o aviso traz. Pula se a temporária desta máquina é aberta: o aviso seria sempre dela. */
async function closedRoot(t) {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const root = fs.realpathSync.native(dir);
  if (!(await sharedFolderWarnings(root)).some((w) => w.includes(root))) return root;
  t.skip('a pasta temporária desta máquina é aberta a outras contas');
  return null;
}

const named = ({ canRead, canAlter, canReplace }) => [canRead && 'ler', canAlter && 'alterar', canReplace && 'trocar'].filter(Boolean).join(' ');

test('Windows: o que a permissão de uma pasta libera a qualquer conta', () => {
  const mine = '(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)';
  for (const [folder, sddl, expected, opts] of [
    ['do usuário', `D:P${mine}`, ''],
    ['criada numa unidade de dados', `D:${mine}(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)(A;ID;0x1200a9;;;BU)`, 'ler alterar trocar'],
    ['raiz dessa unidade', `D:${mine}(A;;0x1301bf;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;;0x1200a9;;;BU)`, 'ler alterar', { isRoot: true }],
    ['raiz do C:, onde só se criam pastas', `D:PAI${mine}(A;OICI;0x1200a9;;;BU)(A;;LC;;;AU)`, 'ler', { isRoot: true }],
    ['de Program Files', `D:P${mine}(A;OICI;0x1200a9;;;BU)(A;OICI;0x1200a9;;;AU)`, 'ler'],
    ['ProgramData', `D:PAI${mine}(A;OICI;0x1200a9;;;BU)(A;CI;DCLCRPCR;;;BU)`, 'ler alterar'],
    ['que nega acesso a todos', `D:${mine}(D;;0x1301bf;;;WD)`, ''],
    ['de um pendrive, sem permissão definida', 'D:NO_ACCESS_CONTROL', 'ler alterar trocar'],
    ['do Windows, com a auditoria (S:) vazia', `D:PAI${mine}(A;;0x1200a9;;;BU)S:AINO_ACCESS_CONTROL`, 'ler'],
  ]) {
    assert.equal(named(accessFromSddl(sddl, opts)), expected, `pasta ${folder}`);
  }
});

test('Linux e macOS: o que o modo de uma pasta libera a outra conta', () => {
  const uid = 1000;
  for (const [folder, stat, expected, myGroup = uid] of [
    ['do usuário', { mode: 0o755, uid, gid: 20 }, ''],
    ['do usuário e do grupo só dele', { mode: 0o775, uid, gid: uid }, ''],
    ['de um grupo', { mode: 0o775, uid, gid: 20 }, 'alterar trocar'],
    ['do grupo principal, dividido com outras contas', { mode: 0o775, uid, gid: 100 }, 'alterar trocar', 100],
    ['de um grupo que só tem o mesmo número da conta', { mode: 0o775, uid, gid: uid }, 'alterar trocar', 100],
    ['do sistema', { mode: 0o755, uid: 0, gid: 0 }, ''],
    ['de outra conta', { mode: 0o755, uid: 1001, gid: 1001 }, 'alterar trocar'],
    ['aberta a todos', { mode: 0o777, uid, gid: uid }, 'alterar trocar'],
    ['como o /tmp', { mode: 0o1777, uid: 0, gid: 0 }, 'alterar'],
  ]) {
    assert.equal(named(accessFromMode(stat, { uid, gid: myGroup })), expected, `pasta ${folder}`);
  }
});

test('pasta fechada ainda gera aviso se outra conta troca a de cima ou o link que leva a ela, ou se um arquivo dela ficou aberto', async (t) => {
  const root = await closedRoot(t);
  if (!root) return;
  const drive = openFolder(root, 'unidade');
  const [bus, link, program] = ['bus', 'atalho', 'bus/agente'].map((name) => path.join(drive, name));
  fs.mkdirSync(bus);
  closeFolder(bus);
  fs.mkdirSync(path.join(root, 'destino'));
  fs.symlinkSync(path.join(root, 'destino'), link, 'junction');
  const warnings = async (dir) => (await sharedFolderWarnings(dir)).filter((w) => w.includes(root)).map((w) => /podem (.*?)\. Se /.exec(w)[1]); // sem os da máquina que roda o teste
  assert.deepEqual(await warnings(bus), [`alterar ${drive}, onde fica ${bus}`]);
  assert.deepEqual(await warnings(link), [`alterar ${drive}, onde fica ${link}`]);
  closeFolder(drive);
  fs.writeFileSync(program, '');
  fs.writeFileSync(path.join(bus, 'launchers.json'), JSON.stringify({ launchers: { a: { command: program } } }));
  assert.deepEqual(await warnings(bus), []);
  openFile(program);
  assert.deepEqual(await warnings(bus), [`alterar arquivos de ${bus}`]);
  if (isWin) icacls(bus, '/grant', '*S-1-5-11:(OI)(CI)R'); // o aviso diz o mais grave, e não que dá para ler
  assert.deepEqual(await warnings(bus), [`alterar arquivos de ${bus}`]);
});

test('as conferências e a subida dos servidores avisam da pasta do banco, do worker, dos agentes e do próprio agent-bus', async (t) => {
  const root = await closedRoot(t);
  if (!root) return;
  const [bus, worker, runs, bin, app] = ['bus', 'worker', 'runs', 'bin', 'app'].map((name) => openFolder(root, name));
  const db = path.join(bus, 'bus.db');
  for (const name of ['src', 'package.json']) fs.cpSync(path.join(path.dirname(CLI), '..', name), path.join(app, name), { recursive: true });
  let command = path.join(bin, 'agente');
  fs.writeFileSync(command, '');
  if (!isWin) fs.symlinkSync(command, (command = path.join(root, 'agente'))); // como os que o npm põe em /usr/local/bin
  const launcher = { provider: 'other', command, cwd: `${runs}${path.sep}`, prompt: '{{agent_name}} {{message_id}}', allowed_callers: ['@claude-code'] };
  fs.writeFileSync(launchersPath(db), JSON.stringify({ launchers: { incompleto: {}, a: launcher } }));
  fs.writeFileSync(path.join(worker, WORKER_FILE), JSON.stringify({ launchers: { a: { ...launcher, command: process.execPath, prompt: 'x', allowed_owners: ['local'] } } }));
  fs.writeFileSync(peersPath(db), JSON.stringify({ peers: { ana: hashPeerKey(newPeerKey()) } }));

  const warns = async (folders, ...args) => {
    const child = spawn(process.execPath, [folders.includes(app) ? path.join(app, 'src', 'cli.js') : CLI, ...args], { env: { ...process.env, AGENT_BUS_WORKER_TOKEN: 'x' } });
    const closed = once(child, 'close');
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (d) => (output += d));
    const isDone = () => folders.every((f) => output.includes(`podem alterar ${f}. `));
    for (let i = 0; i < 800 && !isDone() && child.exitCode === null; i++) await delay(50);
    child.kill();
    await closed;
    assert.ok(isDone(), `${args[0]}: ${output}`);
  };
  const server = ['--url', 'http://127.0.0.1:1', '--worker-dir', worker]; // ninguém atende nesta porta
  await Promise.all([
    warns([bus, runs, bin, app], '--check-launchers', '--db', db),
    warns([bus, runs, bin], '--check-peers', '--db', db),
    warns([bus, runs, bin], '--http', '--port', '0', '--db', db),
    warns([bus, runs, bin], '--web', '--port', '0', '--db', db),
    warns([worker, runs], '--check-worker', ...server),
    warns([worker, runs], '--worker', ...server),
  ]);
});

test('Linux e macOS: o banco e o worker.db só abrem para a conta do usuário, também os que já existiam', { skip: isWin }, (t) => {
  const { dir, cleanup } = tempDir();
  const db = path.join(dir, 'bus.db');
  const files = [db, `${db}-wal`, `${db}-shm`, path.join(dir, 'worker.db')];
  const umask = process.umask(0o022);
  const opened = [];
  t.after(() => {
    process.umask(umask);
    for (const x of opened) x.close();
    cleanup();
  });
  const modesAfterOpening = () => {
    opened.push(new AgentBusDB({ path: db }), new WorkerState(dir));
    return files.map((f) => (fs.statSync(f).mode & 0o777).toString(8));
  };
  assert.deepEqual(modesAfterOpening(), ['600', '600', '600', '600']);
  for (const f of files) fs.chmodSync(f, 0o644); // como uma versão anterior os deixou, e ainda em uso
  assert.deepEqual(modesAfterOpening(), ['600', '600', '600', '600']);
  for (const f of files) fs.chmodSync(f, 0o664);
  t.mock.method(process, 'getuid', () => -1);
  assert.deepEqual(modesAfterOpening(), ['664', '664', '664', '664'], 'o de outra conta abre, e fica como ela o deixou');
});

test('Linux e macOS: dashboard-url.txt que outras contas liam volta a ser só do usuário', { skip: isWin }, (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const file = path.join(dir, 'dashboard-url.txt');
  fs.writeFileSync(file, 'antigo');
  fs.chmodSync(file, 0o644);
  writeTokenFile(file, 'novo');
  assert.equal((fs.statSync(file).mode & 0o777).toString(8), '600');
});
