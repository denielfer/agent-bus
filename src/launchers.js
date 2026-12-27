// launchers.json: as regras, escritas SÓ pelo usuário, do que o start_agent pode iniciar.
// Fica ao lado do banco (fora de qualquer workspace); nenhuma tool escreve nele. Relido e validado a cada
// uso: um erro de digitação vira recusa com motivo, nunca um launcher meio configurado.
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { readConfigFile } from './config-file.js';
import { BusError, PROVIDERS } from './db.js';
import { LIMITS_LAUNCHER, createFieldValidators } from './launcher-fields.js';

export const LAUNCHERS_FILE = 'launchers.json';
export const LAUNCHER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/**
 * Placeholders aceitos no prompt de partida. Não existe {{task}}: a tarefa vai pelo bus, nunca pelo comando.
 * Nem {{thread_id}}: quem pede escolhe a thread, e um texto dele no comando vira flag (ex.: "--x").
 */
export const PROMPT_VARS = ['agent_name', 'message_id', 'caller'];
/**
 * Placeholders aceitos nos args: só valores que o broker gera (nome do run, id da mensagem, caminho do MCP)
 * e o próprio prompt (prompt_via "arg", um argumento inteiro). Nada escolhido por quem pede vira argumento.
 */
export const ARG_VARS = ['agent_name', 'message_id', 'mcp_config', 'prompt'];
const TOP_KEYS = new Set(['global_max_concurrent', 'global_max_per_day', 'launchers']);
const LAUNCHER_KEYS = new Set([
  'provider',
  'command',
  'args',
  'cwd',
  'env',
  'prompt',
  'prompt_via',
  'timeout_s',
  'max_concurrent',
  'max_per_day',
  'allowed_callers',
  'caller_cooldown_s',
  'caller_keys',
]);

/** Rótulo de chave de chamador em caller_keys (aparece no dashboard e na auditoria do run). */
export const CALLER_KEY_LABEL_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const CALLER_KEY_HASH_RE = /^sha256:[0-9a-f]{64}$/i;
const CALLER_KEY_ENTRY_KEYS = new Set(['hash', 'callers']);
/** Variável de ambiente, no servidor MCP do cliente, com a chave que o start_agent apresenta. */
export const CALLER_KEY_ENV = 'AGENT_BUS_CALLER_KEY';

/** Como a chave aparece no launchers.json: só o hash, nunca a chave. */
export const hashCallerKey = (key) => `sha256:${createHash('sha256').update(String(key), 'utf8').digest('hex')}`;
/** Chave nova (256 bits) para --new-caller-key. */
export const newCallerKey = () => randomBytes(32).toString('base64url');

export function launchersPath(dbPath) {
  return path.join(path.dirname(path.resolve(dbPath)), LAUNCHERS_FILE);
}

const fail = (msg) => {
  throw new BusError(`launchers.json inválido: ${msg}`, 'invalid_launchers');
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const fields = createFieldValidators(fail);
const { int, text, callerList } = fields;

/** Placeholders `{{x}}` usados num texto; qualquer um fora de `allowed` é erro. */
function placeholders(str, allowed, where) {
  const used = [...str.matchAll(/\{\{\s*([^}]*?)\s*\}\}/g)].map((m) => m[1]);
  for (const v of used) if (!allowed.includes(v)) fail(`${where}: placeholder {{${v}}} não permitido (use ${allowed.map((a) => `{{${a}}}`).join(', ')})`);
  return used;
}

function validateLauncher(name, l) {
  const at = `launchers.${name}`;
  if (!LAUNCHER_NAME_RE.test(name)) fail(`nome de launcher '${name}' inválido (use ${LAUNCHER_NAME_RE})`);
  if (!isObj(l)) fail(`${at} deve ser um objeto`);
  for (const k of Object.keys(l)) if (!LAUNCHER_KEYS.has(k)) fail(`${at}.${k}: chave desconhecida`);

  const provider = l.provider ?? 'other';
  if (!PROVIDERS.includes(provider)) fail(`${at}.provider deve ser um de ${PROVIDERS.join(', ')}`);

  const command = fields.command(l.command, `${at}.command`);

  const args = l.args ?? [];
  if (!Array.isArray(args) || args.length > LIMITS_LAUNCHER.args) fail(`${at}.args deve ser lista de até ${LIMITS_LAUNCHER.args} textos`);
  const promptVia = l.prompt_via ?? 'stdin';
  if (promptVia !== 'stdin' && promptVia !== 'arg') fail(`${at}.prompt_via deve ser "stdin" ou "arg"`);
  let promptInArgs = 0;
  args.forEach((a, i) => {
    if (typeof a !== 'string' || a.length > LIMITS_LAUNCHER.arg || a.includes('\0')) fail(`${at}.args[${i}] deve ser texto de até ${LIMITS_LAUNCHER.arg} caracteres`);
    promptInArgs += placeholders(a, ARG_VARS, `${at}.args[${i}]`).filter((v) => v === 'prompt').length;
  });
  if (promptVia === 'arg' && promptInArgs !== 1) fail(`${at}: com prompt_via "arg", {{prompt}} deve aparecer exatamente uma vez nos args`);
  if (promptVia === 'stdin' && promptInArgs) fail(`${at}: {{prompt}} nos args só com prompt_via "arg"`);

  const prompt = text(l.prompt, LIMITS_LAUNCHER.prompt, `${at}.prompt`);
  const promptVars = placeholders(prompt, PROMPT_VARS, `${at}.prompt`);
  if (!promptVars.includes('agent_name') || !promptVars.includes('message_id')) {
    fail(`${at}.prompt deve citar {{agent_name}} e {{message_id}} (o agente precisa saber o nome que vai registrar e qual mensagem é a tarefa)`);
  }

  const cwd = fields.cwd(l.cwd, `${at}.cwd`);
  const env = fields.env(l.env, `${at}.env`);

  const callers = callerList(l.allowed_callers, `${at}.allowed_callers`);

  let callerKeys = null; // hash → { label, callers }; null = launcher sem exigência de chave
  if (l.caller_keys !== undefined) {
    const ck = l.caller_keys;
    const n = isObj(ck) ? Object.keys(ck).length : 0;
    if (!n || n > LIMITS_LAUNCHER.callerKeys) fail(`${at}.caller_keys deve ser objeto com de 1 a ${LIMITS_LAUNCHER.callerKeys} chaves { "rótulo": "sha256:…" } (gere com --new-caller-key)`);
    callerKeys = new Map();
    for (const [label, v] of Object.entries(ck)) {
      if (!CALLER_KEY_LABEL_RE.test(label)) fail(`${at}.caller_keys: rótulo inválido (use ${CALLER_KEY_LABEL_RE}; nunca cole a chave aqui)`);
      const where = `${at}.caller_keys.${label}`;
      // "rótulo": "sha256:…" ou "rótulo": { "hash": "sha256:…", "callers": [...] } (a chave só vale para esses)
      const entry = typeof v === 'string' ? { hash: v } : isObj(v) ? v : null;
      if (!entry) fail(`${where} deve ser "sha256:…" ou { "hash": "sha256:…", "callers": [...] }`);
      for (const k of Object.keys(entry)) if (!CALLER_KEY_ENTRY_KEYS.has(k)) fail(`${where}.${k}: chave desconhecida`);
      if (typeof entry.hash !== 'string' || !CALLER_KEY_HASH_RE.test(entry.hash)) {
        fail(`${where} deve ser "sha256:" + 64 dígitos hex (o hash que --new-caller-key imprime, nunca a chave)`);
      }
      const hash = entry.hash.toLowerCase();
      if (callerKeys.has(hash)) fail(`${at}.caller_keys: '${label}' repete o hash de '${callerKeys.get(hash).label}'`);
      const keyCallers = entry.callers === undefined ? null : Object.freeze([...callerList(entry.callers, `${where}.callers`)]);
      callerKeys.set(hash, Object.freeze({ label, callers: keyCallers }));
    }
  }

  return Object.freeze({
    name,
    provider,
    command,
    args: Object.freeze([...args]),
    cwd,
    env: Object.freeze({ ...env }),
    prompt,
    promptVia,
    timeoutS: int(l.timeout_s ?? 900, LIMITS_LAUNCHER.timeoutS, `${at}.timeout_s`),
    maxConcurrent: int(l.max_concurrent ?? 1, LIMITS_LAUNCHER.maxConcurrent, `${at}.max_concurrent`),
    maxPerDay: int(l.max_per_day ?? 20, LIMITS_LAUNCHER.maxPerDay, `${at}.max_per_day`),
    allowedCallers: Object.freeze([...callers]),
    callerCooldownS: int(l.caller_cooldown_s ?? 0, LIMITS_LAUNCHER.cooldownS, `${at}.caller_cooldown_s`),
    callerKeys,
  });
}

/** Valida o objeto já parseado (exportado para os testes e para o --print-config conferir o exemplo). */
export function validateLaunchers(cfg) {
  if (!isObj(cfg)) fail('o topo deve ser um objeto');
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) fail(`${k}: chave desconhecida no topo`);
  if (!isObj(cfg.launchers)) fail('falta o objeto "launchers"');
  const names = Object.keys(cfg.launchers);
  if (names.length > LIMITS_LAUNCHER.launchers) fail(`no máximo ${LIMITS_LAUNCHER.launchers} launchers`);
  const launchers = new Map(names.map((n) => [n, validateLauncher(n, cfg.launchers[n])]));
  return {
    globalMaxConcurrent: cfg.global_max_concurrent === undefined ? null : int(cfg.global_max_concurrent, LIMITS_LAUNCHER.maxConcurrent, 'global_max_concurrent'),
    globalMaxPerDay: cfg.global_max_per_day === undefined ? null : int(cfg.global_max_per_day, LIMITS_LAUNCHER.maxPerDay, 'global_max_per_day'),
    launchers,
  };
}

/**
 * Lê e valida o launchers.json da pasta do banco. Sem arquivo = nenhum launcher (start_agent recusa).
 * Em POSIX, recusa arquivo gravável por grupo/outros: quem escreve nele decide o que roda.
 */
export function loadLaunchers(dbPath) {
  const file = launchersPath(dbPath);
  const read = readConfigFile(file, fail);
  if (!read) return { file, globalMaxConcurrent: null, globalMaxPerDay: null, launchers: new Map() };
  return { file, ...validateLaunchers(read.cfg) };
}

/** Launcher pelo nome, já validado. Lança `unknown_launcher` listando os que existem. */
export function getLauncher(dbPath, name, cfg = loadLaunchers(dbPath)) {
  const { launchers } = cfg;
  const l = launchers.get(name);
  if (!l) {
    const known = [...launchers.keys()];
    throw new BusError(
      known.length ? `Launcher '${name}' não existe. Disponíveis: ${known.join(', ')}.` : `Nenhum launcher configurado (crie ${LAUNCHERS_FILE} ao lado do banco; veja --print-config).`,
      'unknown_launcher',
      { launchers: known },
    );
  }
  return l;
}

/** Troca os `{{x}}` pelos valores dados (todos já validados como permitidos). */
export function renderTemplate(str, vars) {
  return str.replace(/\{\{\s*([^}]*?)\s*\}\}/g, (_, k) => {
    if (!(k in vars)) throw new Error(`placeholder {{${k}}} sem valor`);
    return String(vars[k]);
  });
}

/**
 * Comando pronto para o runner: { command, args, cwd, env, stdin }. `vars` traz agent_name, message_id,
 * caller e (se usado) mcp_config; caller só pode ir no prompt. O prompt é o modelo do launcher: nunca contém a tarefa.
 */
export function buildCommand(launcher, vars) {
  const prompt = renderTemplate(launcher.prompt, vars);
  const all = { ...vars, prompt };
  return {
    command: launcher.command,
    args: launcher.args.map((a) => renderTemplate(a, all)),
    cwd: launcher.cwd,
    env: { ...launcher.env },
    stdin: launcher.promptVia === 'stdin' ? prompt : null,
  };
}

/** O CLI do launcher transmite passos ao vivo (`--output-format stream-json`)? Sem isso, o log só enche no fim. */
export const streamsOutput = (launcher) => launcher.args.some((a, i) => a === '--output-format=stream-json' || (a === 'stream-json' && launcher.args[i - 1] === '--output-format'));

/**
 * Modelo fixado nos args do launcher (`--model X`, `--model=X`, ou `-m X` no gemini-cli), para exibir quando o CLI não o informa no log.
 * Para no `--`, ignora placeholders `{{...}}` e flags `-...`, e fica com a última ocorrência (semântica de pflag/commander).
 */
export function configuredModel(launcher) {
  let found = null;
  const { args, provider } = launcher;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.startsWith('--model=')) {
      const v = a.slice(8);
      if (v && !v.includes('{{')) found = v;
    } else if (a === '--model' || (a === '-m' && provider === 'gemini-cli')) {
      const v = args[i + 1];
      if (typeof v === 'string' && v && !v.startsWith('-') && !v.includes('{{')) {
        found = v;
        i++;
      }
    }
  }
  return found;
}

/** O launcher usa arquivo de MCP do run? (se não, o runner nem cria o arquivo) */
export const usesMcpConfig = (launcher) => launcher.args.some((a) => /\{\{\s*mcp_config\s*\}\}/.test(a));
