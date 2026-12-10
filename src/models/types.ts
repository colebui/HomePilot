export type TaskClass = 'fast' | 'balanced' | 'premium';

export type ErrorCategory =
  | 'timeout'
  | 'rate_limit'
  | 'auth'
  | 'server'
  | 'network'
  | 'bad_request'
  | 'insufficient_credits'
  | 'invalid_output'
  | 'unknown';

export interface ModelRequest {
  model: string;
  system?: string;
  prompt: string;
  maxOutputTokens: number;
  /** Ask the provider for a JSON object response where supported. */
  json?: boolean;
  signal?: AbortSignal;
  /** Stream the answer so time to first token can be measured. Providers that cannot stream ignore it. */
  stream?: boolean;
  /** Output kinds wanted. Include 'image' to ask an image-capable model for pictures. */
  modalities?: ('text' | 'image')[];
}

export interface ModelUsage {
  /** Total prompt tokens, INCLUDING any served from cache. */
  inputTokens: number;
  outputTokens: number;
  /** Subset of inputTokens read from the provider's prompt cache. */
  cachedTokens: number;
}

export interface ModelResponse {
  text: string;
  /** Exact model identifier the provider says served the request. */
  model: string;
  usage: ModelUsage;
  /** Amount the provider says it charged, in USD. Undefined when the provider does not report it. */
  reportedCostUsd?: number;
  /** Generated images as data: URLs (image-capable models only). */
  images?: string[];
  /**
   * Timing the provider measured itself. ttftMs is set when the answer was streamed. A mock
   * provider sets both so demo analytics have realistic shape.
   */
  timing?: { ttftMs?: number; totalMs?: number };
  /** Provider's id for this generation (OpenRouter: usable with GET /generation). */
  generationId?: string;
  /** The upstream provider that served the request, when a router such as OpenRouter says. */
  upstreamProvider?: string;
  finishReason?: string;
}

export interface ModelProvider {
  readonly name: string;
  /** How the request reached the model. 'mock' never leaves this machine. */
  readonly via: 'openrouter' | 'direct' | 'mock';
  /** Which API key this provider spends from, e.g. "openrouter:default". Never the key itself. */
  readonly keyLabel?: string;
  complete(req: ModelRequest): Promise<ModelResponse>;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly category: ErrorCategory,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}
