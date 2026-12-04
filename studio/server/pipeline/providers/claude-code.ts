/**
 * Provider `claude-code`: runs the unmodified Claude Code CLI in print mode.
 *
 *   claude -p --output-format json --json-schema <schema> --model <m> --tools <list or "">
 *
 * - The prompt goes in on stdin; the system prompt with --system-prompt.
 * - Each call gets its own temporary directory: `work/` is the cwd (input pictures are
 *   copied there), `home/` an isolated HOME, so no user settings, sessions or MCP servers leak
 *   in. Both are removed afterwards.
 * - Only PATH, HOME, LANG, TZ and CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) reach
 *   the CLI; no other secret does.
 * - The JSON result gives `structured_output` (or `result`), `total_cost_usd` and `usage`;
 *   `is_error` or a non-success subtype is an error. Calls time out (SIGTERM, then SIGKILL).
 *
 * POLICY (docs/studio.md): this uses the owner's personal Claude subscription and is allowed
 * only while the studio is used by the owner alone.
 */
import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  ProviderError,
  type AgentProvider,
  type AgentRequest,
  type AgentResult,
  type Effort,
  type JsonSchema,
  type TextProvider,
  type TextRequest,
  type TextResult,
  type Usage,
} from '../types.ts';

export interface ClaudeCodeOptions {
  name: string;
  /** Executable (default `claude`, looked up on PATH). */
  command?: string;
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  /** Parent of the per-call directories (default: the OS temp dir). */
  tmpRoot?: string;
}

interface CliResult {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  num_turns?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
}

interface RunSpec {
  system?: string;
  prompt: string;
  schema?: JsonSchema;
  model: string;
  effort?: Effort;
  tools: string[];
  maxTurns?: number;
  /** Working directory; default: a fresh one. */
  workdir?: string;
  copyIn?: { path: string; name: string }[];
  signal?: AbortSignal;
}

const STDERR_TAIL = 2000;

export class ClaudeCodeProvider implements TextProvider, AgentProvider {
  readonly name: string;
  private readonly command: string;
  private readonly timeoutMs: number;
  private readonly env: Record<string, string | undefined>;
  private readonly tmpRoot: string;

  constructor(opts: ClaudeCodeOptions) {
    this.name = opts.name;
    this.command = opts.command || 'claude';
    this.timeoutMs = opts.timeoutMs;
    this.env = opts.env ?? process.env;
    this.tmpRoot = opts.tmpRoot ?? tmpdir();
  }

  async complete(req: TextRequest): Promise<TextResult> {
    const images = req.images ?? [];
    const conversation = req.messages.map((m) => (req.messages.length > 1 ? `[${m.role}]\n${m.content}` : m.content)).join('\n\n');
    const pictures = images.length
      ? `\n\nAttached pictures (read them with the Read tool):\n${images.map((img, i) => `- inputs/${i + 1}-${basename(img.path)} (${img.name})`).join('\n')}`
      : '';
    const out = await this.exec({
      system: req.system,
      prompt: conversation + pictures,
      schema: req.schema,
      model: req.model,
      effort: req.effort,
      tools: images.length ? ['Read'] : [],
      workdir: req.workdir,
      copyIn: images.map((img, i) => ({ path: img.path, name: `${i + 1}-${basename(img.path)}` })),
      signal: req.signal,
    });
    return { text: out.text, data: out.data, usage: out.usage, model: req.model };
  }

  async run(req: AgentRequest): Promise<AgentResult> {
    const out = await this.exec({
      prompt: req.task,
      schema: req.schema,
      model: req.model,
      effort: req.effort,
      tools: req.tools,
      maxTurns: req.maxTurns,
      workdir: req.workdir,
      signal: req.signal,
    });
    return { text: out.text, data: out.data, usage: out.usage, turns: out.turns };
  }

  /** The CLI arguments of a call (exported for tests through the stub executable). */
  args(spec: Pick<RunSpec, 'system' | 'schema' | 'model' | 'effort' | 'tools' | 'maxTurns'>): string[] {
    const args = ['-p', '--output-format', 'json', '--model', spec.model, '--tools', spec.tools.join(','), '--no-session-persistence', '--strict-mcp-config'];
    if (spec.tools.length) args.push('--allowedTools', spec.tools.join(','));
    if (spec.schema) args.push('--json-schema', JSON.stringify(spec.schema.schema));
    if (spec.system) args.push('--system-prompt', spec.system);
    if (spec.effort) args.push('--effort', spec.effort);
    // Agent runs only (hidden CLI option; check it when the agent stages land).
    if (spec.maxTurns) args.push('--max-turns', String(spec.maxTurns));
    return args;
  }

  private async exec(spec: RunSpec): Promise<{ text: string; data?: unknown; usage: Usage; turns?: number }> {
    const token = this.env.CLAUDE_CODE_OAUTH_TOKEN;
    if (!token) throw new ProviderError(this.name, 'CLAUDE_CODE_OAUTH_TOKEN is not set (run `claude setup-token` and store the token as a secret)');
    await mkdir(this.tmpRoot, { recursive: true });
    const base = await mkdtemp(join(this.tmpRoot, 'cf-claude-'));
    try {
      const home = join(base, 'home');
      const work = spec.workdir ?? join(base, 'work');
      await mkdir(home, { recursive: true });
      await mkdir(work, { recursive: true });
      if (spec.copyIn?.length) {
        await mkdir(join(work, 'inputs'), { recursive: true });
        for (const f of spec.copyIn) await copyFile(f.path, join(work, 'inputs', f.name));
      }
      const env: Record<string, string> = {
        PATH: this.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: home,
        LANG: this.env.LANG ?? 'C.UTF-8',
        TZ: this.env.TZ ?? 'UTC',
        CLAUDE_CODE_OAUTH_TOKEN: token,
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      };
      const { stdout, stderr, code } = await this.spawn(this.args(spec), spec.prompt, work, env, spec.signal);
      return this.parse(stdout, stderr, code, Boolean(spec.schema));
    } finally {
      await rm(base, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private spawn(args: string[], input: string, cwd: string, env: Record<string, string>, signal?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(this.command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        reject(new ProviderError(this.name, `cannot start ${this.command}: ${String(err)}`));
        return;
      }
      let stdout = '';
      let stderr = '';
      let done = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = (why: string) => {
        if (done) return;
        done = true;
        child.kill('SIGTERM');
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
        killTimer.unref?.();
        reject(new ProviderError(this.name, why));
      };
      const timer = setTimeout(() => stop(`timed out after ${Math.round(this.timeoutMs / 1000)} s`), this.timeoutMs);
      const onAbort = () => stop('cancelled');
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout += d));
      child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-STDERR_TAIL)));
      child.on('error', (err: NodeJS.ErrnoException) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(new ProviderError(this.name, err.code === 'ENOENT' ? `${this.command} not found on PATH` : `cannot start ${this.command}: ${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        signal?.removeEventListener('abort', onAbort);
        if (done) return;
        done = true;
        resolve({ stdout, stderr, code });
      });
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
  }

  private parse(stdout: string, stderr: string, code: number | null, structured: boolean): { text: string; data?: unknown; usage: Usage; turns?: number } {
    let out: CliResult | undefined;
    try {
      // The JSON result is the last non-empty line (older versions printed it alone).
      const line = stdout.trim().split('\n').filter(Boolean).at(-1) ?? '';
      out = JSON.parse(line) as CliResult;
    } catch {
      out = undefined;
    }
    const tail = (s: string) => s.trim().slice(-500) || '(no output)';
    if (!out || typeof out !== 'object') {
      throw new ProviderError(this.name, `${this.command} exited with code ${code} and no JSON result: ${tail(stderr || stdout)}`);
    }
    const usage: Usage = {
      inputTokens: (out.usage?.input_tokens ?? 0) + (out.usage?.cache_creation_input_tokens ?? 0) + (out.usage?.cache_read_input_tokens ?? 0),
      outputTokens: out.usage?.output_tokens,
      costUsd: typeof out.total_cost_usd === 'number' ? out.total_cost_usd : undefined,
    };
    if (out.is_error || (out.subtype && out.subtype !== 'success') || code !== 0) {
      const err = new ProviderError(this.name, `Claude Code failed (${out.subtype ?? `exit ${code}`}): ${tail(out.result ?? stderr)}`);
      (err as ProviderError & { usage?: Usage }).usage = usage;
      throw err;
    }
    const text = out.result ?? '';
    let data: unknown = out.structured_output;
    if (data === undefined && structured) {
      try {
        data = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, ''));
      } catch {
        throw new ProviderError(this.name, 'Claude Code returned no structured output');
      }
    }
    return { text, data, usage, turns: out.num_turns };
  }
}
