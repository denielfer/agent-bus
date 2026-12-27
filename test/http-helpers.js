// Cliente MCP por HTTP e servidor --http em processo, para os testes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { AgentBusDB } from '../src/db.js';
import { hashPeerKey, newPeerKey, peersPath } from '../src/peers.js';
import { createMcpHttpServer } from '../src/transport-http.js';
import { tempDir } from './helpers.js';

/** Cliente MCP Streamable HTTP mínimo (suporta respostas JSON e SSE event: message). */
export class HttpMcpClient {
  constructor(mcpUrl, token) {
    this.mcpUrl = mcpUrl;
    this.token = token;
    this.sessionId = null;
    this.nextId = 1;
    this.notifications = [];
  }

  async post(payload, { accept = 'application/json, text/event-stream', rawSessionId } = {}) {
    const sid = rawSessionId !== undefined ? rawSessionId : this.sessionId;
    const res = await fetch(this.mcpUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Accept: accept,
        ...(sid ? { 'Mcp-Session-Id': sid } : {}),
      },
      body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    const newSid = res.headers.get('mcp-session-id');
    if (newSid && rawSessionId === undefined) this.sessionId = newSid;
    const ct = res.headers.get('content-type') ?? '';
    if (ct.includes('text/event-stream')) {
      const text = await res.text();
      let finalMsg = null;
      for (const block of text.split('\n\n')) {
        const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
        if (!dataLine) continue;
        const msg = JSON.parse(dataLine.slice(6));
        if (msg.method) this.notifications.push(msg);
        else finalMsg = msg;
      }
      return { status: res.status, headers: res.headers, json: finalMsg, sse: true };
    }
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null, sse: false };
  }

  async init(protocolVersion = '2025-11-25') {
    const r = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: { protocolVersion, capabilities: {}, clientInfo: { name: 'http-test', version: '0' } },
    });
    assert.equal(r.status, 200);
    const notif = await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notif.status, 202);
    return r.json;
  }

  async call(name, args = {}, { meta } = {}) {
    const id = this.nextId++;
    const r = await this.post({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
    });
    assert.equal(r.status, 200, `esperava 200 em ${name}, veio ${r.status}: ${JSON.stringify(r.json)}`);
    const text = r.json?.result?.content?.[0]?.text ?? '';
    return {
      isError: Boolean(r.json?.result?.isError),
      data: text ? JSON.parse(text) : null,
      sse: r.sse,
      rpcError: r.json?.error,
    };
  }

  async deleteSession() {
    return fetch(this.mcpUrl, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      },
    });
  }
}

export async function setupServer(t, extraOpts = {}) {
  const { dir, cleanup } = tempDir();
  const dbPath = path.join(dir, 'bus.db');
  const kAna = newPeerKey();
  const kJoao = newPeerKey();
  const kCloud = newPeerKey();
  const writePeers = (obj) => {
    fs.writeFileSync(peersPath(dbPath), JSON.stringify(obj, null, 2));
    const fut = new Date(Date.now() + 2_000);
    fs.utimesSync(peersPath(dbPath), fut, fut);
  };
  writePeers({
    local_prefix: 'dono',
    peers: {
      ana: hashPeerKey(kAna),
      joao: hashPeerKey(kJoao),
      'dono-cloud': { hash: hashPeerKey(kCloud), prefix: 'dono', allow_start_agent: false },
    },
  });
  const db = new AgentBusDB({ path: dbPath });
  const srv = await createMcpHttpServer({
    db,
    port: 0,
    host: '127.0.0.1',
    pollMs: 15,
    watchPollMs: 30,
    progressIntervalMs: 80,
    sseUpgradeAfterMs: 60,
    heartbeatIntervalMs: 50,
    ...extraOpts,
  });
  t.after(async () => {
    await srv.close();
    db.close();
    cleanup();
  });
  return { dir, dbPath, db, srv, kAna, kJoao, kCloud, writePeers };
}
