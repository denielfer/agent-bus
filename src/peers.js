// peers.json: chaves individuais por pessoa/cliente remoto do servidor --http.
// Fica ao lado do banco (fora de qualquer workspace); nenhuma tool lê ou escreve nele.
// No arquivo só entram hashes SHA-256 (nunca a chave em claro), como em caller_keys do launchers.json.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readConfigFile } from './config-file.js';
import { BusError } from './db.js';

export const PEERS_FILE = 'peers.json';
/** Identificador de peer e de prefixo de nome: curto para caber `<prefix>-<nome>-<rand4>` em 64 chars. */
export const PEER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,19}$/;
export const RESERVED_PEERS = new Set(['human', 'local', 'broker']);
export const PEER_KEY_HASH_RE = /^sha256:[0-9a-f]{64}$/i;
export const PEER_KEY_MIN_CHARS = 32;
export const PEER_TOKEN_ENV = 'AGENT_BUS_TOKEN';
export const LOCAL_PREFIX_ENV = 'AGENT_BUS_PREFIX';
export const LIMITS_PEERS = { peers: 128 };
/** O que lê quem tinha um pedido aberto quando a chave dele saiu do arquivo. */
export const KEY_REVOKED = 'Esta chave não vale mais: foi retirada ou trocada no servidor. Não adianta repetir a chamada; avise o usuário. As mensagens não lidas ficam na caixa, à espera de uma chave nova.';

const TOP_KEYS = new Set(['local_prefix', 'peers']);
const ENTRY_KEYS = new Set(['hash', 'prefix', 'allow_start_agent', 'allow_worker']);

export const hashPeerKey = (key) => `sha256:${createHash('sha256').update(String(key), 'utf8').digest('hex')}`;
export const newPeerKey = () => randomBytes(32).toString('base64url');

export function peersPath(dbPath) {
  return path.join(path.dirname(path.resolve(dbPath)), PEERS_FILE);
}

const fail = (msg) => {
  throw new BusError(`peers.json inválido: ${msg}`, 'invalid_peers');
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function validatePeerId(id, where = 'peer') {
  if (typeof id !== 'string' || !PEER_ID_RE.test(id)) {
    fail(`${where} '${id}' inválido (use ${PEER_ID_RE}: minúsculas, dígitos, _ e -; até 20 caracteres)`);
  }
  if (RESERVED_PEERS.has(id)) {
    fail(`${where} '${id}' é reservado (${[...RESERVED_PEERS].join(', ')})`);
  }
  return id;
}

/** Valida o objeto já parseado de peers.json. */
export function validatePeers(cfg) {
  if (!isObj(cfg)) fail('o topo deve ser um objeto');
  for (const k of Object.keys(cfg)) if (!TOP_KEYS.has(k)) fail(`${k}: chave desconhecida no topo`);

  const localPrefix = cfg.local_prefix === undefined || cfg.local_prefix === null || cfg.local_prefix === ''
    ? null
    : validatePeerId(cfg.local_prefix, 'local_prefix');

  if (!isObj(cfg.peers)) fail('falta o objeto "peers"');
  const ids = Object.keys(cfg.peers);
  if (ids.length > LIMITS_PEERS.peers) fail(`no máximo ${LIMITS_PEERS.peers} peers`);

  const peers = new Map();
  const seenHashes = new Map(); // hash → peer id
  const byHash = [];

  for (const id of ids) {
    const where = `peers.${id}`;
    validatePeerId(id, where);
    const raw = cfg.peers[id];
    const entry = typeof raw === 'string' ? { hash: raw } : isObj(raw) ? raw : null;
    if (!entry) fail(`${where} deve ser "sha256:…" ou { "hash": "sha256:…", "prefix"?: "…", "allow_start_agent"?: false }`);
    for (const k of Object.keys(entry)) if (!ENTRY_KEYS.has(k)) fail(`${where}.${k}: chave desconhecida`);

    if (typeof entry.hash !== 'string' || !PEER_KEY_HASH_RE.test(entry.hash)) {
      fail(`${where}.hash deve ser "sha256:" + 64 dígitos hex (use o hash que --new-peer-key imprime, nunca a chave)`);
    }
    const hash = entry.hash.toLowerCase();
    if (seenHashes.has(hash)) fail(`${where} repete o hash de 'peers.${seenHashes.get(hash)}'`);
    seenHashes.set(hash, id);

    const prefix = entry.prefix === undefined ? id : validatePeerId(entry.prefix, `${where}.prefix`);
    for (const k of ['allow_start_agent', 'allow_worker']) {
      if (entry[k] !== undefined && typeof entry[k] !== 'boolean') fail(`${where}.${k} deve ser boolean`);
    }
    const allowStartAgent = Boolean(entry.allow_start_agent);
    // chave de worker só acessa /api/worker/*: a dos agentes da mesma máquina é outra
    const allowWorker = Boolean(entry.allow_worker);
    if (allowStartAgent && allowWorker) fail(`${where}: allow_worker e allow_start_agent pedem chaves separadas`);
    const peer = Object.freeze({
      id,
      hash,
      hashBuf: Buffer.from(hash, 'utf8'),
      prefix,
      allowStartAgent,
      allowWorker,
    });
    peers.set(id, peer);
    byHash.push(peer);
  }

  return { localPrefix, peers, byHash: Object.freeze(byHash) };
}

/**
 * Lê e valida o peers.json da pasta do banco. Sem arquivo = { exists: false, peers: Map() }.
 * Em POSIX, recusa arquivo gravável por grupo/outros (mesma regra de launchers.json).
 */
export function loadPeers(dbPath) {
  const file = peersPath(dbPath);
  const read = readConfigFile(file, fail);
  if (!read) return { exists: false, file, localPrefix: null, peers: new Map(), byHash: [] };
  return { exists: true, file, mtimeMs: read.mtimeMs, size: read.size, ...validatePeers(read.cfg) };
}

/**
 * Leitor com cache por mtime+size: relê peers.json assim que o arquivo muda no disco,
 * permitindo adicionar ou revogar colegas sem reiniciar o servidor --http.
 */
export function createPeersLoader(dbPath) {
  const file = peersPath(dbPath);
  let cached = null;
  return () => {
    let st;
    try {
      st = fs.statSync(file);
    } catch (err) {
      if (err.code === 'ENOENT') {
        cached = null;
        return { exists: false, file, localPrefix: null, peers: new Map(), byHash: [] };
      }
      throw err;
    }
    if (cached && cached.exists && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached;
    }
    cached = loadPeers(dbPath);
    return cached;
  };
}

/**
 * Valida header `Authorization: Bearer <chave>` contra a configuração carregada, sem curto-circuito
 * na comparação dos hashes. Devolve o objeto `peer` ou `null`.
 */
export function authenticateBearerHeader(cfg, authHeader) {
  if (!cfg?.byHash?.length || typeof authHeader !== 'string') return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authHeader);
  if (!m) return null;
  const token = m[1].trim();
  if (token.length < PEER_KEY_MIN_CHARS) return null;
  const candBuf = Buffer.from(hashPeerKey(token), 'utf8');
  let matched = null;
  for (const p of cfg.byHash) {
    if (candBuf.length === p.hashBuf.length && timingSafeEqual(candBuf, p.hashBuf)) {
      matched = p;
    }
  }
  return matched;
}

/**
 * Prefixo opcional para sessões locais (stdio): AGENT_BUS_PREFIX tem precedência; senão, `local_prefix`
 * de peers.json (se existir e for válido). Erro em peers.json não derruba o stdio local (só avisa).
 */
export function resolveLocalPrefix(dbPath, { env = process.env, log = () => {} } = {}) {
  const fromEnv = env[LOCAL_PREFIX_ENV];
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') {
    const v = fromEnv.trim();
    if (PEER_ID_RE.test(v) && !RESERVED_PEERS.has(v)) return v;
    log(`${LOCAL_PREFIX_ENV}=${fromEnv} ignorado (esperado ${PEER_ID_RE}, fora de ${[...RESERVED_PEERS].join(', ')})`);
  }
  if (!dbPath || dbPath === ':memory:') return null;
  try {
    return loadPeers(dbPath).localPrefix;
  } catch (err) {
    log(`peers.json ignorado no stdio (${err.message})`);
    return null;
  }
}
