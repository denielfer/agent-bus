// worker.json: o que esta máquina aceita rodar a pedido do hub, e para quem. Fica na pasta do worker, separado
// do launchers.json: nenhum launcher local fica exposto por acidente. Só o usuário escreve nele.
import os from 'node:os';
import path from 'node:path';
import { matchesCaller } from './callers.js';
import { readConfigFile } from './config-file.js';
import { BusError, NAME_RE, PROVIDERS } from './db.js';
import { LIMITS_LAUNCHER, createFieldValidators } from './launcher-fields.js';
import { LAUNCHER_NAME_RE, configuredModel } from './launchers.js';
import { normalizeCatalog } from './worker-catalog.js';

export const WORKER_FILE = 'worker.json';

const TOP_KEYS = new Set(['max_concurrent', 'max_per_day', 'launchers']);
const LAUNCHER_KEYS = new Set([
  'provider',
  'command',
  'args',
  'cwd',
  'env',
  'prompt',
  'timeout_s',
  'max_concurrent',
  'max_per_day',
  'caller_cooldown_s',
  'allowed_callers',
  'allowed_owners',
  'send_log',
]);

const fail = (msg) => {
  throw new BusError(`${WORKER_FILE} inválido: ${msg}`, 'invalid_worker_config');
};
const fields = createFieldValidators(fail);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Pasta do worker para um hub. É própria: o banco e os logs do bus local usam os mesmos nomes de arquivo
 * (run-<id>), e a limpeza de um apagaria os do outro.
 */
export function defaultWorkerDir(baseUrl) {
  const hub = new URL(baseUrl).host.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '');
  return path.join(os.homedir(), '.agent-bus', 'worker', hub);
}

function validateLauncher(name, l) {
  if (!LAUNCHER_NAME_RE.test(name)) fail(`nome de launcher '${name}' inválido (use ${LAUNCHER_NAME_RE})`);
  const at = `launchers.${name}`;
  if (!isObj(l)) fail(`${at} deve ser um objeto`);
  for (const k of Object.keys(l)) if (!LAUNCHER_KEYS.has(k)) fail(`${at}.${k}: chave desconhecida`);
  if (!PROVIDERS.includes(l.provider)) fail(`${at}.provider deve ser um de ${PROVIDERS.join(', ')}`);

  const args = l.args ?? [];
  if (!Array.isArray(args) || args.length > LIMITS_LAUNCHER.args) fail(`${at}.args deve ser lista de até ${LIMITS_LAUNCHER.args} textos`);
  args.forEach((a, i) => {
    if (typeof a !== 'string' || a.length > LIMITS_LAUNCHER.arg || a.includes('\0')) fail(`${at}.args[${i}] deve ser texto de até ${LIMITS_LAUNCHER.arg} caracteres`);
    if (/\{\{.*\}\}/.test(a)) fail(`${at}.args[${i}]: aqui não há placeholders; a tarefa chega pelo stdin`);
  });
  // sem a flag, o Claude Code carregaria os MCPs do usuário, inclusive o próprio agent-bus
  if (l.provider === 'claude-code' && !args.includes('--strict-mcp-config')) fail(`${at}.args precisa de "--strict-mcp-config"`);

  if (l.send_log !== undefined && typeof l.send_log !== 'boolean') fail(`${at}.send_log deve ser true ou false`);

  return Object.freeze({
    name,
    provider: l.provider,
    command: fields.command(l.command, `${at}.command`),
    args: Object.freeze([...args]),
    cwd: fields.cwd(l.cwd, `${at}.cwd`),
    env: Object.freeze({ ...fields.env(l.env, `${at}.env`) }),
    prompt: fields.text(l.prompt, LIMITS_LAUNCHER.prompt, `${at}.prompt`),
    timeoutS: l.timeout_s ?? 900,
    maxConcurrent: l.max_concurrent ?? 1,
    maxPerDay: l.max_per_day ?? 20,
    callerCooldownS: l.caller_cooldown_s ?? 0,
    allowedCallers: l.allowed_callers,
    allowedOwners: l.allowed_owners,
    sendLog: l.send_log === true, // o log traz trechos de arquivos desta máquina: só sai daqui se o usuário pedir
  });
}

/** O que vai para o hub: nada de comando, pasta, ambiente ou prompt. */
function catalogOf({ maxConcurrent, maxPerDay, launchers }) {
  return {
    max_concurrent: maxConcurrent,
    max_per_day: maxPerDay,
    launchers: Object.fromEntries(
      [...launchers.values()].map((l) => [
        l.name,
        {
          provider: l.provider,
          model: configuredModel(l),
          timeout_s: l.timeoutS,
          max_concurrent: l.maxConcurrent,
          max_per_day: l.maxPerDay,
          caller_cooldown_s: l.callerCooldownS,
          allowed_callers: l.allowedCallers,
          allowed_owners: l.allowedOwners,
        },
      ]),
    ),
  };
}

export function validateWorkerConfig(cfg) {
  if (!isObj(cfg)) fail('o topo deve ser um objeto');
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) fail(`${k}: chave desconhecida no topo`);
  if (!isObj(cfg.launchers) || !Object.keys(cfg.launchers).length) fail('falta "launchers", com ao menos um');
  const launchers = new Map(Object.entries(cfg.launchers).map(([n, l]) => [n, validateLauncher(n, l)]));
  const out = { maxConcurrent: cfg.max_concurrent ?? 1, maxPerDay: cfg.max_per_day ?? 20, launchers };
  // limites e listas passam pela mesma regra do hub: o que valida aqui, ele aceita
  try {
    out.catalog = normalizeCatalog(catalogOf(out));
  } catch (err) {
    fail(err.message);
  }
  return out;
}

/** Lê o worker.json da pasta. Lança `invalid_worker_config`, também quando o arquivo não existe. */
export function loadWorkerConfig(dir) {
  const file = path.join(dir, WORKER_FILE);
  const read = readConfigFile(file, fail);
  if (!read) fail(`${file} não existe`);
  return { file, mtimeMs: read.mtimeMs, ...validateWorkerConfig(read.cfg) };
}

/**
 * O pedido que o hub entregou pode rodar aqui? Confere tudo de novo pelo arquivo desta máquina: o hub não é
 * quem decide. Devolve { launcher } ou { reason }.
 */
export function authorizeJob(cfg, job) {
  const launcher = cfg.launchers.get(job.launcher);
  const { name, base_name: baseName, provider, owner } = job.caller ?? {};
  if (!launcher || typeof name !== 'string' || !NAME_RE.test(name) || !launcher.allowedOwners.includes(owner)) return { reason: 'refused_by_worker' };
  if (!matchesCaller(launcher.allowedCallers, name, provider) && !launcher.allowedCallers.includes(baseName)) return { reason: 'refused_by_worker' };
  return { launcher };
}
