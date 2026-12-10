import { z } from 'zod';
import type { ModelPrice } from './pricing.js';
import { ProviderError, type ModelProvider, type ModelRequest, type ModelResponse } from './types.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// Lenient on purpose: providers add fields over time. Only what we use is validated.
const UsageSchema = z
  .object({
    prompt_tokens: z.number().optional(),
    completion_tokens: z.number().optional(),
    cost: z.number().nullable().optional(),
    prompt_tokens_details: z.object({ cached_tokens: z.number().nullable().optional() }).loose().nullable().optional(),
  })
  .loose();

const ImageSchema = z.object({ image_url: z.object({ url: z.string() }).loose() }).loose();

const ChatResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  provider: z.string().optional(),
  choices: z
    .array(
      z
        .object({
          message: z.object({ content: z.string().nullable().optional(), images: z.array(ImageSchema).nullable().optional() }).loose(),
          finish_reason: z.string().nullable().optional(),
        })
        .loose(),
    )
    .min(1),
  usage: UsageSchema.optional(),
});

const StreamChunkSchema = z
  .object({
    id: z.string().optional(),
    model: z.string().optional(),
    provider: z.string().optional(),
    error: z.object({ message: z.string().optional(), code: z.union([z.string(), z.number()]).optional() }).loose().optional(),
    choices: z
      .array(
        z
          .object({
            delta: z
              .object({ content: z.string().nullable().optional(), reasoning: z.string().nullable().optional(), images: z.array(ImageSchema).nullable().optional() })
              .loose()
              .optional(),
            finish_reason: z.string().nullable().optional(),
          })
          .loose(),
      )
      .optional(),
    usage: UsageSchema.nullable().optional(),
  })
  .loose();

type Usage = z.infer<typeof UsageSchema>;

function toUsage(usage: Usage | null | undefined): ModelResponse['usage'] {
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? 0,
  };
}

const ModelsResponseSchema = z.object({
  data: z.array(
    z
      .object({
        id: z.string(),
        pricing: z
          .object({
            prompt: z.union([z.string(), z.number()]).optional(),
            completion: z.union([z.string(), z.number()]).optional(),
            input_cache_read: z.union([z.string(), z.number()]).nullable().optional(),
          })
          .loose()
          .optional(),
      })
      .loose(),
  ),
});

function categorize(status: number): { category: ProviderError['category']; retryable: boolean } {
  if (status === 401 || status === 403) return { category: 'auth', retryable: false };
  if (status === 402) return { category: 'insufficient_credits', retryable: false };
  if (status === 408) return { category: 'timeout', retryable: true };
  if (status === 429) return { category: 'rate_limit', retryable: true };
  if (status >= 500) return { category: 'server', retryable: true };
  return { category: 'bad_request', retryable: false };
}

/**
 * OpenRouter chat-completions adapter.
 *
 * Verified against OpenRouter's public docs on 2026-11-16 (usage accounting page): responses
 * include `usage.cost` (amount charged, USD) and `usage.prompt_tokens_details.cached_tokens`
 * without any extra request parameter. In live use since 2026-11-17; the tests use a fake fetch.
 *
 * The API key is only ever placed in the Authorization header. It is never logged or stored.
 */
export class OpenRouterProvider implements ModelProvider {
  readonly name = 'openrouter';
  readonly via = 'openrouter' as const;

  constructor(
    private readonly opts: { apiKey: string; baseUrl?: string; fetch?: FetchLike },
  ) {
    if (!opts.apiKey) throw new ProviderError('OpenRouter API key is missing', 'auth', false);
  }

  private get baseUrl(): string {
    return (this.opts.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  }

  get keyLabel(): string {
    return 'openrouter:default';
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const doFetch = this.opts.fetch ?? (globalThis.fetch as FetchLike);
    const messages: { role: string; content: string }[] = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    messages.push({ role: 'user', content: req.prompt });
    const wantsImage = req.modalities?.includes('image') ?? false;
    // Image output comes back whole, so only text answers are streamed.
    const stream = (req.stream ?? false) && !wantsImage;

    const started = performance.now();
    let res: Response;
    try {
      res = await doFetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.opts.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: req.model,
          messages,
          max_tokens: req.maxOutputTokens,
          ...(req.json ? { response_format: { type: 'json_object' } } : {}),
          ...(req.modalities ? { modalities: req.modalities } : {}),
          ...(stream ? { stream: true, usage: { include: true } } : {}),
        }),
        signal: req.signal,
      });
    } catch (err) {
      if (req.signal?.aborted) throw new ProviderError('request timed out', 'timeout', true);
      // Do not include the underlying error text verbatim: it could echo request details.
      throw new ProviderError(`network error calling OpenRouter (${err instanceof Error ? err.name : 'unknown'})`, 'network', true);
    }

    if (!res.ok) {
      const { category, retryable } = categorize(res.status);
      throw new ProviderError(`OpenRouter returned HTTP ${res.status}`, category, retryable);
    }

    if (stream && res.body && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      return this.readStream(res, req, started);
    }

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new ProviderError('OpenRouter returned a non-JSON body', 'server', true);
    }
    const parsed = ChatResponseSchema.safeParse(body);
    if (!parsed.success) throw new ProviderError('OpenRouter response did not match the expected shape', 'server', true);

    const usage = parsed.data.usage;
    const cost = usage?.cost;
    const choice = parsed.data.choices[0];
    const images = (choice?.message.images ?? []).map((i) => i.image_url.url);
    return {
      text: choice?.message.content ?? '',
      model: parsed.data.model ?? req.model,
      usage: toUsage(usage),
      ...(typeof cost === 'number' ? { reportedCostUsd: cost } : {}),
      ...(images.length ? { images } : {}),
      ...(parsed.data.id ? { generationId: parsed.data.id } : {}),
      ...(parsed.data.provider ? { upstreamProvider: parsed.data.provider } : {}),
      ...(choice?.finish_reason ? { finishReason: choice.finish_reason } : {}),
    };
  }

  /**
   * Read a server-sent-events answer. Time to first token is when the first piece of text (answer
   * or visible reasoning) arrives. OpenRouter sends usage, including cost, in the last chunk.
   */
  private async readStream(res: Response, req: ModelRequest, started: number): Promise<ModelResponse> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    let ttftMs: number | undefined;
    let usage: Usage | null | undefined;
    let model: string | undefined;
    let generationId: string | undefined;
    let upstreamProvider: string | undefined;
    let finishReason: string | undefined;
    const images: string[] = [];

    const handle = (line: string): void => {
      if (!line.startsWith('data:')) return; // comments such as ": OPENROUTER PROCESSING" keep the line open
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') return;
      let json: unknown;
      try {
        json = JSON.parse(data);
      } catch {
        return;
      }
      const chunk = StreamChunkSchema.safeParse(json);
      if (!chunk.success) return;
      const c = chunk.data;
      if (c.error) throw new ProviderError(`OpenRouter stream error${c.error.code !== undefined ? ` (${c.error.code})` : ''}`, 'server', true);
      model ??= c.model;
      generationId ??= c.id;
      upstreamProvider ??= c.provider;
      for (const choice of c.choices ?? []) {
        const piece = choice.delta?.content ?? '';
        if (ttftMs === undefined && (piece || choice.delta?.reasoning)) ttftMs = performance.now() - started;
        text += piece;
        for (const i of choice.delta?.images ?? []) images.push(i.image_url.url);
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
      if (c.usage) usage = c.usage;
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, nl).trimEnd());
          buffer = buffer.slice(nl + 1);
        }
      }
      if (buffer.trim()) handle(buffer.trim());
    } catch (err) {
      if (err instanceof ProviderError) throw err;
      if (req.signal?.aborted) throw new ProviderError('request timed out', 'timeout', true);
      throw new ProviderError('OpenRouter stream was cut off', 'network', true);
    }

    const cost = usage?.cost;
    return {
      text,
      model: model ?? req.model,
      usage: toUsage(usage),
      ...(typeof cost === 'number' ? { reportedCostUsd: cost } : {}),
      ...(images.length ? { images } : {}),
      timing: { ...(ttftMs !== undefined ? { ttftMs } : {}), totalMs: performance.now() - started },
      ...(generationId ? { generationId } : {}),
      ...(upstreamProvider ? { upstreamProvider } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  }
}

const KeyInfoSchema = z.object({
  data: z
    .object({
      label: z.string().nullable().optional(),
      usage: z.number().nullable().optional(),
      limit: z.number().nullable().optional(),
      limit_remaining: z.number().nullable().optional(),
      is_free_tier: z.boolean().nullable().optional(),
    })
    .loose(),
});

export interface OpenRouterKeyInfo {
  /** Credits used by this key so far (USD), as OpenRouter reports. */
  usageUsd: number | null;
  limitUsd: number | null;
  limitRemainingUsd: number | null;
  isFreeTier: boolean | null;
}

/** Ask OpenRouter about the key itself (GET /key): usage and limits. The key is only sent as a header. */
export async function fetchOpenRouterKeyInfo(opts: { apiKey: string; baseUrl?: string; fetch?: FetchLike }): Promise<OpenRouterKeyInfo> {
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const base = (opts.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const res = await doFetch(`${base}/key`, { headers: { Authorization: `Bearer ${opts.apiKey}` } });
  if (!res.ok) throw new ProviderError(`OpenRouter key check returned HTTP ${res.status}`, categorize(res.status).category, false);
  const parsed = KeyInfoSchema.safeParse(await res.json());
  if (!parsed.success) throw new ProviderError('OpenRouter key check did not match the expected shape', 'server', false);
  const d = parsed.data.data;
  return { usageUsd: d.usage ?? null, limitUsd: d.limit ?? null, limitRemainingUsd: d.limit_remaining ?? null, isFreeTier: d.is_free_tier ?? null };
}

/**
 * Fetch current prices from OpenRouter's public model catalog (GET /models).
 * The catalog lists prices as USD per token; we store USD per million tokens.
 */
export async function fetchOpenRouterPrices(opts: {
  baseUrl?: string;
  fetch?: FetchLike;
  nowIso: string;
  /** Only keep these model IDs. Omit to keep every model in the catalog. */
  only?: string[];
}): Promise<ModelPrice[]> {
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const base = (opts.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
  const res = await doFetch(`${base}/models`);
  if (!res.ok) throw new ProviderError(`OpenRouter model catalog returned HTTP ${res.status}`, categorize(res.status).category, false);
  const parsed = ModelsResponseSchema.safeParse(await res.json());
  if (!parsed.success) throw new ProviderError('OpenRouter model catalog did not match the expected shape', 'server', false);

  const want = opts.only ? new Set(opts.only) : undefined;
  const out: ModelPrice[] = [];
  for (const m of parsed.data.data) {
    if (want && !want.has(m.id)) continue;
    const input = Number(m.pricing?.prompt);
    const output = Number(m.pricing?.completion);
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue;
    const cacheRaw = m.pricing?.input_cache_read;
    const cache = cacheRaw === undefined || cacheRaw === null ? null : Number(cacheRaw);
    out.push({
      model: m.id,
      inputPerMTok: input * 1_000_000,
      outputPerMTok: output * 1_000_000,
      cacheReadPerMTok: cache !== null && Number.isFinite(cache) ? cache * 1_000_000 : null,
      source: 'openrouter catalog (live sync)',
      sourceTs: opts.nowIso,
    });
  }
  return out;
}
