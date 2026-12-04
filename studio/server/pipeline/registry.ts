/**
 * Registry: names -> implementations. Provider *types* (the `type:` of a provider in the
 * config) map to factories; stage ids map to Stage objects. The config picks among them, so
 * a new vendor or stage is one registration here plus config, never a change to callers.
 */
import type { ProviderConfig } from './config.ts';
import { ClaudeCodeProvider } from './providers/claude-code.ts';
import { FakeProvider } from './providers/fake.ts';
import { OpenAiAgentProvider } from './providers/openai-agent.ts';
import { OpenAiImageProvider } from './providers/openai-image.ts';
import { OpenAiTextProvider } from './providers/openai-text.ts';
import type { AgentProvider, ImageProvider, Stage, TextProvider } from './types.ts';

export interface ProviderEnv {
  env: Record<string, string | undefined>;
  /** Parent of per-call temporary directories. */
  tmpRoot?: string;
}

/** What a provider type can do; a factory returns one object with the matching methods. */
export interface ProviderFactory {
  capabilities: readonly ('text' | 'image' | 'agent')[];
  create(name: string, config: ProviderConfig, env: ProviderEnv): Partial<TextProvider & ImageProvider & AgentProvider> & { name: string };
}

export class Registry {
  private readonly factories = new Map<string, ProviderFactory>();
  private readonly stages = new Map<string, Stage>();
  private readonly instances = new Map<string, { key: string; provider: ReturnType<ProviderFactory['create']> }>();
  private readonly env: ProviderEnv;

  constructor(env: ProviderEnv) {
    this.env = env;
  }

  registerProviderType(type: string, factory: ProviderFactory): this {
    this.factories.set(type, factory);
    return this;
  }

  registerStage(stage: Stage): this {
    this.stages.set(stage.id, stage);
    return this;
  }

  providerTypes(): Set<string> {
    return new Set(this.factories.keys());
  }

  stageIds(): Set<string> {
    return new Set(this.stages.keys());
  }

  stage(id: string): Stage {
    const s = this.stages.get(id);
    if (!s) throw new Error(`unknown stage "${id}"`);
    return s;
  }

  /** The provider instance for a configured name (re-created when its config changes). */
  private instance(name: string, config: ProviderConfig, capability: 'text' | 'image' | 'agent') {
    const factory = this.factories.get(config.type);
    if (!factory) throw new Error(`unknown provider type "${config.type}"`);
    if (!factory.capabilities.includes(capability)) throw new Error(`provider "${name}" (${config.type}) cannot do ${capability}`);
    const key = JSON.stringify(config);
    const cached = this.instances.get(name);
    if (cached?.key === key) return cached.provider;
    const provider = factory.create(name, config, this.env);
    this.instances.set(name, { key, provider });
    return provider;
  }

  text(name: string, config: ProviderConfig): TextProvider {
    return this.instance(name, config, 'text') as TextProvider;
  }

  image(name: string, config: ProviderConfig): ImageProvider {
    return this.instance(name, config, 'image') as ImageProvider;
  }

  agent(name: string, config: ProviderConfig): AgentProvider {
    return this.instance(name, config, 'agent') as AgentProvider;
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The built-in provider types. */
export const PROVIDER_TYPES: Record<string, ProviderFactory> = {
  'claude-code': {
    capabilities: ['text', 'agent'],
    create: (name, c, e) => new ClaudeCodeProvider({ name, command: str(c.options.command), timeoutMs: c.timeoutSec * 1000, env: e.env, tmpRoot: e.tmpRoot }),
  },
  'openai-text': {
    capabilities: ['text'],
    create: (name, c, e) => new OpenAiTextProvider({ name, timeoutMs: c.timeoutSec * 1000, env: e.env, baseURL: str(c.options.baseURL) }),
  },
  'openai-agent': {
    capabilities: ['agent'],
    create: (name, c, e) => new OpenAiAgentProvider({ name, timeoutMs: c.timeoutSec * 1000, env: e.env, baseURL: str(c.options.baseURL) }),
  },
  'openai-image': {
    capabilities: ['image'],
    create: (name, c, e) => new OpenAiImageProvider({ name, timeoutMs: c.timeoutSec * 1000, env: e.env, baseURL: str(c.options.baseURL) }),
  },
  /** Stages that work in the studio process (vectorize); never called as a provider. */
  local: {
    capabilities: [],
    create: (name) => ({ name }),
  },
  fake: {
    capabilities: ['text', 'image', 'agent'],
    create: (name, c) => new FakeProvider({ name, options: c.options }),
  },
};

/** A registry with the built-in provider types and the given stages. */
export function createRegistry(env: ProviderEnv, stages: Stage[]): Registry {
  const r = new Registry(env);
  for (const [type, f] of Object.entries(PROVIDER_TYPES)) r.registerProviderType(type, f);
  for (const s of stages) r.registerStage(s);
  return r;
}
