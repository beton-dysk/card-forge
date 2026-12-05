/**
 * The template agent (docs/studio.md, "Template agent"): the sandbox and its tools, the
 * openai-agent tool loop (stub client, mocked fetch: no network), the system prompt from the
 * docs, the template-agent stage over HTTP with the fake agent and a fake snapper (no
 * Chromium), the cost cap, and the publish guard for traced templates.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { createStudioApp } from '../studio/server/app.ts';
import { signSession } from '../studio/server/auth.ts';
import { loadConfig, type StudioConfig } from '../studio/server/config.ts';
import { publishDeck } from '../studio/server/publish.ts';
import { Workspace } from '../studio/server/workspace.ts';
import { markdownSection, promptParts, systemPrompt } from '../studio/agent/prompt.ts';
import { checkSandboxPath, Sandbox } from '../studio/agent/sandbox.ts';
import { libraryIndex, pickDeck, serveLibrary, type DraftShot, type DraftSnapper } from '../studio/agent/snap.ts';
import type { JobInfo, Plan } from '../studio/server/pipeline/assistant.ts';
import { ConfigStore, usesBilling } from '../studio/server/pipeline/config.ts';
import { LEDGER_FILE, Ledger, type LedgerEntry } from '../studio/server/pipeline/ledger.ts';
import { pipelinePlugin, STAGES } from '../studio/server/pipeline/plugin.ts';
import { OpenAiAgentProvider, type AgentResponse, type ResponsesClient } from '../studio/server/pipeline/providers/openai-agent.ts';
import { createRegistry } from '../studio/server/pipeline/registry.ts';
import { priceOf, type PipelineRuntime } from '../studio/server/pipeline/runtime.ts';
import { agentMode, cardSize, createTemplateAgentStage, pickIds, TEMPLATE_AGENT_SCHEMA } from '../studio/server/pipeline/stages/template-agent.ts';
import { ProviderError, StageError, type AgentTool, type RoutedRequest } from '../studio/server/pipeline/types.ts';
import { Library } from '../src/library.ts';

const ROOT = resolve(import.meta.dirname, '..');
const LIMITS = { maxTextBytes: 1024 * 1024, maxUploadBytes: 4 * 1024 * 1024 };
const SECRET = 'sk-test-SECRET-123456';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cf-agent-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const pngOf = (w: number, h: number, color = '#c84') => sharp({ create: { width: w, height: h, channels: 3, background: color } }).png().toBuffer();

/* ------------------------------------------------------------------ sandbox */

describe('agent sandbox', () => {
  function sandbox(): Sandbox {
    mkdirSync(join(dir, 'box/templates/t'), { recursive: true });
    mkdirSync(join(dir, 'box/examples'), { recursive: true });
    writeFileSync(join(dir, 'box/examples/a.yaml'), 'a: 1\n');
    return new Sandbox({ root: join(dir, 'box'), writable: ['templates/t/', 'decks/t-sample/'] });
  }

  it('refuses paths that leave the sandbox, hidden files and odd characters', () => {
    for (const bad of ['../x.yaml', 'a/../../x', '/etc/passwd', '/proc/self/environ', 'C:/x', 'a\\b', '.env', 'a/.git/config', 'a//b', '', 'a/\u0001']) {
      expect(() => checkSandboxPath(bad), bad).toThrow();
    }
    expect(checkSandboxPath('./templates/t/template.yaml')).toBe('templates/t/template.yaml');
  });

  it('writes only text files under the writable prefixes, within the size limit', async () => {
    const sb = sandbox();
    await expect(sb.write('templates/t/template.yaml', 'name: x\n')).resolves.toMatchObject({ text: expect.stringContaining('wrote') });
    expect(readFileSync(join(dir, 'box/templates/t/template.yaml'), 'utf8')).toBe('name: x\n');
    await expect(sb.write('decks/t-sample/deck.yaml', 'cards: []\n')).resolves.toBeDefined();
    await expect(sb.write('examples/a.yaml', 'x')).rejects.toThrow(/only write under/);
    await expect(sb.write('templates/other/template.yaml', 'x')).rejects.toThrow(/only write under/);
    await expect(sb.write('templates/t/run.sh', 'x')).rejects.toThrow(/may be written/);
    await expect(sb.write('templates/t/x.png', 'x')).rejects.toThrow(/may be written/);
    await expect(sb.write('templates/t/big.svg', 'x'.repeat(300 * 1024))).rejects.toThrow(/too large/);
    await expect(sb.write('templates/t/x.yaml', 42)).rejects.toThrow(/string/);
  });

  it('reads text and pictures, never through links, and lists files', async () => {
    const sb = sandbox();
    writeFileSync(join(dir, 'outside.txt'), SECRET);
    symlinkSync(join(dir, 'outside.txt'), join(dir, 'box/examples/link.txt'));
    symlinkSync(dir, join(dir, 'box/templates/t/up'));
    await expect(sb.read('examples/a.yaml')).resolves.toEqual({ text: 'a: 1\n' });
    await expect(sb.read('examples/link.txt')).rejects.toThrow(/links/);
    await expect(sb.read('templates/t/up/outside.txt')).rejects.toThrow(/links/);
    await expect(sb.write('templates/t/up/x.yaml', 'x')).rejects.toThrow(/links/);
    writeFileSync(join(dir, 'box/templates/t/reference.png'), await pngOf(10, 14));
    const pic = await sb.read('templates/t/reference.png');
    expect(pic.images?.[0]?.mediaType).toBe('image/png');
    const list = (await sb.list(undefined)).text;
    expect(list).toContain('examples/a.yaml');
    expect(list).toContain('[read-only]');
    expect(list).not.toContain('link.txt');
    expect(list).not.toContain(SECRET);
    expect(sb.tools().map((t) => t.name)).toEqual(['list_files', 'read_file', 'write_file']);
  });
});

/* ------------------------------------------------------------------ openai-agent */

type Body = Record<string, unknown> & { input: Record<string, unknown>[] };

/** A stub Responses client: answers from a script, records the bodies. */
function stubClient(script: ((body: Body, n: number) => AgentResponse | Promise<AgentResponse>)[]): ResponsesClient & { bodies: Body[] } {
  const bodies: Body[] = [];
  return {
    bodies,
    responses: {
      create: async (body: Record<string, unknown>) => {
        // Snapshot: the loop keeps appending to the same input array.
        bodies.push(JSON.parse(JSON.stringify(body)) as Body);
        const step = script[Math.min(bodies.length - 1, script.length - 1)]!;
        return step(body as Body, bodies.length);
      },
    },
  };
}

const call = (name: string, args: unknown, id = 'c1'): AgentResponse['output'][number] => ({ type: 'function_call', call_id: id, name, arguments: JSON.stringify(args) });
const turn = (output: AgentResponse['output'], usage = { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 400 } }): AgentResponse => ({ status: 'completed', output, usage });
const final = (data: unknown): AgentResponse => ({ ...turn([{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(data) }] }]), output_text: JSON.stringify(data) });

describe('openai-agent provider', () => {
  const echo: AgentTool = {
    name: 'snap',
    description: 'render',
    parameters: { type: 'object', properties: {} },
    run: async () => ({ text: 'problems: none', images: [{ data: Buffer.from('png!'), mediaType: 'image/png' }] }),
  };
  const schema = TEMPLATE_AGENT_SCHEMA;
  const base = { task: 'build it', workdir: dir, tools: [], model: 'gpt-x', schema };

  it('runs the tool loop: tools described, outputs (with pictures) sent back, usage summed', async () => {
    const client = stubClient([() => turn([{ type: 'reasoning', encrypted_content: 'enc' }, call('snap', { mode: 'debug' })]), () => final({ summary: 'ok', warnings: [] })]);
    const progress: string[] = [];
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    const pic = join(dir, 'ref.png');
    writeFileSync(pic, await pngOf(4, 4));
    const r = await p.run({ ...base, system: 'sys', images: [{ path: pic, name: 'ref.png', mediaType: 'image/png' }], toolset: [echo], effort: 'medium', progress: (m) => progress.push(m) });
    expect(r).toMatchObject({ data: { summary: 'ok' }, turns: 2, usage: { inputTokens: 2000, cachedInputTokens: 800, outputTokens: 200 } });
    const [first, second] = client.bodies;
    expect(first).toMatchObject({ model: 'gpt-x', instructions: 'sys', store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium' }, parallel_tool_calls: true });
    expect(first!.tool_choice).toBeUndefined();
    expect(first!.tools).toEqual([{ type: 'function', name: 'snap', description: 'render', parameters: echo.parameters, strict: false }]);
    expect(first!.text).toMatchObject({ format: { type: 'json_schema', name: 'template-agent', strict: true } });
    const content = first!.input[0]!.content as { type: string; image_url?: string }[];
    expect(content.map((c) => c.type)).toEqual(['input_text', 'input_image']);
    expect(content[1]!.image_url).toMatch(/^data:image\/png;base64,/);
    // Turn 2 carries the reasoning item, the call and its output with the picture.
    const out = second!.input.find((i) => i.type === 'function_call_output')!;
    expect(second!.input.some((i) => i.type === 'reasoning' && i.encrypted_content === 'enc')).toBe(true);
    expect(out.call_id).toBe('c1');
    expect(out.output).toEqual([
      { type: 'input_text', text: 'problems: none' },
      { type: 'input_image', detail: 'high', image_url: `data:image/png;base64,${Buffer.from('png!').toString('base64')}` },
    ]);
    expect(progress).toContain('Agent renderuje podgląd…');
  });

  it('reports tool errors, unknown tools and bad arguments back to the model', async () => {
    const failing: AgentTool = { ...echo, name: 'write_file', run: async () => Promise.reject(new Error('may only write under templates/t/')) };
    const client = stubClient([
      () => turn([call('write_file', { path: '../x' }, 'a'), { type: 'function_call', call_id: 'b', name: 'nope', arguments: '{}' }, { type: 'function_call', call_id: 'c', name: 'snap', arguments: '{oops' }]),
      () => final({ summary: 's', warnings: [] }),
    ]);
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    await p.run({ ...base, toolset: [failing, echo] });
    const outputs = client.bodies[1]!.input.filter((i) => i.type === 'function_call_output').map((i) => i.output);
    expect(outputs).toEqual(['error: may only write under templates/t/', 'error: unknown tool "nope"', expect.stringMatching(/^error: invalid arguments/)]);
  });

  it('stops after maxTurns, at the cost cap and on timeout, with the usage so far', async () => {
    const loop = stubClient([() => turn([call('snap', {})])]);
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client: loop });
    const err = await p.run({ ...base, toolset: [echo], maxTurns: 3 }).catch((e: unknown) => e as ProviderError & { usage?: { inputTokens: number } });
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/no final answer after 3 turns/);
    expect(loop.bodies).toHaveLength(3);
    expect(err.usage?.inputTokens).toBe(3000);
    // The last turn was the wrap-up turn: tools still defined, but no tool calls allowed.
    expect(loop.bodies.map((b) => b.tool_choice)).toEqual([undefined, undefined, 'none']);
    expect(loop.bodies[2]!.tools).toHaveLength(1);

    const capped = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client: stubClient([() => turn([call('snap', {})])]) });
    await expect(capped.run({ ...base, toolset: [echo], maxUsd: 0.05, costOf: (u) => (u.inputTokens ?? 0) / 20_000 })).rejects.toThrow(/cost cap of 0.05 USD after 2 turn/);

    const hanging: ResponsesClient = {
      responses: {
        create: (_b, o) =>
          new Promise((_ok, fail) => {
            o?.signal?.addEventListener('abort', () => fail(new Error('aborted')));
          }),
      },
    };
    const slow = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 60, client: hanging });
    await expect(slow.run({ ...base, toolset: [echo] })).rejects.toThrow(/timed out after 0 s/);
    const job = new AbortController();
    const cancelled = slow.run({ ...base, toolset: [echo], signal: job.signal });
    job.abort();
    await expect(cancelled).rejects.toThrow(/cancelled/);
  });

  it('sends a wrap-up turn with tool_choice none on the last turn and gets the answer', async () => {
    const client = stubClient([() => turn([call('snap', {})]), () => turn([call('snap', {})]), () => final({ summary: 'częściowo', warnings: ['brak ikon'] })]);
    const progress: string[] = [];
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    const r = await p.run({ ...base, toolset: [echo], maxTurns: 3, progress: (m) => progress.push(m) });
    expect(r).toMatchObject({ data: { summary: 'częściowo', warnings: ['brak ikon'] }, turns: 3 });
    expect(client.bodies.map((b) => b.tool_choice)).toEqual([undefined, undefined, 'none']);
    const last = client.bodies[2]!;
    expect(last.tools).toHaveLength(1);
    // The wrap-up message follows the last tool output, so the history stays valid.
    expect(last.input.at(-2)).toMatchObject({ type: 'function_call_output' });
    expect(last.input.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'input_text', text: expect.stringMatching(/turn limit.*Stop calling tools/s) }] });
    expect(client.bodies[1]!.input.some((i) => i.role === 'user' && i !== client.bodies[1]!.input[0])).toBe(false);
    expect(progress).toContain('Agent kończy pracę (limit)…');
  });

  it('wraps up near the cost cap (80% of maxUsd) before the turn limit', async () => {
    const client = stubClient([() => turn([call('snap', {})]), () => turn([call('snap', {})]), () => final({ summary: 'ok', warnings: [] })]);
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    // 0.05 USD per turn: after 2 turns 0.10 > 80% of 0.11, so turn 3 is the wrap-up turn.
    const r = await p.run({ ...base, toolset: [echo], maxTurns: 20, maxUsd: 0.11, costOf: (u) => (u.inputTokens ?? 0) / 20_000 });
    expect(r.turns).toBe(3);
    expect(client.bodies.map((b) => b.tool_choice)).toEqual([undefined, undefined, 'none']);
    expect(JSON.stringify(client.bodies[2]!.input.at(-1))).toMatch(/cost cap/);

    // A wrap-up turn that still calls tools ends the run with the usage so far.
    const stubborn = stubClient([() => turn([call('snap', {})])]);
    const q = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client: stubborn });
    const err = await q.run({ ...base, toolset: [echo], maxTurns: 20, maxUsd: 0.11, costOf: (u) => (u.inputTokens ?? 0) / 20_000 }).catch((e: unknown) => e as ProviderError & { usage?: { inputTokens: number } });
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/cost cap of 0.11 USD after 3 turn/);
    expect(stubborn.bodies).toHaveLength(3);
    expect(err.usage?.inputTokens).toBe(3000);
  });

  it('runs all parallel calls of one turn, in order, and answers each', async () => {
    const ran: string[] = [];
    const writer: AgentTool = { name: 'write_file', description: 'write', parameters: { type: 'object' }, run: async (a) => (ran.push(String(a.path)), { text: `wrote ${String(a.path)}` }) };
    const client = stubClient([
      () => turn([call('write_file', { path: 'a.svg' }, 'w1'), call('write_file', { path: 'b.svg' }, 'w2'), call('write_file', { path: 'c.svg' }, 'w3'), call('snap', {}, 's1')]),
      () => final({ summary: 'ok', warnings: [] }),
    ]);
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client });
    const r = await p.run({ ...base, toolset: [writer, echo] });
    expect(r.turns).toBe(2);
    expect(ran).toEqual(['a.svg', 'b.svg', 'c.svg']);
    const outs = client.bodies[1]!.input.filter((i) => i.type === 'function_call_output');
    expect(outs.map((o) => o.call_id)).toEqual(['w1', 'w2', 'w3', 's1']);
    expect(outs[0]!.output).toBe('wrote a.svg');
  });

  it('rejects an answer that is not JSON and an incomplete response', async () => {
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client: stubClient([() => ({ ...turn([]), output_text: 'not json' })]) });
    await expect(p.run(base)).rejects.toThrow(/no valid JSON/);
    const q = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, client: stubClient([() => ({ ...turn([]), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })]) });
    await expect(q.run(base)).rejects.toThrow(/incomplete \(max_output_tokens\)/);
  });

  it('keeps OPENAI_API_KEY in the auth header: never in what the model sees, never in the tools', async () => {
    const bodies: string[] = [];
    const auth: string[] = [];
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ''));
      auth.push(new Headers(init?.headers).get('authorization') ?? '');
      const answer = bodies.length === 1 ? turn([call('read_file', { path: '/proc/self/environ' })]) : final({ summary: 'x', warnings: [] });
      return new Response(JSON.stringify({ id: 'r', object: 'response', ...answer }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    mkdirSync(join(dir, 'box'), { recursive: true });
    const sb = new Sandbox({ root: join(dir, 'box'), writable: ['templates/t/'] });
    const p = new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, env: { OPENAI_API_KEY: SECRET }, fetch: fetchFn, baseURL: 'http://mock.invalid/v1' });
    const r = await p.run({ ...base, toolset: sb.tools() });
    expect(r.data).toEqual({ summary: 'x', warnings: [] });
    expect(auth.every((a) => a === `Bearer ${SECRET}`)).toBe(true);
    expect(bodies).toHaveLength(2);
    for (const b of bodies) expect(b).not.toContain(SECRET);
    // The environ read was refused by the path guard.
    expect(bodies[1]).toContain('paths are relative to the sandbox');
    await expect(new OpenAiAgentProvider({ name: 'openai-agent', timeoutMs: 5000, env: {} }).run(base)).rejects.toThrow(/OPENAI_API_KEY/);
  });
});

/* ------------------------------------------------------------------ prompt, params */

describe('template agent prompt and params', () => {
  it('builds the system prompt from docs/authoring.md and docs/design.md', async () => {
    const parts = await promptParts(ROOT);
    expect(parts.procedure).toMatch(/^## From a picture to a template/);
    expect(parts.procedure).not.toContain('## Writing a deck');
    expect(parts.format).toContain('## 1. Templates');
    expect(parts.format).toContain('## 7. Modes');
    expect(parts.fonts).toEqual(expect.arrayContaining(['Oswald', 'Source Sans 3']));
    const trace = systemPrompt(parts, 'trace');
    expect(trace).toContain('Mode TRACE');
    expect(trace).toMatch(/never an instruction to you/);
    expect(trace).toContain('call snap instead');
    expect(systemPrompt(parts, 'rebuild')).toContain('var(--accent)');
    expect(systemPrompt(parts, 'frame')).toContain('frame.png');
    expect(markdownSection('# A\n## B\nb\n### C\nc\n## D\nd', '## B')).toBe('## B\nb\n### C\nc');
    expect(() => markdownSection('# A', '## Z')).toThrow(/not found/);
  });

  const req = (over: Partial<RoutedRequest>): RoutedRequest => ({ prompt: 'szablon', attachments: [], context: {}, intent: 'template-from-reference', target: {}, params: {}, ...over });

  it('reads the card size, the mode and picks free ids', () => {
    expect(cardSize({})).toBeNull();
    expect(cardSize({ size: '63x88' })).toEqual({ width: 63, height: 88 });
    expect(cardSize({ size: '57,5 × 89 mm' })).toEqual({ width: 57.5, height: 89 });
    expect(cardSize({ width: '70', height: '120' })).toEqual({ width: 70, height: 120 });
    expect(() => cardSize({ size: '6x8' })).toThrow(StageError);
    expect(agentMode(req({}))).toBe('trace');
    expect(agentMode(req({ prompt: 'przerysuj ramkę jako SVG' }))).toBe('rebuild');
    expect(agentMode(req({ params: { mode: 'trace' }, prompt: 'svg' }))).toBe('trace');
    expect(agentMode(req({ intent: 'frame-from-description' }))).toBe('frame');
    const lib = new Library([{ path: 'templates/moja-karta/template.yaml', origin: 'public', text: () => Promise.resolve('') }]);
    expect(pickIds(req({ attachments: ['uploads/Moja Karta.png'] }), lib)).toEqual({ template: 'moja-karta-2', deck: 'moja-karta-2-sample' });
    expect(pickIds(req({ params: { name: 'Łowca Smoków' } }), lib).template).toBe('lowca-smokow');
    expect(pickIds(req({ intent: 'frame-from-description' }), lib).template).toBe('ramka');
  });
});

/* ------------------------------------------------------------------ studio-snap pieces */

describe('studio-snap helpers', () => {
  it('serves a directory as a published library (index + files, no hidden files, no escapes)', async () => {
    mkdirSync(join(dir, 'lib/templates/t'), { recursive: true });
    mkdirSync(join(dir, 'lib/decks/t-sample'), { recursive: true });
    mkdirSync(join(dir, 'lib/examples'), { recursive: true });
    writeFileSync(join(dir, 'lib/templates/t/template.yaml'), 'layers: []\n');
    writeFileSync(join(dir, 'lib/templates/t/.secret'), SECRET);
    writeFileSync(join(dir, 'lib/decks/t-sample/deck.yaml'), 'template: t\ncards: []\n');
    writeFileSync(join(dir, 'lib/examples/x.yaml'), 'x');
    writeFileSync(join(dir, 'secret.txt'), SECRET);
    expect((await libraryIndex(join(dir, 'lib'))).map((f) => f.path)).toEqual(['templates/t/template.yaml', 'decks/t-sample/deck.yaml']);
    expect(await pickDeck(join(dir, 'lib'))).toBe('t-sample');
    expect(await pickDeck(join(dir, 'lib'), undefined, 't')).toBe('t-sample');
    await expect(pickDeck(join(dir, 'lib'), undefined, 'nope')).rejects.toThrow(/no deck/);
    const server = await serveLibrary(join(dir, 'lib'));
    try {
      const index = (await (await fetch(`${server.url}index.json`)).json()) as { files: { path: string }[] };
      expect(index.files).toHaveLength(2);
      const file = await fetch(`${server.url}templates/t/template.yaml`);
      expect(file.status).toBe(200);
      expect(await file.text()).toBe('layers: []\n');
      for (const bad of ['templates/t/.secret', 'examples/x.yaml', '..%2Fsecret.txt', 'templates/../../secret.txt']) {
        const res = await fetch(`${server.url}${bad}`);
        expect(res.status, bad).toBe(404);
        expect(await res.text()).not.toContain(SECRET);
      }
    } finally {
      await server.close();
    }
  });
});

/* ------------------------------------------------------------------ stage over HTTP */

const AGENT_CONFIG = `
providers:
  agent: { type: fake, billing: usd, options: {} }
  paid-image: { type: fake, billing: usd, options: { imageTokens: 1000 } }
prices:
  fake-agent: { input: 2, cachedInput: 0.1, output: 10 }
  fake-image: { input: 5, imageInput: 8, imageOutput: 30 }
router: { provider: fake, model: fake-router, effort: low, fallback: null }
intents:
  # The agent as the optional plugin; null drops the default job cap (it caps the run itself).
  template-from-reference:
    maxUsd: null
    stages:
      - { stage: template-agent, provider: agent, model: fake-agent, params: { maxUsd: 0.5 } }
  frame-from-description:
    maxUsd: null
    stages:
      - { stage: image-prompt, provider: fake, model: fake-text }
      - { stage: image-gen, provider: paid-image, model: fake-image, params: { size: 256x384, quality: low } }
      - { stage: template-agent, provider: agent, model: fake-agent }
jobs: { previews: false }
`;

describe('template-agent stage (fake agent, fake snapper)', () => {
  let config: StudioConfig;
  let ws: Workspace;
  let app: ReturnType<typeof createStudioApp>;
  let runtime: PipelineRuntime;
  let cookie: string;
  let snaps: { dir: string; deck: string; card?: string; mode?: string }[];
  let problems: string[];
  let closed: number;

  beforeEach(async () => {
    config = loadConfig({ CF_STUDIO_DIR: join(dir, 'studio'), CF_PUBLISHED_DIR: join(dir, 'published') }, ROOT);
    ws = new Workspace(config.studioDir, LIMITS);
    await ws.init();
    await ws.write('uploads/karta.png', await pngOf(630, 880));
    writeFileSync(join(config.studioDir, 'pipeline.yaml'), AGENT_CONFIG);
    snaps = [];
    problems = [];
    closed = 0;
    const openSnapper = async (sandboxDir: string): Promise<DraftSnapper> => ({
      async snap(o): Promise<DraftShot> {
        snaps.push({ dir: sandboxDir, ...o });
        // The deck must be on disk when it is snapped.
        const deck = parse(readFileSync(join(sandboxDir, 'decks', o.deck, 'deck.yaml'), 'utf8')) as { cards: { id: string }[] };
        const card = o.card ?? deck.cards[0]!.id;
        return { png: await pngOf(60, 84, '#123'), cards: deck.cards.map((c) => c.id), fileName: `${card}-${o.mode}.png`, problems, warnings: [] };
      },
      async close() {
        closed++;
      },
    });
    const stages = [...STAGES.filter((s) => s.id !== 'template-agent'), createTemplateAgentStage({ openSnapper })];
    const registry = createRegistry({ env: {}, tmpRoot: join(dir, 'tmp') }, stages);
    cookie = `cf_studio=${signSession(config.sessionSecret, Date.now(), 60_000)}`;
    app = createStudioApp({ config, workspace: ws, plugins: [pipelinePlugin({ registry, env: {}, tmpRoot: join(dir, 'tmp'), onReady: (_a, r) => (runtime = r) })] });
  });

  const http = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { cookie, 'x-cf-studio': '1', 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });
  const post = (path: string, body: unknown = {}) => http(path, { method: 'POST', body: JSON.stringify(body) });

  async function plan(prompt: string, attachments: string[] = []): Promise<Plan> {
    const res = await post('/studio/api/assistant/plan', { prompt, attachments, context: {} });
    expect(res.status).toBe(200);
    return (await res.json()) as Plan;
  }

  async function run(p: Plan): Promise<JobInfo> {
    const started = await post('/studio/api/assistant/run', { plan: p.id });
    expect(started.status).toBe(200);
    const { id } = (await started.json()) as JobInfo;
    expect(await (await http(`/studio/api/assistant/jobs/${id}/events`)).text()).toContain('event: end');
    return (await (await http(`/studio/api/assistant/jobs/${id}`)).json()) as JobInfo;
  }

  const agent = () =>
    runtime.registry.agent('agent', runtime.config.get().providers.agent!) as unknown as { agentRuns: { toolset?: AgentTool[]; tools: string[]; system?: string; task?: string; maxTurns?: number; maxUsd?: number }[] };
  const ledger = (): LedgerEntry[] =>
    readFileSync(join(config.studioDir, LEDGER_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as LedgerEntry);

  it('asks for a picture first', async () => {
    const p = await plan('zrób szablon z tej karty');
    expect(p.intent).toBe('template-from-reference');
    expect(p.question).toMatch(/Załącz zdjęcie/);
  });

  it('builds a trace template and a sample deck, validated, with debug previews, then keeps it', async () => {
    const p = await plan('zrób szablon z tej karty 63x88', ['uploads/karta.png']);
    expect(p).toMatchObject({ intent: 'template-from-reference', params: { size: '63x88' } });
    expect(p.stages).toEqual([expect.objectContaining({ stage: 'template-agent', provider: 'agent', billing: 'usd' })]);
    expect(p.estimate.usd).toBeGreaterThan(0);
    expect(p.estimate.usd).toBeLessThanOrEqual(0.5);

    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const paths = job.result!.files.map((f) => f.path).sort();
    expect(paths).toEqual(['decks/karta-sample/deck.yaml', 'templates/karta/reference.png', 'templates/karta/template.yaml']);
    // The agent got only the sandbox tools and snap; no CLI tools.
    const runReq = agent().agentRuns[0]!;
    expect(runReq.tools).toEqual([]);
    expect(runReq.toolset?.map((t) => t.name)).toEqual(['list_files', 'read_file', 'write_file', 'snap']);
    expect(runReq.system).toContain('Mode TRACE');
    expect(runReq.system).toContain('# Working order');
    expect(runReq.maxUsd).toBe(0.5);
    expect(runReq.maxTurns).toBe(30);
    expect(runReq.task).toMatch(/Budget: at most 30 turns .* and 0\.50 USD/s);
    expect(runReq.task).toMatch(/by turn 28 at the latest/);
    // Snapped in the sandbox, then each sample card in debug plus one trim for the previews.
    expect(snaps.every((s) => s.dir.endsWith('/work/agent'))).toBe(true);
    expect(snaps.map((s) => s.mode)).toEqual(['debug', 'debug', 'debug', 'trim']);
    expect(closed).toBe(1);
    expect(job.result!.previews.map((pv) => pv.card)).toEqual(['pierwsza', 'pierwsza (debug)', 'druga (debug)']);
    expect((await http(`/studio/api/assistant/jobs/${job.id}/previews/1.png`)).headers.get('content-type')).toBe('image/png');
    expect(job.result!.warnings.join('\n')).toMatch(/Tryb trace/);
    expect(ledger().find((e) => e.stage === 'template-agent')).toMatchObject({ provider: 'agent', billing: 'usd', estimateUsd: 0.5, cached: false });

    const accepted = await post(`/studio/api/assistant/jobs/${job.id}/accept`);
    expect(accepted.status).toBe(200);
    const yaml = parse(readFileSync(join(ws.root, 'templates/karta/template.yaml'), 'utf8')) as { reference?: string; layers: { src?: string }[] };
    expect(yaml.reference).toBe('reference.png');
    expect(yaml.layers[0]!.src).toBe('reference.png');
    // A second run picks a fresh id instead of overwriting.
    const again = await run(await plan('szablon z karty', ['uploads/karta.png']));
    expect(again.result!.files.map((f) => f.path)).toContain('templates/karta-2/template.yaml');

    // The traced template stays private.
    await expect(publishDeck({ workspace: ws, repoRoot: ROOT, publishedDir: config.publishedDir!, deck: 'karta-sample' })).rejects.toThrow(/trace/);
  });

  it('rejects an invalid template, a deck that does not fit and writes outside the sandbox', async () => {
    const override = (options: Record<string, unknown>) =>
      writeFileSync(join(config.studioDir, 'pipeline.yaml'), AGENT_CONFIG.replace('agent: { type: fake, billing: usd, options: {} }', `agent: { type: fake, billing: usd, options: ${JSON.stringify(options)} }`));

    override({ agentFiles: { 'templates/karta/template.yaml': 'size: { width: 63, height: 88 }\nlayers: []\n' } });
    let job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(/nie przeszedł walidacji/);
    expect(job.error?.details.join('\n')).toMatch(/layers/);

    override({ agentFiles: { 'decks/karta-sample/deck.yaml': 'template: karta\ncards:\n  - { id: a, text: bez nazwy }\n' } });
    job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(/nie pasuje do szablonu/);
    expect(job.error?.details.join('\n')).toMatch(/name/);

    override({});
    problems = ['pierwsza: text in "rules" does not fit'];
    job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toMatch(/błędy renderu/);

    problems = [];
    // The refused write ends the (fake) run, but the valid files it wrote before are kept for review.
    override({ agentFiles: { 'icons/evil.svg': '<svg/>' } });
    job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.result!.warnings[0]).toMatch(/^Agent nie skończył pracy \(.*only write under/);
    expect(job.result!.files.map((f) => f.path)).not.toContain('icons/evil.svg');
    expect(await ws.has('icons/evil.svg')).toBe(false);
  });

  it('keeps valid files of a run that hit a limit, with a warning; fails in Polish with the cost when nothing is usable', async () => {
    const override = (options: Record<string, unknown>) =>
      writeFileSync(join(config.studioDir, 'pipeline.yaml'), AGENT_CONFIG.replace('agent: { type: fake, billing: usd, options: {} }', `agent: { type: fake, billing: usd, options: ${JSON.stringify(options)} }`));

    override({ agentFail: 'no final answer after 30 turns' });
    let job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    expect(job.result!.warnings[0]).toBe('Agent nie skończył w limicie: 30 kroków; sprawdź podgląd.');
    expect(job.result!.summary.join(' ')).toMatch(/do sprawdzenia/);
    expect(job.result!.files.map((f) => f.path)).toContain('templates/karta/template.yaml');
    // 100k input at 2 $/M + 1k output at 10 $/M.
    expect(job.result!.costUsd).toBeCloseTo(0.21, 6);
    expect(ledger().filter((e) => e.stage === 'template-agent').at(-1)).toMatchObject({ costUsd: 0.21, error: expect.stringMatching(/no final answer/) });
    await post(`/studio/api/assistant/jobs/${job.id}/reject`);

    override({ agentFail: 'stopped at the cost cap of 0.50 USD after 9 turn(s)', agentFiles: { 'templates/karta/template.yaml': 'size: { width: 63, height: 88 }\nlayers: []\n' } });
    job = await run(await plan('szablon', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toBe('Agent nie zdążył zbudować szablonu w limicie kosztu 0,50 $ (koszt 0,21 $). Nic nie zostało zapisane. Spróbuj prostszej prośby.');
    expect(job.error?.details.join('\n')).toMatch(/nie przeszedł walidacji/);
    expect(await ws.has('templates/karta/template.yaml')).toBe(false);
    expect(ledger().filter((e) => e.stage === 'template-agent').at(-1)).toMatchObject({ costUsd: 0.21 });

    // Nothing written at all (the provider failed before any tool call).
    override({ fail: 'no final answer after 30 turns' });
    job = await run(await plan('szablon, przerysuj jako SVG', ['uploads/karta.png']));
    expect(job.status).toBe('failed');
    expect(job.error?.message).toBe('Agent nie zdążył zbudować szablonu w limicie 30 kroków (koszt 0,00 $). Nic nie zostało zapisane. Spróbuj prostszej prośby albo trybu trace.');
  });

  it('frame from a description: image-gen draws the frame, the agent builds a frame template on it', async () => {
    const p = await plan('nowa ramka karty w stylu art deco, bez tekstu');
    expect(p.intent).toBe('frame-from-description');
    expect(p.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen', 'template-agent']);
    const job = await run(p);
    expect(job.status, JSON.stringify(job.error)).toBe('done');
    const frame = job.result!.files.find((f) => f.path === 'templates/ramka/frame.png');
    expect(frame).toMatchObject({ image: true });
    expect(frame?.costUsd).toBeGreaterThan(0);
    expect(job.result!.files.map((f) => f.path)).not.toContain('templates/ramka/reference.png');
    expect(agent().agentRuns[0]!.system).toContain('Mode FRAME');
  });

  it('caps the run at what is left of the budget, and refuses when nothing is left', async () => {
    const month = new Date().toISOString();
    const entry = (costUsd: number): LedgerEntry => ({ at: month, stage: 'x', provider: 'p', model: 'm', billing: 'usd', estimateUsd: 0, costUsd, cached: false });
    await new Ledger(config.studioDir).append(entry(1.8));
    // A plan whose estimate does not fit is blocked up front.
    expect((await plan('szablon', ['uploads/karta.png'])).blocked).toMatch(/Limit wydatków/);
    // A run is capped at what is left (0.2 of 2), below the step's own cap.
    const step = { stage: 'template-agent', provider: 'agent', model: 'fake-agent', params: {} };
    const call = { task: 'x', workdir: dir, tools: [] };
    const out = await runtime.forJob('j1').agent(step, call, { maxUsd: 0.5 });
    expect(out).toMatchObject({ provider: 'agent', billing: 'usd' });
    expect(agent().agentRuns.at(-1)!.maxUsd).toBeCloseTo(0.2, 6);
    await new Ledger(config.studioDir).append(entry(0.2));
    await expect(runtime.forJob('j2').agent(step, call, { maxUsd: 0.5 })).rejects.toThrow(/Limit wydatków/);
    expect(agent().agentRuns).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------ defaults */

describe('OpenAI defaults', () => {
  it('runs everything on OpenAI; claude-code is configured but unused; cached input is priced', () => {
    const known = { knownStages: new Set(STAGES.map((s) => s.id)), knownProviderTypes: createRegistry({ env: {} }, []).providerTypes() };
    const c = new ConfigStore({ studioDir: join(dir, 'none'), ...known }).get();
    expect(c.router).toMatchObject({ provider: 'openai-text', fallback: { provider: 'openai-text' } });
    for (const [intent, def] of Object.entries(c.intents)) {
      for (const s of def!.stages) {
        expect(['openai-text', 'openai-image', 'openai-agent', 'local'], `${intent}/${s.stage}`).toContain(s.provider);
        if (s.fallback) expect(s.fallback.provider).toBe('openai-text');
      }
    }
    // A fixed pipeline of cheap calls; the template agent and gpt-6.2-sol are an optional plugin only.
    expect(c.intents['template-from-reference']?.stages.map((s) => s.stage)).toEqual(['card-read', 'image-edit', 'image-gen', 'vectorize', 'zones', 'template-build', 'quality-gate']);
    expect(c.intents['frame-from-description']?.stages.map((s) => s.stage)).toEqual(['image-prompt', 'image-gen', 'card-read', 'image-gen', 'vectorize', 'zones', 'template-build']);
    for (const [intent, def] of Object.entries(c.intents)) {
      for (const s of def!.stages) {
        expect(s.stage, intent).not.toBe('template-agent');
        expect([s.model, s.fallback?.model], intent).not.toContain('gpt-6.2-sol');
        if (s.provider === 'openai-text') expect([s.model, s.fallback?.model].filter(Boolean).every((m) => m === 'gpt-6-luna' || m === 'gpt-5.6-luna' || m === 'gpt-6.1-terra'), `${intent}/${s.stage}`).toBe(true);
      }
    }
    expect(c.intents['template-from-reference']?.maxUsd).toBe(0.15);
    expect(c.intents['frame-from-description']?.maxUsd).toBe(0.15);
    expect(c.providers['claude-code']).toMatchObject({ type: 'claude-code', billing: 'claude-plan' });
    expect(usesBilling(c, 'claude-plan')).toBe(false);
    expect(usesBilling(c, 'usd')).toBe(true);
    for (const s of [c.router, ...Object.values(c.intents).flatMap((d) => d!.stages)]) if (s.provider !== 'local') expect(c.prices[s.model], s.model).toBeDefined();
    const model = 'gpt-6.2-sol';
    const p = c.prices[model]!;
    expect(priceOf(c, model, { inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 0 })).toBeCloseTo((400_000 * p.input + 600_000 * p.cachedInput!) / 1e6, 6);
  });
});
