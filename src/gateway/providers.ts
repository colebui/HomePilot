import { readFileSync, existsSync } from 'node:fs';
import { z } from 'zod';
import type { FetchLike } from '../models/openrouter.js';
import { DEFAULT_DIALECT, type OpenAIDialect } from './openai.js';

export type ProviderName = 'anthropic' | 'openai' | 'google' | 'deepseek' | 'openrouter' | 'mock';

/** An upstream the gateway can send requests to. */
export interface ProviderDef {
  name: ProviderName;
  label: string;
  /** The request format it speaks. */
  format: 'anthropic' | 'openai';
  baseUrl: string;
  /** KeyRing label of the API key it spends from. */
  keyLabel: string;
  via: 'direct' | 'openrouter' | 'mock';
  /** Default rule for which catalog ids it serves (the model map file can add or remove some). */
  serves: (canonical: string) => boolean;
  /** Default rule for the provider's own name for a catalog id. */
  nativeId: (canonical: string) => string;
  dialect: OpenAIDialect;
  /** Where to check that the model map is right. */
  docsUrl: string;
}

const strip = (prefix: string) => (id: string) => id.slice(prefix.length);

export const PROVIDERS: Record<ProviderName, ProviderDef> = {
  anthropic: {
    name: 'anthropic',
    label: 'Anthropic',
    format: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    keyLabel: 'anthropic:default',
    via: 'direct',
    serves: (id) => id.startsWith('anthropic/'),
    // OpenRouter writes versions with dots (claude-sonnet-5.5); Anthropic uses dashes (claude-sonnet-5-5).
    nativeId: (id) => id.slice('anthropic/'.length).replace(/\./g, '-'),
    dialect: DEFAULT_DIALECT,
    docsUrl: 'https://platform.claude.com/docs/en/about-claude/models/overview',
  },
  openai: {
    name: 'openai',
    label: 'OpenAI',
    format: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    keyLabel: 'openai:default',
    via: 'direct',
    serves: (id) => id.startsWith('openai/'),
    nativeId: strip('openai/'),
    dialect: { maxTokensField: 'max_completion_tokens', reasoning: 'effort', cacheControl: false, schema: 'standard' },
    docsUrl: 'https://platform.openai.com/docs/models',
  },
  google: {
    name: 'google',
    label: 'Google Gemini',
    format: 'openai',
    // Gemini's OpenAI-compatible endpoint (checked against ai.google.dev/gemini-api/docs/openai, 2026-12-10).
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    keyLabel: 'google:default',
    via: 'direct',
    serves: (id) => id.startsWith('google/') && !id.includes('nano-banana'),
    nativeId: strip('google/'),
    dialect: { maxTokensField: 'max_tokens', reasoning: 'effort', cacheControl: false, schema: 'gemini' },
    docsUrl: 'https://ai.google.dev/gemini-api/docs/models',
  },
  deepseek: {
    name: 'deepseek',
    label: 'DeepSeek',
    format: 'openai',
    baseUrl: 'https://api.deepseek.com/v1',
    keyLabel: 'deepseek:default',
    via: 'direct',
    serves: (id) => id.startsWith('deepseek/'),
    nativeId: strip('deepseek/'),
    dialect: DEFAULT_DIALECT,
    docsUrl: 'https://api-docs.deepseek.com/quick_start/pricing',
  },
  openrouter: {
    name: 'openrouter',
    label: 'OpenRouter',
    format: 'openai',
    baseUrl: 'https://openrouter.ai/api/v1',
    keyLabel: 'openrouter:default',
    via: 'openrouter',
    serves: () => true,
    nativeId: (id) => id,
    dialect: { maxTokensField: 'max_tokens', reasoning: 'openrouter', cacheControl: true, schema: 'standard' },
    docsUrl: 'https://openrouter.ai/models',
  },
  mock: {
    name: 'mock',
    label: 'Demo (simulated)',
    format: 'openai',
    baseUrl: 'http://mock.invalid/v1',
    keyLabel: 'mock',
    via: 'mock',
    serves: () => true,
    nativeId: (id) => id,
    dialect: DEFAULT_DIALECT,
    docsUrl: '',
  },
};

/** Direct providers are tried before OpenRouter: same price, no credit fee, one less hop. */
export const PROVIDER_ORDER: ProviderName[] = ['anthropic', 'openai', 'google', 'deepseek', 'openrouter'];

/**
 * The model map: corrections to the default native-id rules, in a committed JSON file. A value of
 * null means "this provider does not serve this model". `verified` lists ids checked against the
 * provider's own model list (`homepilot gateway models --check` on a machine with the keys).
 */
const ModelMapSchema = z.object({
  note: z.string().optional(),
  models: z.record(z.string(), z.record(z.string(), z.string().nullable())).default({}),
  verified: z.record(z.string(), z.array(z.string())).default({}),
});
export type ModelMap = z.infer<typeof ModelMapSchema>;

export function loadModelMap(path: string): { map: ModelMap; error?: string } {
  const empty: ModelMap = { models: {}, verified: {} };
  if (!existsSync(path)) return { map: empty };
  try {
    const parsed = ModelMapSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) return { map: empty, error: `model map ${path} is invalid: ${parsed.error.issues[0]?.message ?? 'bad shape'}` };
    return { map: parsed.data };
  } catch (err) {
    return { map: empty, error: `model map ${path} could not be read: ${err instanceof Error ? err.message : 'unknown error'}` };
  }
}

export interface Endpoint {
  provider: ProviderDef;
  /** The catalog id (OpenRouter style), used for prices, rankings and the checklist. */
  model: string;
  /** What the provider calls it. */
  nativeModel: string;
  verified: boolean;
}

/** Which providers can serve a model right now, in the order to try them. */
export class ProviderSet {
  constructor(
    private readonly opts: {
      map: ModelMap;
      /** Returns the API key for a KeyRing label, or undefined. */
      secret: (keyLabel: string) => string | undefined;
      /** Test and self-hosting hook: replace a provider's base URL. */
      baseUrls?: Partial<Record<ProviderName, string>>;
      fetch?: FetchLike;
      /** Demo mode: every model is served by the simulated provider. */
      mock?: boolean;
      /** Providers switched off by configuration. */
      disabled?: ProviderName[];
    },
  ) {}

  get fetch(): FetchLike {
    return this.opts.fetch ?? (globalThis.fetch as FetchLike);
  }

  get mock(): boolean {
    return this.opts.mock === true;
  }

  baseUrl(p: ProviderDef): string {
    return (this.opts.baseUrls?.[p.name] ?? p.baseUrl).replace(/\/+$/, '');
  }

  key(p: ProviderDef): string | undefined {
    if (p.name === 'mock') return 'mock';
    return this.opts.secret(p.keyLabel);
  }

  /** Providers with a key, in preference order. */
  available(): ProviderDef[] {
    if (this.opts.mock) return [PROVIDERS.mock];
    const off = new Set(this.opts.disabled ?? []);
    return PROVIDER_ORDER.map((n) => PROVIDERS[n]).filter((p) => !off.has(p.name) && this.key(p));
  }

  nativeId(p: ProviderDef, model: string): string | null {
    const override = this.opts.map.models[model]?.[p.name];
    if (override !== undefined) return override;
    return p.serves(model) ? p.nativeId(model) : null;
  }

  endpointsFor(model: string): Endpoint[] {
    const out: Endpoint[] = [];
    for (const p of this.available()) {
      const native = this.nativeId(p, model);
      if (!native) continue;
      out.push({ provider: p, model, nativeModel: native, verified: p.name === 'openrouter' || p.name === 'mock' || (this.opts.map.verified[p.name] ?? []).includes(native) });
    }
    return out;
  }

  /** Maps a provider-native id (what Claude Code sends, e.g. claude-sonnet-5-5) back to a catalog id. */
  canonicalFor(nativeOrCanonical: string, catalogIds: string[]): string | undefined {
    if (catalogIds.includes(nativeOrCanonical)) return nativeOrCanonical;
    const wanted = nativeOrCanonical.toLowerCase().replace(/\[1m\]$/, '');
    for (const id of catalogIds) {
      for (const name of PROVIDER_ORDER) {
        const native = this.nativeId(PROVIDERS[name], id);
        if (native && native.toLowerCase() === wanted && name !== 'openrouter') return id;
      }
    }
    return undefined;
  }
}
