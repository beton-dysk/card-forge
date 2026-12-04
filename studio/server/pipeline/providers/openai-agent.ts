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
 *   (usage priced by the runtime). Hitting one is an error carrying the usage so far.
 * - The final answer is the first turn without function calls; with `schema` it is
 *   structured output (`text.format = json_schema`, strict).
 */
import { readFile } from 'node:fs/promises';
import { ProviderError, type AgentProvider, type AgentRequest, type AgentResult, type AgentTool, type AgentToolOutput, type Usage } from '../types.ts';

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
const DEFAULT_TURNS = 24;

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
    const client = await this.getClient();
    const tools = new Map((req.toolset ?? []).map((t) => [t.name, t]));
    const usage: Usage = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
    const maxTurns = req.maxTurns ?? this.opts.maxTurns ?? DEFAULT_TURNS;
    const fail = (message: string): never => {
      const err = new ProviderError(this.name, message) as ProviderError & { usage?: Usage };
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

      for (let turn = 1; turn <= maxTurns; turn++) {
        if (signal.aborted) fail(stopped());
        let res: AgentResponse;
        try {
          res = await client.responses.create(
            {
              model: req.model,
              ...(req.system ? { instructions: req.system } : {}),
              input,
              ...(toolDefs.length ? { tools: toolDefs, parallel_tool_calls: false } : {}),
              ...(req.schema ? { text: { format: { type: 'json_schema', name: req.schema.name, schema: req.schema.schema, strict: true } } } : {}),
              ...(req.effort ? { reasoning: { effort: req.effort } } : {}),
              store: false,
              include: ['reasoning.encrypted_content'],
            },
            { signal },
          );
        } catch (err) {
          if (signal.aborted) fail(stopped());
          fail(`OpenAI request failed: ${err instanceof Error ? err.message : String(err)}`);
          throw err; // unreachable
        }
        usage.inputTokens! += res.usage?.input_tokens ?? 0;
        usage.cachedInputTokens! += res.usage?.input_tokens_details?.cached_tokens ?? 0;
        usage.outputTokens! += res.usage?.output_tokens ?? 0;
        if (res.status && res.status !== 'completed') {
          fail(`OpenAI response ${res.status}${res.incomplete_details?.reason ? ` (${res.incomplete_details.reason})` : ''}`);
        }
        if (req.maxUsd !== undefined && req.costOf && req.costOf(usage) > req.maxUsd) {
          fail(`stopped at the cost cap of ${req.maxUsd.toFixed(2)} USD after ${turn} turn(s)`);
        }

        const calls = res.output.filter((o) => o.type === 'function_call');
        if (!calls.length) {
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
        if (turn === maxTurns) break;
        input.push(...res.output);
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
