// Utilitários de teste: banco temporário, sessão em processo e cliente MCP por processo filho.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AgentBusDB } from '../src/db.js';
import { expireTx } from '../src/retention.js';
import { BusSession } from '../src/tools.js';

// com o umask 002, padrão em várias distribuições Linux, peers.json e launchers.json nasceriam graváveis pelo grupo, e o bus os recusa
process.umask(0o022);

export const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));

/** `node --import` que troca o spawn do cli.js por um falso (ver no-spawn.mjs): passe antes de CLI. */
export const NO_SPAWN = ['--import', new URL('./no-spawn.mjs', import.meta.url).href];

// Os testes não herdam a identidade de quem os roda: uma chave de chamador, um token de run ou a marca de
// run no ambiente da máquina mudariam o resultado (as sessões em processo e os filhos leem process.env).
for (const k of ['AGENT_BUS_CALLER_KEY', 'AGENT_BUS_RUN_TOKEN', 'AGENT_BUS_IN_RUN']) delete process.env[k];

/** Pasta temporária. Quem abrir conexões deve fechá-las antes de `cleanup()` (Windows trava arquivo aberto). */
export function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bus-test-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) };
}

/** Relógio controlável, compartilhado entre "processos" simulados. */
export function makeClock(start = 1_800_000_000_000) {
  const clock = { t: start, now: () => clock.t, advance: (ms) => (clock.t += ms) };
  return clock;
}

/** Apaga tudo o que venceu, sem esperar o temporizador. */
export async function expireAll(db) {
  while (await db.withTransactionAsync(() => expireTx(db, { gapMs: 0 })));
}

/** Simula um processo broker: conexão própria + broker próprio + sessão. */
export function makeBroker(dbPath, clock, { pid = process.pid } = {}) {
  const db = new AgentBusDB({ path: dbPath, now: clock.now });
  const broker = db.registerBroker(pid);
  const session = new BusSession(db, broker, { pollMs: 10, progressIntervalMs: 40 });
  return { db, broker, session, heartbeat: () => session.heartbeat() };
}

/** Resultado de tool: separa isError e faz parse do JSON do conteúdo. */
export function parseToolResult(result) {
  const text = result.content?.[0]?.text ?? '';
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { isError: Boolean(result.isError), data };
}

export class StdioClient {
  constructor(dbPath, { env = {} } = {}) {
    this.proc = spawn(process.execPath, [CLI, '--db', dbPath], {
      env: { ...process.env, AGENT_BUS_POLL_MS: '20', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.pid = this.proc.pid;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.stray = [];
    this.stderr = '';
    this.proc.stderr.on('data', (d) => (this.stderr += d));
    this.exited = new Promise((resolve) => this.proc.on('exit', (code, signal) => resolve({ code, signal })));
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id) && !msg.method) {
        this.pending.get(msg.id).resolve(msg);
        this.pending.delete(msg.id);
      } else if (msg.method) {
        this.notifications.push(msg);
      } else {
        this.stray.push(msg);
      }
    });
  }

  sendRaw(text) {
    this.proc.stdin.write(`${text}\n`);
  }

  request(method, params, { id = this.nextId++, timeoutMs = 15_000 } = {}) {
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout esperando resposta de ${method} (id ${id}). stderr:\n${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, {
        timer,
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
    });
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) })}\n`);
    return promise;
  }

  /** Esquece uma request (ex.: cancelada) e desarma o timer, para não segurar o processo de teste. */
  forget(id) {
    clearTimeout(this.pending.get(id)?.timer);
    this.pending.delete(id);
  }

  notify(method, params) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`);
  }

  async init(protocolVersion = '2025-11-25') {
    const res = await this.request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    this.notify('notifications/initialized');
    return res;
  }

  async call(name, args, { id, meta, timeoutMs } = {}) {
    const res = await this.request('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }, { id, timeoutMs });
    if (res.error) throw new Error(`erro JSON-RPC: ${JSON.stringify(res.error)}`);
    return parseToolResult(res.result);
  }

  async close() {
    this.proc.stdin.end();
    return this.exited;
  }

  async kill() {
    this.proc.kill('SIGKILL');
    return this.exited;
  }
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** Espera a condição, com prazo: um laço sem fim travaria a suíte em vez de falhar. */
export async function until(cond) {
  for (let i = 0; i < 1_000 && !cond(); i++) await delay(5);
  assert.ok(cond(), 'a condição esperada não chegou');
}
