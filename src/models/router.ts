import type { z } from 'zod';
import type { Telemetry } from '../telemetry/usage.js';
import { ProviderError, type ErrorCategory, type ModelProvider, type TaskClass } from './types.js';

export interface ClassPolicy {
  /** Primary model first, then fallbacks, in order. */
  models: string[];
  timeoutMs: number;
  maxOutputTokens: number;
  /** Extra attempts per model after the first (so 1 means up to 2 tries per model). */
  maxRetries: number;
}

export interface RouterOptions {
  provider: ModelProvider;
  policy: Record<TaskClass, ClassPolicy>;
  telemetry: Telemetry;
  budget: {
    monthlyUsd: number;
    /** Count simulated (mock) spend toward the ceiling. Used by tests and the demo. */
    includeSimulated?: boolean;
  };
  maxConcurrency: number;
  /** Hard cap on attempts across all models for one request. */
  maxTotalAttempts?: number;
  /** Called after every recorded call so budget alerts can be raised. */
  onCallRecorded?: () => void;
  /** Optional monthly cap for the provider's API key (USD). Undefined or null = no per-key cap. */
  keyLimitUsd?: () => number | null | undefined;
}

export interface StructuredRequest<T> {
  taskClass: TaskClass;
  workflow: string;
  feature: string;
  correlationId: string;
  system?: string;
  prompt: string;
  schema: z.ZodType<T>;
}

export type FailureReason = 'budget_exceeded' | 'all_models_failed' | 'no_models_configured';

export type StructuredResult<T> =
  | { ok: true; value: T; model: string; attempts: number; usedFallback: boolean }
  | { ok: false; reason: FailureReason; attempts: number; errors: { model: string; category: ErrorCategory | 'budget' }[] };

/**
 * A request with an explicit model list, as the auto router and the orchestrator make them.
 * With a schema the output must validate (like completeStructured); without one any non-empty
 * text (or at least one image) counts as an answer.
 */
export interface CompletionRequest<T = unknown> {
  models: string[];
  workflow: string;
  feature: string;
  correlationId: string;
  system?: string;
  prompt: string;
  schema?: z.ZodType<T>;
  /** Recorded in telemetry. Defaults from difficulty: 1-2 fast, 3 balanced, 4-5 premium. */
  taskClass?: TaskClass;
  skill?: string;
  difficulty?: number;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  stream?: boolean;
  modalities?: ('text' | 'image')[];
}

export type CompletionResult<T = unknown> =
  | {
      ok: true;
      text: string;
      value?: T;
      images: string[];
      model: string;
      attempts: number;
      usedFallback: boolean;
      latencyMs: number;
      ttftMs?: number;
    }
  | { ok: false; reason: FailureReason; attempts: number; errors: { model: string; category: ErrorCategory | 'budget' }[] };

export function classForDifficulty(difficulty: number | undefined): TaskClass {
  if (difficulty === undefined || difficulty <= 2) return 'fast';
  return difficulty >= 4 ? 'premium' : 'balanced';
}

/** Pull the first JSON object out of model text (tolerates code fences and chatter). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  try {
    return JSON.parse(body);
  } catch {
    const start = body.indexOf('{');
    const end = body.lastIndexOf('}');
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error('no JSON object found');
  }
}

class Semaphore {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly limit: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

/**
 * Typed model router.
 *
 * - Picks models by task class, with ordered fallbacks.
 * - Validates output against a Zod schema; invalid output is retried within strict caps.
 * - Enforces a per-call timeout, a concurrency limit and a monthly spend ceiling.
 * - Records EVERY attempt (success, bad output, error, budget block) to telemetry.
 * - Never throws for model problems: returns { ok: false } so the caller takes its safe,
 *   deterministic fallback. It only ever returns data. Side effects are the caller's job and
 *   must go through the policy layer, so an inference retry can never repeat a side effect.
 */
export class ModelRouter {
  private readonly sem: Semaphore;
  private readonly maxTotalAttempts: number;

  constructor(private readonly opts: RouterOptions) {
    this.sem = new Semaphore(Math.max(1, opts.maxConcurrency));
    this.maxTotalAttempts = opts.maxTotalAttempts ?? 6;
  }

  get providerName(): string {
    return this.opts.provider.name;
  }

  get providerVia(): ModelProvider['via'] {
    return this.opts.provider.via;
  }

  /** Swap the per-class model lists (auto routing rebuilds them when the allow-list changes). */
  setPolicy(policy: Record<TaskClass, ClassPolicy>): void {
    this.opts.policy = policy;
  }

  get policy(): Readonly<Record<TaskClass, ClassPolicy>> {
    return this.opts.policy;
  }

  private overBudget(): boolean {
    // The model gateway has its own budget, so its traffic does not use up HomePilot's.
    const spent = this.opts.telemetry.monthSpendUsd({ includeSimulated: this.opts.budget.includeSimulated, excludeWorkflow: 'gateway' });
    if (spent >= this.opts.budget.monthlyUsd) return true;
    const keyLimit = this.opts.keyLimitUsd?.();
    const label = this.opts.provider.keyLabel;
    if (keyLimit != null && label) {
      return this.opts.telemetry.monthSpendUsd({ includeSimulated: this.opts.budget.includeSimulated, keyLabel: label }) >= keyLimit;
    }
    return false;
  }

  async completeStructured<T>(req: StructuredRequest<T>): Promise<StructuredResult<T>> {
    const policy = this.opts.policy[req.taskClass];
    if (!policy || policy.models.length === 0) return { ok: false, reason: 'no_models_configured', attempts: 0, errors: [] };
    const res = await this.complete<T>({
      models: policy.models,
      workflow: req.workflow,
      feature: req.feature,
      correlationId: req.correlationId,
      system: req.system,
      prompt: req.prompt,
      schema: req.schema,
      taskClass: req.taskClass,
      timeoutMs: policy.timeoutMs,
      maxOutputTokens: policy.maxOutputTokens,
      maxRetries: policy.maxRetries,
    });
    if (!res.ok) return res;
    return { ok: true, value: res.value as T, model: res.model, attempts: res.attempts, usedFallback: res.usedFallback };
  }

  /** Run one request against an explicit, ordered model list (first = primary). */
  async complete<T = unknown>(req: CompletionRequest<T>): Promise<CompletionResult<T>> {
    return this.sem.run(() => this.run(req));
  }

  private async run<T>(req: CompletionRequest<T>): Promise<CompletionResult<T>> {
    const { provider, telemetry } = this.opts;
    const errors: { model: string; category: ErrorCategory | 'budget' }[] = [];
    let attempts = 0;
    const fallbackPolicy = this.opts.policy.fast;
    const timeoutMs = req.timeoutMs ?? fallbackPolicy?.timeoutMs ?? 20_000;
    const maxOutputTokens = req.maxOutputTokens ?? fallbackPolicy?.maxOutputTokens ?? 1024;
    const maxRetries = req.maxRetries ?? fallbackPolicy?.maxRetries ?? 1;

    if (req.models.length === 0) return { ok: false, reason: 'no_models_configured', attempts, errors };

    const base = {
      correlationId: req.correlationId,
      workflow: req.workflow,
      feature: req.feature,
      taskClass: req.taskClass ?? classForDifficulty(req.difficulty),
      provider: provider.name,
      via: provider.via,
      ...(req.skill ? { skill: req.skill } : {}),
      ...(req.difficulty !== undefined ? { difficulty: req.difficulty } : {}),
      ...(provider.keyLabel ? { keyLabel: provider.keyLabel } : {}),
    };

    for (const [modelIndex, model] of req.models.entries()) {
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        if (attempts >= this.maxTotalAttempts) return { ok: false, reason: 'all_models_failed', attempts, errors };

        // Checked before every attempt, so a retry storm cannot blow through the ceiling.
        if (this.overBudget()) {
          telemetry.recordLlmCall({
            ...base,
            model,
            usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            latencyMs: 0,
            timedOut: false,
            attempt,
            isFallback: modelIndex > 0,
            outcome: 'blocked_budget',
            errorCategory: 'budget',
          });
          errors.push({ model, category: 'budget' });
          this.opts.onCallRecorded?.();
          return { ok: false, reason: 'budget_exceeded', attempts, errors };
        }

        attempts++;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const started = performance.now(); // elapsed-time measurement, not "current time"
        try {
          const res = await provider.complete({
            model,
            system: req.system,
            prompt: req.prompt,
            maxOutputTokens,
            json: req.schema !== undefined,
            signal: controller.signal,
            ...(req.stream ? { stream: true } : {}),
            ...(req.modalities ? { modalities: req.modalities } : {}),
          });
          const latencyMs = res.timing?.totalMs ?? performance.now() - started;
          const ttftMs = res.timing?.ttftMs;
          const images = res.images ?? [];

          let value: T | undefined;
          let valid = false;
          if (req.schema) {
            try {
              const parsed = req.schema.safeParse(extractJson(res.text));
              if (parsed.success) {
                value = parsed.data;
                valid = true;
              }
            } catch {
              valid = false;
            }
          } else {
            valid = res.text.trim().length > 0 || images.length > 0;
          }

          telemetry.recordLlmCall({
            ...base,
            model: res.model,
            usage: res.usage,
            reportedCostUsd: res.reportedCostUsd,
            latencyMs,
            timedOut: false,
            attempt,
            isFallback: modelIndex > 0,
            outcome: valid ? 'ok' : 'invalid_output',
            errorCategory: valid ? undefined : 'invalid_output',
            ...(ttftMs !== undefined ? { ttftMs } : {}),
            ...(res.generationId ? { generationId: res.generationId } : {}),
            ...(res.upstreamProvider ? { upstreamProvider: res.upstreamProvider } : {}),
            ...(res.finishReason ? { finishReason: res.finishReason } : {}),
          });
          this.opts.onCallRecorded?.();

          if (valid) {
            return {
              ok: true,
              text: res.text,
              ...(value !== undefined ? { value } : {}),
              images,
              model: res.model,
              attempts,
              usedFallback: modelIndex > 0,
              latencyMs,
              ...(ttftMs !== undefined ? { ttftMs } : {}),
            };
          }
          errors.push({ model, category: 'invalid_output' });
          // Bad output still cost money; retry within the cap, then fall through to the next model.
        } catch (err) {
          const latencyMs = performance.now() - started;
          const pe =
            err instanceof ProviderError
              ? err
              : new ProviderError(err instanceof Error ? err.message : 'unknown provider failure', 'unknown', false);
          const timedOut = pe.category === 'timeout' || controller.signal.aborted;
          telemetry.recordLlmCall({
            ...base,
            model,
            usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0 },
            latencyMs,
            timedOut,
            attempt,
            isFallback: modelIndex > 0,
            outcome: 'error',
            errorCategory: timedOut ? 'timeout' : pe.category,
          });
          this.opts.onCallRecorded?.();
          errors.push({ model, category: timedOut ? 'timeout' : pe.category });

          // Credential and credit problems affect every model on this provider: stop now.
          if (pe.category === 'auth' || pe.category === 'insufficient_credits') {
            return { ok: false, reason: 'all_models_failed', attempts, errors };
          }
          if (!pe.retryable && !timedOut) break; // next model
        } finally {
          clearTimeout(timer);
        }
      }
    }
    return { ok: false, reason: 'all_models_failed', attempts, errors };
  }
}
