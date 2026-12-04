/**
 * Provider `openai-agent`: an agent as a tool-use loop over the OpenAI Responses API (official
 * `openai` SDK). Needs env OPENAI_API_KEY.
 *
 *   task (+ pictures) -> model -> function calls -> the stage's tools run -> outputs back -> ...
 *
 * - The tools are the stage's (AgentRequest.toolset), e.g. read_file / write_file scoped to a
 *   job sandbox and `snap`, whose output may include pictures (rendered cards) that go back to
 *   the model as image inputs. The provider itself touches no file and never gives the model
 *   anything from its environment: the API key stays in the SDK client.
 * - Stateless (`store: false`): the whole conversation is sent each turn, reasoning items
 *   included as encrypted content; OpenAI's prompt cache makes the repeated prefix cheap
 *   (usage.cachedInputTokens, priced at `cachedInput`).
 * - Limits: `maxTurns` model calls, the provider's `timeoutSec` for the whole run, `maxUsd`
 *   (usage priced by the runtime). Before a limit is hit the loop sends one wrap-up turn: when
 *   the next turn is the last one, the priced usage passed 80% of `maxUsd` or 85% of the time
 *   is gone, a user message tells the model to stop and answer, and the request carries
 *   `tool_choice: none` (tools stay defined so the history stays valid). Only if that turn
 *   still gives no answer, or a turn passes `maxUsd` with tool calls, or the deadline passes,
 *   the run fails with an error carrying the usage so far (for the ledger).
 * - Parallel tool calls are allowed (many independent writes take one turn); the calls of a
 *   turn run one after another, in order.
 * - The final answer is the first turn without function calls; with `schema` it is
 *   structured output (`text.format = json_schema`, strict).
 */
import { readFile } from 'node:fs/promises';
import { isPermanentStatus, ProviderError, type AgentProvider, type AgentRequest, type AgentResult, type AgentTool, type AgentToolOutput, type Usage } from '../types.ts';
import { assertStrictSchema } from './strict-schema.ts';

/** The part of the SDK client the loop uses (tests pass a stub). */
export interface ResponsesClient {
  responses: {
    create(body: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<AgentResponse>;
  };
}

/** The fields of a Responses API answer the loop reads. */
export interface AgentResponse {
  status?: string | null;
  incomplete_details?: { reason?: string } | null;
  output: ({ type: string } & Record<string, unknown>)[];
  output_text?: string;
  model?: string;
  usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } | null } | null;
}

export interface OpenAiAgentOptions {
  name: string;
  /** Whole run, ms. */
  timeoutMs: number;
  env?: Record<string, string | undefined>;
  baseURL?: string;
  /** Default turns when the step sets none. */
  maxTurns?: number;
  /** A client instead of the SDK's (tests). */
  client?: ResponsesClient;
  /** Custom fetch for the SDK client (tests). */
  fetch?: typeof fetch;
}

/** Longest tool output text sent back to the model, characters. */
const MAX_TOOL_TEXT = 60_000;
const DEFAULT_TURNS = 30;
/** Share of maxUsd (priced usage so far) after which the next turn is the wrap-up turn. */
const WRAP_UP_COST_SHARE = 0.8;
/** Share of the run's timeout after which the next turn is the wrap-up turn. */
const WRAP_UP_TIME_SHARE = 0.85;

/** The user message of the wrap-up turn. */
function wrapUpText(reason: 'turns' | 'cost' | 'time'): string {
  const limit = reason === 'turns' ? 'the turn limit' : reason === 'cost' ? 'the cost cap' : 'the time limit';
  return `You have reached ${limit} of this run. Stop calling tools now (tool calls are disabled for this turn) and answer with the JSON summary at once, about the files as they are on disk. List in warnings, in Polish, what is unfinished or not checked.`;
}

export class OpenAiAgentProvider implements AgentProvider {
  readonly name: string;
  private readonly opts: OpenAiAgentOptions;
  private client: ResponsesClient | undefined;

  constructor(opts: OpenAiAgentOptions) {
    this.name = opts.name;
    this.opts = opts;
    this.client = opts.client;
  }

  private async getClient(): Promise<ResponsesClient> {
    if (this.client) return this.client;
    const apiKey = (this.opts.env ?? process.env).OPENAI_API_KEY;
    if (!apiKey) throw new ProviderError(this.name, 'OPENAI_API_KEY is not set');
    const { default: OpenAI } = await import('openai');
    // Per request: the run's own deadline (below) is the real limit.
    const client = new OpenAI({ apiKey, timeout: this.opts.timeoutMs, maxRetries: 2, baseURL: this.opts.baseURL, fetch: this.opts.fetch });
    this.client = client as unknown as ResponsesClient;
    return this.client;
  }

  async run(req: AgentRequest): Promise<AgentResult> {
    // A schema OpenAI would refuse fails here, before anything is paid.
    if (req.schema) assertStrictSchema(req.schema, this.name);
    const client = await this.getClient();
    const tools = new Map((req.toolset ?? []).map((t) => [t.name, t]));
    const usage: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    const maxTurns = req.maxTurns ?? this.opts.maxTurns ?? DEFAULT_TURNS;
    const fail = (message: string, permanent = false): never => {
      const err = new ProviderError(this.name, message, { permanent }) as ProviderError & { usage?: Usage };
      err.usage = { ...usage };
      throw err;
    };

    // One deadline for the whole run; the job's signal cancels too.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.opts.timeoutMs);
    timer.unref?.();
    const signal = req.signal ? AbortSignal.any([req.signal, deadline.signal]) : deadline.signal;
    const stopped = () => (req.signal?.aborted ? 'cancelled' : `timed out after ${Math.round(this.opts.timeoutMs / 1000)} s`);

    try {
      const pictures = await Promise.all((req.images ?? []).map(async (img) => imageInput(await readFile(img.path), img.mediaType)));
      const input: Record<string, unknown>[] = [{ role: 'user', content: [{ type: 'input_text', text: req.task }, ...pictures] }];
      const toolDefs = [...tools.values()].map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }));

      const started = Date.now();
      const nearCap = () => req.maxUsd !== undefined && req.costOf !== undefined && req.costOf(usage) > WRAP_UP_COST_SHARE * req.maxUsd;
      const nearDeadline = () => Date.now() - started > WRAP_UP_TIME_SHARE * this.opts.timeoutMs;
      // Why the run is wrapping up: the turn limit, the cost cap or the deadline.
      let wrapUp: 'turns' | 'cost' | 'time' | undefined;

      for (let turn = 1; turn <= maxTurns; turn++) {
        if (signal.aborted) fail(stopped());
        if (!wrapUp) {
          // A one-turn run has no work to wrap up: its only turn keeps the tools.
          wrapUp = turn === maxTurns && maxTurns > 1 ? 'turns' : nearCap() ? 'cost' : nearDeadline() ? 'time' : undefined;
          if (wrapUp) {
            input.push({ role: 'user', content: [{ type: 'input_text', text: wrapUpText(wrapUp) }] });
            req.progress?.('Agent kończy pracę (limit)…');
          }
        }
        let res: AgentResponse;
        try {
          res = await client.responses.create(
            {
              model: req.model,
              ...(req.system ? { instructions: req.system } : {}),
              input,
              // The tools stay defined on the wrap-up turn so the history stays valid; tool_choice none forbids new calls.
              ...(toolDefs.length ? { tools: toolDefs, parallel_tool_calls: true, ...(wrapUp ? { tool_choice: 'none' } : {}) } : {}),
              ...(req.schema ? { text: { format: { type: 'json_schema', name: req.schema.name, schema: req.schema.schema, strict: true } } } : {}),
              ...(req.effort ? { reasoning: { effort: req.effort } } : {}),
              store: false,
              include: ['reasoning.encrypted_content'],
            },
            { signal },
          );
        } catch (err) {
          if (signal.aborted) fail(stopped());
          fail(`OpenAI request failed: ${err instanceof Error ? err.message : String(err)}`, isPermanentStatus((err as { status?: unknown }).status));
          throw err; // unreachable
        }
        usage.inputTokens! += res.usage?.input_tokens ?? 0;
        usage.cachedInputTokens! += res.usage?.input_tokens_details?.cached_tokens ?? 0;
        usage.outputTokens! += res.usage?.output_tokens ?? 0;
        if (res.status && res.status !== 'completed') {
          fail(`OpenAI response ${res.status}${res.incomplete_details?.reason ? ` (${res.incomplete_details.reason})` : ''}`);
        }

        const calls = res.output.filter((o) => o.type === 'function_call');
        if (!calls.length) {
          // A final answer is kept even if this turn passed the cap: it is paid for already.
          const text = res.output_text ?? outputText(res.output);
          let data: unknown;
          if (req.schema) {
            try {
              data = JSON.parse(text);
            } catch {
              fail('the agent gave no valid JSON answer');
            }
          }
          return { text, data, usage, turns: turn };
        }
        if (req.maxUsd !== undefined && req.costOf && req.costOf(usage) > req.maxUsd) {
          fail(`stopped at the cost cap of ${req.maxUsd.toFixed(2)} USD after ${turn} turn(s)`);
        }
        // The wrap-up turn was the last chance.
        if (wrapUp === 'turns') fail(`no final answer after ${turn} turns`);
        if (wrapUp === 'cost') fail(`stopped at the cost cap of ${req.maxUsd!.toFixed(2)} USD after ${turn} turn(s): no final answer`);
        if (wrapUp === 'time') fail(`timed out after ${Math.round(this.opts.timeoutMs / 1000)} s: no final answer`);
        input.push(...res.output);
        // Parallel calls of one turn run one after another, in order.
        for (const call of calls) {
          const name = String(call.name ?? '');
          const out = await runTool(tools.get(name), name, String(call.arguments ?? ''), signal, req.progress);
          input.push({ type: 'function_call_output', call_id: call.call_id, output: toolOutput(out) });
        }
      }
      return fail(`no final answer after ${maxTurns} turns`);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Runs one tool call; every problem becomes a text the model can react to. */
async function runTool(tool: AgentTool | undefined, name: string, rawArgs: string, signal: AbortSignal, progress?: (m: string) => void): Promise<AgentToolOutput> {
  if (!tool) return { text: `error: unknown tool "${name}"` };
  let args: Record<string, unknown>;
  try {
    const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('arguments must be a JSON object');
    args = parsed as Record<string, unknown>;
  } catch (err) {
    return { text: `error: invalid arguments: ${err instanceof Error ? err.message : String(err)}` };
  }
  progress?.(toolLabel(name, args));
  try {
    return await tool.run(args, signal);
  } catch (err) {
    if (signal.aborted) throw err;
    return { text: `error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Polish progress line of a tool call. */
function toolLabel(name: string, args: Record<string, unknown>): string {
  const path = typeof args.path === 'string' ? ` ${args.path}` : '';
  if (name === 'write_file') return `Agent zapisuje${path}…`;
  if (name === 'read_file') return `Agent czyta${path}…`;
  if (name === 'list_files') return 'Agent przegląda pliki…';
  if (name === 'snap') return 'Agent renderuje podgląd…';
  return `Agent: ${name}${path}`;
}

function imageInput(data: Buffer, mediaType: string): Record<string, unknown> {
  return { type: 'input_image', detail: 'high', image_url: `data:${mediaType};base64,${data.toString('base64')}` };
}

/** A tool result as function_call_output: a string, or text plus pictures. */
function toolOutput(out: AgentToolOutput): string | Record<string, unknown>[] {
  const text = out.text.length > MAX_TOOL_TEXT ? `${out.text.slice(0, MAX_TOOL_TEXT)}\n[... truncated]` : out.text;
  if (!out.images?.length) return text;
  return [{ type: 'input_text', text }, ...out.images.map((img) => imageInput(img.data, img.mediaType))];
}

/** Text of the output messages (when the SDK's output_text helper is absent). */
function outputText(output: AgentResponse['output']): string {
  const parts: string[] = [];
  for (const item of output) {
    if (item.type !== 'message' || !Array.isArray(item.content)) continue;
    for (const c of item.content as { type?: string; text?: string }[]) if (c.type === 'output_text' && typeof c.text === 'string') parts.push(c.text);
  }
  return parts.join('');
}
