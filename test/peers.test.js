// Testes de peers.json: validação, hashes, cache por mtime, Bearer em tempo constante e prefixo local.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PEER_KEY_MIN_CHARS,
  authenticateBearerHeader,
  createPeersLoader,
  hashPeerKey,
  loadPeers,
  newPeerKey,
  peersPath,
  resolveLocalPrefix,
  validatePeers,
} from '../src/peers.js';
import { tempDir } from './helpers.js';

test('newPeerKey gera chave >= 32 chars e hashPeerKey normaliza sha256', () => {
  const k1 = newPeerKey();
  const k2 = newPeerKey();
  assert.ok(k1.length >= PEER_KEY_MIN_CHARS);
  assert.notEqual(k1, k2);
  assert.match(hashPeerKey(k1), /^sha256:[0-9a-f]{64}$/);
});

test('validatePeers aceita string curta ou objeto completo e rejeita inválidos', () => {
  const kAna = newPeerKey();
  const kCloud = newPeerKey();
  const cfg = validatePeers({
    local_prefix: 'dono',
    peers: {
      ana: hashPeerKey(kAna).toUpperCase(),
      'dono-cloud': {
        hash: hashPeerKey(kCloud),
        prefix: 'dono',
        allow_start_agent: true,
      },
    },
  });
  assert.equal(cfg.localPrefix, 'dono');
  assert.equal(cfg.peers.get('ana').prefix, 'ana');
  assert.equal(cfg.peers.get('ana').allowStartAgent, false);
  assert.equal(cfg.peers.get('dono-cloud').prefix, 'dono');
  assert.equal(cfg.peers.get('dono-cloud').allowStartAgent, true);

  // erros esperados
  for (const bad of [
    null,
    { extra: 1, peers: {} },
    { local_prefix: 'human', peers: {} },
    { local_prefix: 'Maiusculo', peers: {} },
    { peers: { human: hashPeerKey(kAna) } },
    { peers: { local: hashPeerKey(kAna) } },
    { peers: { ana: kAna } }, // chave em claro no lugar do hash
    { peers: { ana: hashPeerKey(kAna), bob: hashPeerKey(kAna) } }, // hash repetido
    { peers: { ana: { hash: hashPeerKey(kAna), allow_start_agent: 'sim' } } },
    { peers: { ana: { hash: hashPeerKey(kAna), prefix: 'broker' } } },
  ]) {
    assert.throws(() => validatePeers(bad), { code: 'invalid_peers' });
  }
});

test('authenticateBearerHeader autentica chave certa e rejeita curtas, erradas ou sem Bearer', () => {
  const kAna = newPeerKey();
  const kBob = newPeerKey();
  const cfg = validatePeers({
    peers: {
      ana: hashPeerKey(kAna),
      bob: { hash: hashPeerKey(kBob), prefix: 'bobby' },
    },
  });
  assert.equal(authenticateBearerHeader(cfg, `Bearer ${kAna}`)?.id, 'ana');
  assert.equal(authenticateBearerHeader(cfg, `bearer   ${kBob}  `)?.prefix, 'bobby');
  assert.equal(authenticateBearerHeader(cfg, `Bearer ${newPeerKey()}`), null);
  assert.equal(authenticateBearerHeader(cfg, 'Bearer curta'), null);
  assert.equal(authenticateBearerHeader(cfg, kAna), null);
  assert.equal(authenticateBearerHeader(cfg, ''), null);
});

test('createPeersLoader recarrega ao editar/remover peers.json e resolveLocalPrefix respeita precedência', (t) => {
  const { dir, cleanup } = tempDir();
  t.after(cleanup);
  const dbPath = path.join(dir, 'bus.db');
  const file = peersPath(dbPath);
  const loader = createPeersLoader(dbPath);

  assert.equal(loader().exists, false);
  const k1 = newPeerKey();
  fs.writeFileSync(file, `\uFEFF${JSON.stringify({ local_prefix: 'dono', peers: { p1: hashPeerKey(k1) } })}`);
  const first = loader();
  assert.equal(first.exists, true);
  assert.equal(authenticateBearerHeader(first, `Bearer ${k1}`)?.id, 'p1');
  assert.equal(resolveLocalPrefix(dbPath, { env: {} }), 'dono');
  assert.equal(resolveLocalPrefix(dbPath, { env: { AGENT_BUS_PREFIX: 'override' } }), 'override');

  // revoga p1 e adiciona p2 (força mtime diferente)
  const k2 = newPeerKey();
  fs.writeFileSync(file, JSON.stringify({ peers: { p2: hashPeerKey(k2) } }, null, 2));
  const future = new Date(Date.now() + 2_000);
  fs.utimesSync(file, future, future);
  const second = loader();
  assert.equal(authenticateBearerHeader(second, `Bearer ${k1}`), null, 'chave revogada não autentica mais');
  assert.equal(authenticateBearerHeader(second, `Bearer ${k2}`)?.id, 'p2');
});
