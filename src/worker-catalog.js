// Catálogo que um worker publica no hub: o que ele oferece e para quem. Comando, pasta, ambiente e prompt
// nunca saem da máquina dele. É dado externo: só entra no banco o que passar daqui, já normalizado.
import { BusError, PROVIDERS } from './db.js';
import { LIMITS_LAUNCHER, isCallerEntry } from './launcher-fields.js';
import { LAUNCHER_NAME_RE } from './launchers.js';
import { PEER_ID_RE } from './peers.js';

export const LIMITS_CATALOG = { owners: 64, model: 128 };

const TOP_KEYS = new Set(['max_concurrent', 'max_per_day', 'launchers']);
const LAUNCHER_KEYS = new Set([
  'provider',
  'model',
  'timeout_s',
  'max_concurrent',
  'max_per_day',
  'caller_cooldown_s',
  'allowed_callers',
  'allowed_owners',
]);

const fail = (msg) => {
  throw new BusError(`catálogo do worker inválido: ${msg}`, 'invalid_catalog');
};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function int(v, [min, max], where) {
  if (!Number.isSafeInteger(v) || v < min || v > max) fail(`${where} deve ser inteiro de ${min} a ${max}`);
  return v;
}

function list(v, max, valid, where) {
  if (!Array.isArray(v) || !v.length || v.length > max || !v.every(valid)) fail(`${where} deve ser lista de 1 a ${max} valores válidos`);
  return [...v];
}

function onlyKeys(obj, allowed, where) {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) fail(`${where}: campo não aceito '${k.slice(0, 40)}'`);
}

function normalizeLauncher(name, l) {
  if (!LAUNCHER_NAME_RE.test(name)) fail('nome de launcher inválido');
  const at = `launchers.${name}`;
  if (!isObj(l)) fail(`${at} deve ser um objeto`);
  onlyKeys(l, LAUNCHER_KEYS, at);
  if (!PROVIDERS.includes(l.provider)) fail(`${at}.provider deve ser um de ${PROVIDERS.join(', ')}`);
  const model = l.model ?? null;
  if (model !== null && (typeof model !== 'string' || !model || model.length > LIMITS_CATALOG.model || model.includes('\0'))) fail(`${at}.model inválido`);
  return {
    provider: l.provider,
    model,
    timeout_s: int(l.timeout_s, LIMITS_LAUNCHER.timeoutS, `${at}.timeout_s`),
    max_concurrent: int(l.max_concurrent, LIMITS_LAUNCHER.maxConcurrent, `${at}.max_concurrent`),
    max_per_day: int(l.max_per_day, LIMITS_LAUNCHER.maxPerDay, `${at}.max_per_day`),
    caller_cooldown_s: int(l.caller_cooldown_s ?? 0, LIMITS_LAUNCHER.cooldownS, `${at}.caller_cooldown_s`),
    allowed_callers: list(l.allowed_callers, LIMITS_LAUNCHER.callers, isCallerEntry, `${at}.allowed_callers`),
    allowed_owners: list(l.allowed_owners, LIMITS_CATALOG.owners, (o) => typeof o === 'string' && PEER_ID_RE.test(o), `${at}.allowed_owners`),
  };
}

/** Valida o catálogo recebido no hello e devolve só os campos conhecidos. */
export function normalizeCatalog(raw) {
  if (!isObj(raw)) fail('deve ser um objeto');
  onlyKeys(raw, TOP_KEYS, 'topo');
  if (!isObj(raw.launchers)) fail('falta "launchers"');
  const names = Object.keys(raw.launchers);
  if (names.length > LIMITS_LAUNCHER.launchers) fail(`no máximo ${LIMITS_LAUNCHER.launchers} launchers`);
  return {
    max_concurrent: int(raw.max_concurrent, LIMITS_LAUNCHER.maxConcurrent, 'max_concurrent'),
    max_per_day: int(raw.max_per_day, LIMITS_LAUNCHER.maxPerDay, 'max_per_day'),
    launchers: Object.fromEntries(names.map((n) => [n, normalizeLauncher(n, raw.launchers[n])])),
  };
}

/** Catálogo gravado → o mesmo formato que loadLaunchers devolve, para o start_agent tratar os dois igual. */
export function catalogToLaunchers(catalog) {
  const launchers = new Map(
    Object.entries(catalog?.launchers ?? {}).map(([name, l]) => [
      name,
      {
        name,
        provider: l.provider,
        model: l.model,
        timeoutS: l.timeout_s,
        maxConcurrent: l.max_concurrent,
        maxPerDay: l.max_per_day,
        callerCooldownS: l.caller_cooldown_s,
        allowedCallers: l.allowed_callers,
        allowedOwners: l.allowed_owners,
        callerKeys: null,
      },
    ]),
  );
  return { globalMaxConcurrent: catalog?.max_concurrent ?? null, globalMaxPerDay: catalog?.max_per_day ?? null, launchers };
}
