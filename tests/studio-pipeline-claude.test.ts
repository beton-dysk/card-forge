/**
 * Provider `claude-code` against a stub `claude` executable on PATH: no real Claude call
 * ever happens here. The stub records its arguments, working directory and environment, and
 * answers like `claude -p --output-format json` does.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../studio/server/config.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { routerStep } from '../studio/server/pipeline/config.ts';
import { createPipeline } from '../studio/server/pipeline/plugin.ts';
import { ClaudeCodeProvider } from '../studio/server/pipeline/providers/claude-code.ts';
import { ROUTER_SCHEMA, routeRequest } from '../studio/server/pipeline/router.ts';
import { ProviderError } from '../studio/server/pipeline/types.ts';

const ROOT = resolve(import.meta.dirname, '..');

let dir: string;
let bin: string;
let record: string;
let env: Record<string, string>;

const STUB = (recordFile: string) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => (stdin += d));
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  const inputs = fs.existsSync('inputs') ? fs.readdirSync('inputs') : [];
  fs.writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv, cwd: process.cwd(), env: process.env, stdin, inputs, homeExists: fs.existsSync(process.env.HOME) }));
  const print = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  if (stdin.includes('SLOW')) return setTimeout(() => {}, 60000);
  if (stdin.includes('GARBAGE')) { process.stdout.write('not json'); process.stderr.write('oops'); process.exit(2); }
  if (stdin.includes('FAIL')) { print({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom', total_cost_usd: 0.001 }); process.exit(1); }
  if (stdin.includes('TEXTJSON')) return print({ type: 'result', subtype: 'success', is_error: false, result: '\`\`\`json\\n{"a":1}\\n\`\`\`', total_cost_usd: 0.002 });
  const schema = argv.includes('--json-schema') ? JSON.parse(argv[argv.indexOf('--json-schema') + 1]) : null;
  const structured = schema && schema.properties && schema.properties.intent
    ? { intent: 'add-cards', target: { deck: 'test', card: null, template: null }, params: [{ name: 'count', value: '3' }], question: null }
    : { ok: true };
  print({ type: 'result', subtype: 'success', is_error: false, result: 'done', structured_output: structured, total_cost_usd: 0.0123, num_turns: 1,
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 } });
});
`;

const recorded = () => JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; cwd: string; env: Record<string, string> & { HOME: string }; stdin: string; inputs: string[]; homeExists: boolean };

const provider = (timeoutMs = 10_000) => new ClaudeCodeProvider({ name: 'claude-code', timeoutMs, env, tmpRoot: join(dir, 'tmp') });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cf-claude-stub-'));
  bin = join(dir, 'bin');
  mkdirSync(bin);
  record = join(dir, 'record.json');
  writeFileSync(join(bin, 'claude'), STUB(record));
  chmodSync(join(bin, 'claude'), 0o755);
  env = {
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    CLAUDE_CODE_OAUTH_TOKEN: 'test-token',
    OPENAI_API_KEY: 'must-not-leak',
    ANTHROPIC_API_KEY: 'must-not-leak',
    STUDIO_PASSWORD: 'must-not-leak',
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('claude-code provider (stub CLI)', () => {
  it('runs claude -p with JSON output, schema, model, no tools, in an isolated job directory', async () => {
    const out = await provider().complete({
      system: 'You route.',
      messages: [{ role: 'user', content: 'Dodaj karty' }],
      schema: ROUTER_SCHEMA,
      model: 'haiku',
      effort: 'low',
    });
    expect(out.data).toMatchObject({ intent: 'add-cards', params: [{ name: 'count', value: '3' }] });
    expect(out.usage).toEqual({ inputTokens: 150, outputTokens: 20, costUsd: 0.0123 });

    const r = recorded();
    const arg = (flag: string) => r.argv[r.argv.indexOf(flag) + 1];
    expect(r.argv[0]).toBe('-p');
    expect(arg('--output-format')).toBe('json');
    expect(arg('--model')).toBe('haiku');
    expect(arg('--tools')).toBe('');
    expect(arg('--effort')).toBe('low');
    expect(arg('--system-prompt')).toBe('You route.');
    expect(JSON.parse(arg('--json-schema')!)).toEqual(ROUTER_SCHEMA.schema);
    expect(r.argv).toContain('--no-session-persistence');
    expect(r.argv).not.toContain('--allowedTools');
    expect(r.stdin).toBe('Dodaj karty');

    // Isolated HOME and cwd under the temp root, removed afterwards; only the token gets through.
    expect(r.env.HOME).not.toBe(homedir());
    expect(r.env.HOME.startsWith(join(dir, 'tmp'))).toBe(true);
    expect(r.cwd.startsWith(join(dir, 'tmp'))).toBe(true);
    expect(r.homeExists).toBe(true);
    expect(existsSync(r.env.HOME)).toBe(false);
    expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('test-token');
    expect(r.env.OPENAI_API_KEY).toBeUndefined();
    expect(r.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(r.env.STUDIO_PASSWORD).toBeUndefined();
  });

  it('gives pictures through the Read tool in the job directory', async () => {
    const pic = join(dir, 'ref.png');
    writeFileSync(pic, 'png');
    await provider().complete({ system: 's', messages: [{ role: 'user', content: 'x' }], images: [{ path: pic, name: 'uploads/ref.png', mediaType: 'image/png' }], model: 'sonnet' });
    const r = recorded();
    expect(r.argv[r.argv.indexOf('--tools') + 1]).toBe('Read');
    expect(r.inputs).toEqual(['1-ref.png']);
    expect(r.stdin).toContain('inputs/1-ref.png (uploads/ref.png)');
  });

  it('parses a JSON answer from the result text when structured_output is missing', async () => {
    const out = await provider().complete({ system: 's', messages: [{ role: 'user', content: 'TEXTJSON' }], schema: { name: 'x', schema: {} }, model: 'haiku' });
    expect(out.data).toEqual({ a: 1 });
  });

  it('reports CLI errors, garbage output, a missing token and timeouts', async () => {
    const req = (content: string) => ({ system: 's', messages: [{ role: 'user' as const, content }], model: 'haiku' });
    await expect(provider().complete(req('FAIL'))).rejects.toThrow(/error_during_execution.*boom/);
    await expect(provider().complete(req('GARBAGE'))).rejects.toThrow(/no JSON result: oops/);
    await expect(provider(300).complete(req('SLOW'))).rejects.toThrow(/timed out/);
    const noToken = new ClaudeCodeProvider({ name: 'claude-code', timeoutMs: 1000, env: { PATH: env.PATH }, tmpRoot: join(dir, 'tmp') });
    await expect(noToken.complete(req('x'))).rejects.toThrow(/CLAUDE_CODE_OAUTH_TOKEN/);
    const missing = new ClaudeCodeProvider({ name: 'claude-code', command: join(dir, 'nope'), timeoutMs: 1000, env, tmpRoot: join(dir, 'tmp') });
    await expect(missing.complete(req('x'))).rejects.toBeInstanceOf(ProviderError);
  });

  it('a router on claude-code (opt-in) runs Haiku; its cost is Claude plan usage, not the USD budget', async () => {
    const config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio') }, ROOT);
    const workspace = new Workspace(config.studioDir, { maxTextBytes: 1 << 20, maxUploadBytes: 1 << 20 });
    await workspace.init();
    // The default is OpenAI; claude-code is switched on in the override (no fallback: no network).
    writeFileSync(join(config.studioDir, 'pipeline.yaml'), 'router: { provider: claude-code, model: haiku, effort: low, fallback: null }\n');
    const { runtime } = createPipeline({ config, workspace, now: Date.now }, { env, tmpRoot: join(dir, 'tmp') });
    const { route, call } = await routeRequest(runtime.forJob(undefined), routerStep(runtime.config.get()), { prompt: 'dodaj 3 karty', attachments: [], context: { deck: 'test' } }, { decks: ['test'], templates: [] });
    expect(route).toMatchObject({ intent: 'add-cards', target: { deck: 'test' }, params: { count: '3' } });
    expect(call).toMatchObject({ provider: 'claude-code', model: 'haiku', billing: 'claude-plan', costUsd: 0.0123 });
    const r = recorded();
    expect(r.argv[r.argv.indexOf('--model') + 1]).toBe('haiku');
    expect(r.argv[r.argv.indexOf('--effort') + 1]).toBe('low');
    expect(await runtime.ledger.month(new Date())).toMatchObject({ usd: 0, planUsd: 0.0123, calls: 1 });
  });
});
