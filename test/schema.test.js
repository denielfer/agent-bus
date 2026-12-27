// Schemas planos que o Gemini aceita.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INSTRUCTIONS, TOOL_DEFINITIONS } from '../src/tools.js';

const ALLOWED_KEYS = new Set(['type', 'properties', 'required', 'enum', 'description', 'items']);
const ALLOWED_TYPES = new Set(['object', 'string', 'integer', 'number', 'boolean', 'array']);

function walk(schema, where) {
  assert.equal(typeof schema, 'object', `${where}: schema deve ser objeto`);
  for (const key of Object.keys(schema)) {
    assert.ok(ALLOWED_KEYS.has(key), `${where}: chave proibida '${key}'`);
  }
  assert.equal(typeof schema.type, 'string', `${where}: 'type' deve ser string (sem lista de tipos)`);
  assert.ok(ALLOWED_TYPES.has(schema.type), `${where}: tipo '${schema.type}'`);
  if (schema.enum) assert.ok(Array.isArray(schema.enum) && schema.enum.every((v) => typeof v === 'string'), `${where}: enum de strings`);
  if (schema.type === 'object') {
    assert.equal(typeof schema.properties, 'object', `${where}: object precisa de properties`);
    for (const [name, sub] of Object.entries(schema.properties)) walk(sub, `${where}.${name}`);
    for (const r of schema.required ?? []) assert.ok(r in schema.properties, `${where}: required '${r}' sem propriedade`);
  }
  if (schema.type === 'array') walk(schema.items, `${where}[]`);
}

test('exatamente as 6 tools (5 da v1 + start_agent)', () => {
  assert.deepEqual(
    TOOL_DEFINITIONS.map((t) => t.name),
    ['register_agent', 'list_agents', 'send_message', 'read_inbox', 'get_thread', 'start_agent'],
  );
});

test('schemas são planos (sem anyOf/oneOf/$ref/$schema/outputSchema/tipos em lista)', () => {
  for (const tool of TOOL_DEFINITIONS) {
    assert.deepEqual(Object.keys(tool).sort(), ['description', 'inputSchema', 'name'], `${tool.name}: só name/description/inputSchema`);
    assert.equal(tool.inputSchema.type, 'object');
    walk(tool.inputSchema, tool.name);
    const text = JSON.stringify(tool);
    for (const banned of ['anyOf', 'oneOf', 'allOf', '$ref', '$schema', 'outputSchema', 'additionalProperties', 'format']) {
      assert.ok(!text.includes(`"${banned}"`), `${tool.name}: contém ${banned}`);
    }
  }
});

test('identidade é obrigatória no schema de send_message e read_inbox', () => {
  const byName = Object.fromEntries(TOOL_DEFINITIONS.map((t) => [t.name, t]));
  assert.ok(byName.send_message.inputSchema.required.includes('from'));
  assert.ok(byName.read_inbox.inputSchema.required.includes('agent_name'));
});

test('custo fixo por sessão: instruções e definições das tools dentro do teto', () => {
  // vão para o contexto de toda sessão; se precisar crescer, suba o teto de propósito
  assert.ok(INSTRUCTIONS.length <= 2_000, `instruções: ${INSTRUCTIONS.length}`);
  const defs = JSON.stringify(TOOL_DEFINITIONS).length;
  assert.ok(defs <= 6_200, `definições: ${defs}`);
});
