/**
 * OpenAI strict structured output: every schema the studio sends passes assertStrictSchema
 * (so OpenAI never refuses one with a 400), the OpenAI providers check before sending, and a
 * permanent (400) error skips the fallback on the same provider.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FieldKind, FieldUsage } from '../src/fields.ts';
import { StageCache } from '../studio/server/pipeline/cache.ts';
import { ConfigStore } from '../studio/server/pipeline/config.ts';
import { Ledger } from '../studio/server/pipeline/ledger.ts';
import { STAGES } from '../studio/server/pipeline/plugin.ts';
import type { FakeProvider } from '../studio/server/pipeline/providers/fake.ts';
import { OpenAiAgentProvider, type ResponsesClient } from '../studio/server/pipeline/providers/openai-agent.ts';
import { OpenAiTextProvider } from '../studio/server/pipeline/providers/openai-text.ts';
import { assertStrictSchema, strictSchemaProblems } from '../studio/server/pipeline/providers/strict-schema.ts';
import { createRegistry } from '../studio/server/pipeline/registry.ts';
import { ROUTER_SCHEMA } from '../studio/server/pipeline/router.ts';
import { PipelineRuntime } from '../studio/server/pipeline/runtime.ts';
import { CARD_READ_SCHEMA } from '../studio/server/pipeline/stages/card-read.ts';
import { deckEditSchema } from '../studio/server/pipeline/stages/deck-edit.ts';
import { GAME_SETUP_SCHEMA } from '../studio/server/pipeline/stages/game-setup.ts';
import { IMAGE_PROMPT_SCHEMA } from '../studio/server/pipeline/stages/image-prompt.ts';
import { QUALITY_GATE_SCHEMA } from '../studio/server/pipeline/stages/quality-gate.ts';
import { TEMPLATE_AGENT_SCHEMA } from '../studio/server/pipeline/stages/template-agent.ts';
import { ProviderError, type JsonSchema, type StepConfig, type TextCall } from '../studio/server/pipeline/types.ts';

const ROOT = resolve(import.meta.dirname, '..');

/** A deck-edit schema with a field of every kind (and a preset with values). */
function fullDeckEditSchema(): JsonSchema {
  const kinds: FieldKind[] = ['text', 'markup', 'image', 'icon', 'value', 'list', 'flag', 'path', 'preset'];
  const fields = new Map<string, FieldUsage>(kinds.map((k) => [`f_${k}`, { kinds: new Set([k]), required: k === 'text' }]));
  fields.set('mixed', { kinds: new Set(['icon', 'markup']), required: false });
  return deckEditSchema(fields, { f_preset: { red: { c: '#f00' }, blue: { c: '#00f' } } });
}

/** Every structured output schema the studio defines. */
const SCHEMAS: JsonSchema[] = [CARD_READ_SCHEMA, ROUTER_SCHEMA, fullDeckEditSchema(), deckEditSchema(new Map(), {}), GAME_SETUP_SCHEMA, IMAGE_PROMPT_SCHEMA, TEMPLATE_AGENT_SCHEMA, QUALITY_GATE_SCHEMA];

/** Schema names declared in the studio's sources (`*_SCHEMA_NAME = '...'` and `name: '...', schema: {`). */
function declaredSchemaNames(): Set<string> {
  const names = new Set<string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.name.endsWith('.ts')) {
        const src = readFileSync(path, 'utf8');
        for (const m of src.matchAll(/_SCHEMA_NAME = '([^']+)'/g)) names.add(m[1]!);
        for (const m of src.matchAll(/name: '([^']+)',\s*\n\s*schema: \{/g)) names.add(m[1]!);
      }
    }
  };
  walk(join(ROOT, 'studio'));
  return names;
}

describe('strict schemas of the studio', () => {
  it('covers every schema declared in the sources', () => {
    const declared = declaredSchemaNames();
    expect(declared.size).toBeGreaterThanOrEqual(6);
    const checked = new Set(SCHEMAS.map((s) => s.name));
    for (const name of declared) expect(checked, `schema "${name}" is not in SCHEMAS of this test`).toContain(name);
  });

  for (const schema of SCHEMAS) {
    it(`${schema.name} passes the OpenAI strict rules`, () => {
      expect(strictSchemaProblems(schema.schema)).toEqual([]);
      expect(() => assertStrictSchema(schema)).not.toThrow();
    });
  }

  it('card-read lists every top-level key as required (zones included)', () => {
    const s = CARD_READ_SCHEMA.schema as { required: string[]; properties: Record<string, unknown> };
    expect([...s.required].sort()).toEqual(Object.keys(s.properties).sort());
    expect(s.required).toContain('zones');
  });
});

describe('assertStrictSchema', () => {
  const card = CARD_READ_SCHEMA.schema as { required: string[] };

  it('names the path of a missing required key (the live 2026-12-04 failure)', () => {
    const broken: JsonSchema = { name: 'card-read', schema: { ...CARD_READ_SCHEMA.schema, required: card.required.filter((k) => k !== 'zones') } };
    expect(strictSchemaProblems(broken.schema)).toEqual(["(root): required misses 'zones'"]);
    let err: unknown;
    try {
      assertStrictSchema(broken, 'openai-text');
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ provider: 'openai-text', permanent: true });
    expect((err as Error).message).toMatch(/schema "card-read" is not valid for OpenAI strict mode: \(root\): required misses 'zones'/);
  });

  it('checks nested objects, nullable objects, items and anyOf; refuses unsupported keywords', () => {
    const problems = strictSchemaProblems({
      type: 'object',
      additionalProperties: false,
      required: ['a', 'b', 'c', 'd', 'ghost'],
      properties: {
        a: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
        b: { type: ['object', 'null'], additionalProperties: false, properties: { y: { type: 'number' } }, required: [] },
        c: { type: 'array', items: { type: 'string', minLength: 1 } },
        d: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: false, properties: { z: { type: 'string' } } }] },
      },
    });
    expect(problems).toEqual([
      "(root): required lists unknown 'ghost'",
      '(root).properties.a: additionalProperties must be false',
      "(root).properties.b: required misses 'y'",
      '(root).properties.c.items: keyword "minLength" is not supported in strict mode',
      '(root).properties.d.anyOf[1]: required must be an array of every property key',
    ]);
    expect(strictSchemaProblems({ anyOf: [{ type: 'object', additionalProperties: false, properties: {}, required: [] }] })).toContain('(root): must be an object schema, not anyOf');
  });

  it('limits nesting to 10 levels of objects', () => {
    let node: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 11; i++) node = { type: 'object', additionalProperties: false, required: ['n'], properties: { n: node } };
    expect(strictSchemaProblems(node).join('\n')).toMatch(/nested deeper than 10 levels/);
  });
});

describe('OpenAI providers check the schema before sending', () => {
  const bad: JsonSchema = { name: 'bad', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } };

  it('openai-text refuses a bad schema without a request; a 400 is permanent, a 429 is not', async () => {
    let requests = 0;
    let status = 400;
    const fetchFn = (async () => {
      requests++;
      const body = { error: { message: "Invalid schema for response_format 'x'", type: 'invalid_request_error', param: 'text.format.schema', code: 'invalid_json_schema' } };
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'retry-after-ms': '1' } });
    }) as typeof fetch;
    const p = new OpenAiTextProvider({ name: 'openai-text', timeoutMs: 5000, env: { OPENAI_API_KEY: 'sk-test' }, fetch: fetchFn, baseURL: 'http://mock.invalid/v1' });
    const req = { system: 's', messages: [{ role: 'user' as const, content: 'x' }], model: 'm' };

    await expect(p.complete({ ...req, schema: bad })).rejects.toMatchObject({ name: 'ProviderError', permanent: true, message: expect.stringMatching(/\(root\): additionalProperties must be false/) });
    expect(requests).toBe(0);

    await expect(p.complete({ ...req, schema: TEMPLATE_AGENT_SCHEMA })).rejects.toMatchObject({ permanent: true, message: expect.stringMatching(/400/) });
    expect(requests).toBe(1);

    status = 429;
    requests = 0;
    await expect(p.complete({ ...req, schema: TEMPLATE_AGENT_SCHEMA })).rejects.toMatchObject({ permanent: false, message: expect.stringMatching(/429/) });
    expect(requests).toBeGreaterThanOrEqual(1);
  });

  it('openai-agent refuses a bad schema before its first turn', async () => {
    let turns = 0;
    const client: ResponsesClient = {
      responses: {
        async create() {
          turns++;
          return { output: [], output_text: '{}' };
        },
      },
    };
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    await expect(p.run({ task: 't', workdir: '/tmp', tools: [], model: 'm', schema: bad })).rejects.toMatchObject({ name: 'ProviderError', provider: 'openai-agent', permanent: true });
    expect(turns).toBe(0);
  });
});

describe('fallback after a permanent error', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cf-strict-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function runtimeWith(providers: Record<string, string>): PipelineRuntime {
    const lines = Object.entries(providers).map(([name, options]) => `  ${name}: { type: fake, billing: free, options: ${options} }`);
    writeFileSync(join(dir, 'pipeline.yaml'), `providers:\n${lines.join('\n')}\n`);
    const registry = createRegistry({ env: {}, tmpRoot: join(dir, 'tmp') }, STAGES);
    const config = new ConfigStore({ studioDir: dir, knownStages: registry.stageIds(), knownProviderTypes: registry.providerTypes() });
    return new PipelineRuntime({ config, registry, ledger: new Ledger(dir), cache: new StageCache(dir) });
  }

  const call: TextCall = { system: 's', messages: [{ role: 'user', content: 'x' }], schema: TEMPLATE_AGENT_SCHEMA };
  const fakeOf = (rt: PipelineRuntime, name: string) => rt.registry.text(name, rt.config.get().providers[name]!) as unknown as FakeProvider;
  const step = (fallback: StepConfig['fallback']): StepConfig => ({ stage: 'card-read', provider: 'primary', model: 'gpt-6.1-terra', params: {}, fallback });

  it('a 400-like error fails once: no fallback model on the same provider', async () => {
    const rt = runtimeWith({ primary: '{ fail: "OpenAI request failed: 400 Invalid schema", permanent: true }' });
    await expect(rt.complete(step({ provider: 'primary', model: 'gpt-6-luna' }), call, {})).rejects.toMatchObject({ permanent: true });
    expect(fakeOf(rt, 'primary').calls.map((c) => c.model)).toEqual(['gpt-6.1-terra']);
    expect((await rt.ledger.entries()).map((e) => e.model)).toEqual(['gpt-6.1-terra']);
  });

  it('transient errors (429, 5xx, timeouts) still fall back', async () => {
    const rt = runtimeWith({ primary: '{ fail: "OpenAI request failed: 429 Rate limit" }' });
    await expect(rt.complete(step({ provider: 'primary', model: 'gpt-6-luna' }), call, {})).rejects.toMatchObject({ permanent: false });
    expect(fakeOf(rt, 'primary').calls.map((c) => c.model)).toEqual(['gpt-6.1-terra', 'gpt-6-luna']);
  });

  it('a permanent error still falls back to another provider', async () => {
    const rt = runtimeWith({ primary: '{ fail: "400", permanent: true }', other: '{ responses: { template-agent: { summary: "ok", warnings: [] } } }' });
    const out = await rt.complete(step({ provider: 'other', model: 'm2' }), call, {});
    expect(out).toMatchObject({ provider: 'other', data: { summary: 'ok', warnings: [] } });
  });
});
