// Regras dos campos que decidem o que roda: comando, pasta, ambiente e quem pode pedir. Valem igual no
// launchers.json e no worker.json; cada arquivo dá a própria função de erro.
import fs from 'node:fs';
import path from 'node:path';
import { NAME_RE, PROVIDERS } from './db.js';

export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const LIMITS_LAUNCHER = {
  timeoutS: [10, 14_400], // até 4 h
  maxConcurrent: [1, 16],
  maxPerDay: [1, 1_000],
  cooldownS: [0, 86_400],
  args: 64,
  arg: 4_096,
  prompt: 8_192,
  env: 32,
  envValue: 4_096,
  callers: 64,
  callerKeys: 16,
  launchers: 32,
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Item de allowed_callers: nome de agente ou "@provedor". */
export const isCallerEntry = (c) => typeof c === 'string' && (c.startsWith('@') ? PROVIDERS.includes(c.slice(1)) : NAME_RE.test(c) && c !== 'human');

/** Validadores que chamam `fail(mensagem)` (que lança) e devolvem o valor conferido. */
export function createFieldValidators(fail) {
  function int(v, [min, max], where) {
    if (!Number.isSafeInteger(v) || v < min || v > max) fail(`${where} deve ser inteiro de ${min} a ${max}`);
    return v;
  }

  function text(v, max, where) {
    if (typeof v !== 'string' || !v) fail(`${where} deve ser texto não vazio`);
    if (v.length > max) fail(`${where} passa de ${max} caracteres`);
    if (v.includes('\0')) fail(`${where} contém NUL`);
    return v;
  }

  function checkCommand(v, at) {
    const command = text(v, LIMITS_LAUNCHER.arg, at);
    if (!path.isAbsolute(command)) fail(`${at} deve ser caminho absoluto (apps não herdam o PATH; e nada passa por shell)`);
    // .cmd/.bat precisam do cmd.exe, e o runner não usa shell: o Node recusa (EINVAL) só na hora do run
    if (process.platform === 'win32') {
      // o Windows ignora pontos e espaços no fim do nome ("a.cmd." é a.cmd)
      if (/\.(cmd|bat)[.\s]*$/i.test(command)) {
        fail(`${at}: .cmd/.bat precisam de shell, que o runner não usa; aponte para o executável nativo (ex.: claude.exe)`);
      }
      // ':' depois da letra do drive = fluxo alternativo (a.exe:x): nunca é um executável comum. Prefixos
      // \\?\ e \\.\ (caminho longo/de dispositivo) são válidos e saem antes da conferência.
      const plain = command.replace(/^\\\\[?.]\\/, '');
      if (plain.slice(2).includes(':')) fail(`${at}: ':' só pode vir logo depois da letra do drive (a.exe:x seria um fluxo alternativo do arquivo)`);
    }
    return command;
  }

  function checkCwd(v, at) {
    const cwd = text(v, LIMITS_LAUNCHER.arg, at);
    if (!path.isAbsolute(cwd)) fail(`${at} deve ser caminho absoluto`);
    let st;
    try {
      st = fs.statSync(cwd);
    } catch {
      fail(`${at} não existe: ${cwd}`);
    }
    if (!st.isDirectory()) fail(`${at} não é pasta: ${cwd}`);
    return cwd;
  }

  function checkEnv(raw, at) {
    const env = raw ?? {};
    if (!isObj(env) || Object.keys(env).length > LIMITS_LAUNCHER.env) fail(`${at} deve ser objeto com até ${LIMITS_LAUNCHER.env} variáveis`);
    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME_RE.test(k)) fail(`${at}: nome de variável inválido '${k}'`);
      if (/^AGENT_BUS_/i.test(k)) fail(`${at}.${k}: variáveis AGENT_BUS_* são do broker, não do launcher`);
      if (typeof v !== 'string' || v.length > LIMITS_LAUNCHER.envValue || v.includes('\0')) fail(`${at}.${k} deve ser texto de até ${LIMITS_LAUNCHER.envValue} caracteres`);
    }
    return env;
  }

  /** Lista de chamadores (allowed_callers e callers de uma chave). */
  function callerList(callers, where) {
    if (!Array.isArray(callers) || !callers.length || callers.length > LIMITS_LAUNCHER.callers) {
      fail(`${where} deve listar de 1 a ${LIMITS_LAUNCHER.callers} nomes ou "@provedor"`);
    }
    for (const c of callers) if (!isCallerEntry(c)) fail(`${where}: '${c}' não é nome de agente nem "@provedor" válido`);
    return callers;
  }

  return { int, text, command: checkCommand, cwd: checkCwd, env: checkEnv, callerList };
}
