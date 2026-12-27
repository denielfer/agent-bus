// Hub de teste para o worker remoto: --http real em processo, com um agente que pede os runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentBusDB } from '../src/db.js';
import { hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { BusSession } from '../src/tools.js';
import { createMcpHttpServer } from '../src/transport-http.js';
import { tempDir } from './helpers.js';

export async function setupHub(t, { claimWaitMs = 400, heartbeatIntervalMs = 50, limits } = {}) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const keys = { oficina: newPeerKey(), estudio: newPeerKey(), ana: newPeerKey() };
  let edits = 0;
  const writePeers = (peers) => {
    fs.writeFileSync(peersPath(dbPath), JSON.stringify({ peers }));
    const when = new Date(Date.now() + ++edits * 2_000); // o cache do peers.json é por mtime
    fs.utimesSync(peersPath(dbPath), when, when);
  };
  const removePeers = () => fs.rmSync(peersPath(dbPath));
  const peers = {
    oficina: { hash: hashPeerKey(keys.oficina), allow_worker: true },
    estudio: { hash: hashPeerKey(keys.estudio), allow_worker: true },
    ana: { hash: hashPeerKey(keys.ana), allow_start_agent: true },
  };
  writePeers(peers);
  const db = new AgentBusDB({ path: dbPath });
  const srv = await createMcpHttpServer({ db, port: 0, watchPollMs: 15, claimWaitMs, limits, heartbeatIntervalMs });
  t.after(async () => {
    await srv.close();
    db.close();
    cleanup();
  });
  const baseUrl = new URL(srv.mcpUrl).origin;

  const caller = async (provider = 'claude-code', opts = {}) => {
    const session = new BusSession(db, db.registerBroker(process.pid), { pollMs: 10, spawnRunner: () => assert.fail('run remoto não sobe runner aqui'), ...opts });
    const { effective_name: name } = await session.call('register_agent', { name: provider, provider });
    return {
      name,
      start: (args = {}) => session.call('start_agent', { from: name, launcher: 'claude', task: 'liste os arquivos', worker: 'oficina', ...args }),
      send: (to) => session.call('send_message', { from: name, to, body: 'mais uma coisa' }),
      inbox: async () => (await session.call('read_inbox', { agent_name: name })).messages,
    };
  };
  return { dir, db, srv, keys, peers, writePeers, removePeers, baseUrl, caller };
}
