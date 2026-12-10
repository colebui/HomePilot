import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Clock } from '../clock.js';
import { newId } from '../ids.js';
import { costFor, type PriceBook } from '../models/pricing.js';
import { classForDifficulty } from '../models/router.js';
import type { ErrorCategory } from '../models/types.js';
import type { ModelAllowlist } from '../routing/allowlist.js';
import type { CatalogModel } from '../routing/catalog.js';
import { clampDifficulty, isSkill, type Skill } from '../routing/types.js';
import type { Telemetry } from '../telemetry/usage.js';
import type { Db } from '../db/database.js';
import { startOfLocalMonth } from '../time.js';
import {
  ANTHROPIC_PING,
  AnthropicStreamEncoder,
  AnthropicStreamParser,
  BadRequestError,
  anthropicError,
  anthropicErrorType,
  anthropicMessageToEvents,
  anthropicRequestToIR,
  irToAnthropicBody,
  resultToAnthropicMessage,
} from './anthropic.js';
import { ResultCollector, estimateTokens, type IREvent, type IRRequest, type IRUsage } from './ir.js';
import type { GatewayKey, GatewayKeyStore } from './keys.js';
import {
  OpenAIStreamEncoder,
  OpenAIStreamParser,
  irToOpenAIBody,
  openaiCompletionToEvents,
  openaiError,
  openaiRequestToIR,
  resultToOpenAICompletion,
} from './openai.js';
import type { Endpoint, ProviderSet } from './providers.js';
import type { GatewayRouter, RoutePlan } from './routing.js';
import { readSse, UpstreamStreamError } from './sse.js';

type ClientFormat = 'openai' | 'anthropic';
type Obj = Record<string, unknown>;

export interface GatewayRuntimeConfig {
  /** Gateway-wide monthly spend cap in USD; 0 = none. Separate from HomePilot's own budget. */
  monthlyUsd: number;
  /** How long to wait for an upstream to start answering. */
  firstByteTimeoutMs: number;
  /** Longest silence allowed inside a stream. */
  idleTimeoutMs: number;
  maxBodyBytes: number;
  /** Most upstream attempts for one request, across models and providers. */
  maxAttempts: number;
  /** Seconds between keep-alive pings to Anthropic-format clients when the upstream sends none. */
  pingSeconds: number;
}

export interface GatewayDeps {
  db: Db;
  clock: Clock;
  timezone: string;
  telemetry: Telemetry;
  prices: PriceBook;
  keys: GatewayKeyStore;
  router: GatewayRouter;
  providers: ProviderSet;
  catalog: () => CatalogModel[];
  allowlist: ModelAllowlist;
  /** Monthly cap set on a provider's API key (KeyRing), or null. */
  providerKeyLimit: (keyLabel: string) => number | null;
  config: GatewayRuntimeConfig;
  log?: (line: string) => void;
}

/** Fields only OpenRouter understands; other OpenAI-style providers reject them. */
/**
 * Smallest output limit sent to OpenRouter when the app did not ask for reasoning. On OpenRouter a
 * reasoning model's thinking counts against max_tokens, so "auto" sending a 20-token request to a
 * model that thinks first came back empty (seen on the Mac, 2026-12-10). The app may get a slightly
 * longer answer than it asked for; it is billed only for tokens actually produced.
 */
export const REASONING_HEADROOM_TOKENS = 1024;

function reasoningHeadroom(ep: Endpoint, ir: IRRequest, body: Obj): void {
  if (ep.provider.name !== 'openrouter' || ir.thinking) return;
  for (const field of ['max_tokens', 'max_completion_tokens']) {
    const v = body[field];
    if (typeof v === 'number' && v < REASONING_HEADROOM_TOKENS) body[field] = REASONING_HEADROOM_TOKENS;
  }
}

const OPENROUTER_ONLY = ['models', 'route', 'provider', 'transforms', 'plugins', 'usage', 'reasoning'];
/** Response headers passed back from an upstream, so clients can rate-limit and retry correctly. */
const RELAY_HEADERS = /^(retry-after|x-should-retry|request-id|anthropic-ratelimit-.*|x-ratelimit-.*)$/i;

interface AttemptRecord {
  endpoint: Endpoint;
  ok: boolean;
  status?: number;
  category?: ErrorCategory;
  latencyMs: number;
  ttftMs?: number;
  usage?: IRUsage;
  generationId?: string;
  upstreamProvider?: string;
  finishReason?: string;
}

/** What an attempt left behind when it did not answer the client. */
interface Failure {
  status: number;
  category: ErrorCategory;
  message: string;
  /** Upstream error body, relayed unchanged when the client speaks the upstream's format. */
  rawBody?: string;
  rawFormat?: ClientFormat;
  headers?: Record<string, string>;
}

class ClientGone extends Error {}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** ASCII-only and short, so a route reason is a valid header value. */
const headerSafe = (s: string): string => s.replace(/[^\x20-\x7e]/g, '?').slice(0, 300);

function categorize(status: number): { category: ErrorCategory; tryNext: boolean } {
  if (status === 401 || status === 403) return { category: 'auth', tryNext: true };
  if (status === 402) return { category: 'insufficient_credits', tryNext: true };
  if (status === 404) return { category: 'bad_request', tryNext: true }; // this provider does not have the model
  if (status === 408) return { category: 'timeout', tryNext: true };
  if (status === 429) return { category: 'rate_limit', tryNext: true };
  if (status >= 500) return { category: 'server', tryNext: true };
  return { category: 'bad_request', tryNext: false };
}

/**
 * The model gateway: one local endpoint that speaks both the OpenAI chat-completions and the
 * Anthropic messages formats, picks a model (or uses the one asked for), calls the provider with
 * HomePilot's keys, and falls back across providers and models when one fails.
 *
 * - Same format in and out (Claude Code -> Anthropic, an OpenAI SDK -> OpenAI) forwards the body
 *   and the stream byte for byte, so provider features the gateway does not model still work
 *   (prompt caching, thinking signatures, beta fields).
 * - Different formats go through the IR translators.
 * - Nothing is sent to the client until the upstream has produced real content, so a provider
 *   that fails early is retried on the next one without the client noticing.
 * - Every attempt is recorded in llm_calls (cost, TTFT, provider, key) and every request in
 *   gateway_requests. Prompts and answers are never stored.
 */
export class Gateway {
  constructor(private readonly deps: GatewayDeps) {}

  private log(line: string): void {
    this.deps.log?.(line);
  }

  createServer(): Server {
    return createServer((req, res) => {
      void this.handle(req, res).catch((err: unknown) => {
        this.log(`gateway: unhandled error ${err instanceof Error ? err.name : 'unknown'}`);
        if (!res.headersSent) this.sendJson(res, 500, { error: { message: 'internal gateway error' } });
        else res.end();
      });
    });
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://gateway.local');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    if (path === '/healthz') return this.sendJson(res, 200, { ok: true });
    // Claude Code warms the connection with HEAD /api/hello.
    if (path === '/api/hello') return this.sendJson(res, 200, {});

    const format: ClientFormat = path.startsWith('/v1/messages') ? 'anthropic' : 'openai';
    const fail = (status: number, message: string, extra: Record<string, string> = {}): void =>
      this.sendJson(res, status, format === 'anthropic' ? anthropicError(anthropicErrorType(status), message) : openaiError(status, message), extra);

    const routes: Record<string, string> = { '/v1/models': 'GET', '/v1/chat/completions': 'POST', '/v1/messages': 'POST', '/v1/messages/count_tokens': 'POST' };
    if (!routes[path]) return fail(404, `no route ${method} ${path}`);
    if (routes[path] !== method) return fail(405, `use ${routes[path]} for ${path}`);

    const key = this.authenticate(req);
    if (!key) return fail(401, 'missing or invalid gateway key (send it as "Authorization: Bearer hpk-..." or "x-api-key")');

    if (path === '/v1/models') return this.sendJson(res, 200, this.models());

    let body: unknown;
    try {
      body = JSON.parse(await this.readBody(req));
    } catch (err) {
      return err instanceof Error && err.message === 'too large' ? fail(413, 'request body too large') : fail(400, 'body is not valid JSON');
    }

    if (path === '/v1/messages/count_tokens') return this.countTokens(req, res, body, fail);

    const wait = this.deps.keys.rateCheck(key);
    if (wait !== undefined) return fail(429, `rate limit for key "${key.name}" (${key.rpmLimit}/min)`, { 'retry-after': String(wait) });
    const over = this.overLimit(key);
    if (over) return fail(402, over);

    return this.complete(req, res, format, body, key);
  }

  // -------------------------------------------------------------------------------------------

  private authenticate(req: IncomingMessage): GatewayKey | undefined {
    const auth = headerValue(req, 'authorization');
    const candidates = [auth?.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined, headerValue(req, 'x-api-key')?.trim()];
    for (const c of candidates) {
      if (!c) continue;
      const k = this.deps.keys.verify(c);
      if (k) return k;
    }
    return undefined;
  }

  private overLimit(key: GatewayKey): string | undefined {
    const { telemetry, config } = this.deps;
    if (config.monthlyUsd > 0 && telemetry.monthSpendUsd({ workflow: 'gateway' }) >= config.monthlyUsd) {
      return `the gateway's monthly budget ($${config.monthlyUsd.toFixed(2)}) is used up`;
    }
    if (key.monthlyLimitUsd !== null && telemetry.monthSpendUsd({ workflow: 'gateway', clientKey: key.name }) >= key.monthlyLimitUsd) {
      return `key "${key.name}" reached its monthly limit ($${key.monthlyLimitUsd.toFixed(2)})`;
    }
    return undefined;
  }

  private async readBody(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      size += buf.length;
      if (size > this.deps.config.maxBodyBytes) throw new Error('too large');
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  private sendJson(res: ServerResponse, status: number, data: unknown, extra: Record<string, string> = {}): void {
    if (res.headersSent) {
      res.end();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...extra });
    res.end(JSON.stringify(data));
  }

  /** GET /v1/models: "auto" plus every checked model a provider key can reach, OpenRouter-style. */
  models(): Obj {
    const enabled = this.deps.allowlist.enabledIds();
    const data: Obj[] = [
      { id: 'auto', object: 'model', created: 0, owned_by: 'homepilot', display_name: 'Auto (cheapest good-enough model)', description: 'HomePilot picks a checked model by skill and difficulty' },
    ];
    for (const m of this.deps.catalog()) {
      if (m.kind !== 'text' || !enabled.has(m.id)) continue;
      const eps = this.deps.providers.endpointsFor(m.id);
      if (!eps.length) continue;
      data.push({
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: m.id.split('/')[0],
        display_name: m.label,
        description: `$${m.price.inputPerMTok}/$${m.price.outputPerMTok} per M tokens via ${eps.map((e) => e.provider.name).join(', ')}`,
        ...(m.bench.contextWindow ? { context_length: m.bench.contextWindow } : {}),
        pricing: { prompt: String(m.price.inputPerMTok / 1e6), completion: String(m.price.outputPerMTok / 1e6) },
      });
    }
    return { object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null };
  }

  private async countTokens(req: IncomingMessage, res: ServerResponse, body: unknown, fail: (s: number, m: string) => void): Promise<void> {
    let ir: IRRequest;
    try {
      ir = anthropicRequestToIR(body);
    } catch (err) {
      return fail(400, err instanceof Error ? err.message : 'bad request');
    }
    const model = typeof (body as Obj).model === 'string' ? ((body as Obj).model as string) : '';
    const canonical = this.deps.providers.canonicalFor(model, this.deps.catalog().map((m) => m.id));
    const ep = canonical?.startsWith('anthropic/') ? this.deps.providers.endpointsFor(canonical).find((e) => e.provider.name === 'anthropic') : undefined;
    if (ep) {
      try {
        const r = await this.deps.providers.fetch(`${this.deps.providers.baseUrl(ep.provider)}/messages/count_tokens`, {
          method: 'POST',
          headers: this.upstreamHeaders(ep, req, true),
          body: JSON.stringify({ ...(body as Obj), model: ep.nativeModel }),
          signal: AbortSignal.timeout(10_000),
        });
        if (r.ok) return this.sendJson(res, 200, await r.json());
      } catch {
        // fall through to the estimate
      }
    }
    return this.sendJson(res, 200, { input_tokens: estimateTokens(ir) });
  }

  private upstreamHeaders(ep: Endpoint, req: IncomingMessage, passthrough: boolean): Record<string, string> {
    const key = this.deps.providers.key(ep.provider) ?? '';
    const h: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    if (ep.provider.format === 'anthropic') {
      h['x-api-key'] = key;
      h['anthropic-version'] = headerValue(req, 'anthropic-version') ?? '2023-06-01';
      if (passthrough) {
        // Forward every anthropic-* header unchanged (Claude Code's gateway guide asks for an open list).
        for (const [name, value] of Object.entries(req.headers)) {
          if (name.startsWith('anthropic-') && name !== 'anthropic-version' && typeof value === 'string') h[name] = value;
        }
      }
    } else {
      h.authorization = `Bearer ${key}`;
      if (ep.provider.name === 'openrouter') h['x-title'] = 'HomePilot gateway';
    }
    return h;
  }

  private upstreamBody(ep: Endpoint, format: ClientFormat, original: Obj, ir: IRRequest): { body: Obj; passthrough: boolean; stream: boolean } {
    if (ep.provider.format === format) {
      const body: Obj = { ...original, model: ep.nativeModel };
      if (format === 'openai') {
        for (const f of ['models', 'route']) delete body[f];
        if (ep.provider.name !== 'openrouter') for (const f of OPENROUTER_ONLY) delete body[f];
        if (body.stream === true) body.stream_options = { ...(typeof body.stream_options === 'object' && body.stream_options ? (body.stream_options as Obj) : {}), include_usage: true };
      }
      reasoningHeadroom(ep, ir, body);
      return { body, passthrough: true, stream: body.stream === true };
    }
    const body = ep.provider.format === 'anthropic' ? irToAnthropicBody(ir, ep.nativeModel) : irToOpenAIBody(ir, ep.nativeModel, ep.provider.dialect);
    reasoningHeadroom(ep, ir, body);
    return { body, passthrough: false, stream: true };
  }

  // -------------------------------------------------------------------------------------------

  private async complete(req: IncomingMessage, res: ServerResponse, format: ClientFormat, body: unknown, key: GatewayKey): Promise<void> {
    const started = performance.now();
    const requestId = newId('gwr');
    const fail = (status: number, message: string, extra: Record<string, string> = {}): void =>
      this.sendJson(res, status, format === 'anthropic' ? anthropicError(anthropicErrorType(status), message) : openaiError(status, message), { 'x-homepilot-request-id': requestId, ...extra });

    let ir: IRRequest;
    try {
      ir = format === 'anthropic' ? anthropicRequestToIR(body) : openaiRequestToIR(body);
    } catch (err) {
      return fail(400, err instanceof BadRequestError ? err.message : 'request could not be read');
    }
    const original = body as Obj;
    const model = typeof original.model === 'string' ? original.model : '';
    if (!model) return fail(400, 'model: required (a model id, or "auto")');

    const sessionHeader = headerValue(req, 'x-claude-code-session-id') ?? headerValue(req, 'x-session-id');
    const agentId = headerValue(req, 'x-claude-code-agent-id');
    const sessionKey = sessionHeader
      ? `${key.name}|${sessionHeader}|${agentId ?? ''}`
      : `${key.name}|${createHash('sha256').update(`${ir.system.map((s) => s.text).join('\n').slice(0, 2000)}|${JSON.stringify(ir.messages[0] ?? '').slice(0, 2000)}`).digest('hex').slice(0, 24)}`;
    const diffHeader = Number(headerValue(req, 'x-homepilot-difficulty'));
    const skillHeader = headerValue(req, 'x-homepilot-skill');
    const fallbackModels = Array.isArray(original.models) ? original.models.filter((m): m is string => typeof m === 'string').slice(0, 4) : undefined;

    const routed = this.deps.router.route(ir, {
      model,
      sessionKey,
      hints: {
        ...(Number.isFinite(diffHeader) && diffHeader >= 1 ? { difficulty: clampDifficulty(diffHeader) } : {}),
        ...(skillHeader && isSkill(skillHeader) ? { skill: skillHeader as Skill } : {}),
        ...(headerValue(req, 'x-claude-code-request-class') ? { requestClass: headerValue(req, 'x-claude-code-request-class')! } : {}),
      },
      ...(fallbackModels?.length ? { fallbackModels } : {}),
    });
    if (!routed.ok) {
      this.saveRequest({ requestId, key, format, model, ir, status: routed.status, outcome: 'rejected', attempts: [], error: routed.message, started, sessionId: sessionHeader });
      return fail(routed.status, routed.message);
    }
    const plan = routed.plan;
    this.deps.keys.touch(key.name);

    const abort = new AbortController();
    const onClose = (): void => {
      if (!res.writableEnded) abort.abort();
    };
    res.on('close', onClose);

    const attempts: AttemptRecord[] = [];
    let lastFailure: Failure | undefined;
    let answered = false;
    let cancelled = false;
    const tried = plan.attempts.slice(0, this.deps.config.maxAttempts);

    for (const [i, ep] of tried.entries()) {
      if (abort.signal.aborted) {
        cancelled = true;
        break;
      }
      const limit = ep.provider.via === 'mock' ? null : this.deps.providerKeyLimit(ep.provider.keyLabel);
      if (limit !== null && this.deps.telemetry.monthSpendUsd({ keyLabel: ep.provider.keyLabel }) >= limit) {
        lastFailure = { status: 402, category: 'insufficient_credits', message: `${ep.provider.label} key reached its monthly limit` };
        continue;
      }
      const outcome = await this.attempt({ req, res, format, ir, original, ep, plan, requestId, attemptNo: i + 1, started, abort });
      attempts.push(outcome.record);
      this.recordAttempt(outcome.record, { plan, key, requestId, attemptNo: i + 1, format });
      if (outcome.kind === 'answered') {
        answered = true;
        this.deps.router.report(ep, true);
        if (outcome.record.ok) this.deps.router.commit(plan, ep.model);
        break;
      }
      if (outcome.kind === 'cancelled') {
        cancelled = true;
        break;
      }
      // Only provider-side trouble rests an endpoint; a client mistake says nothing about its health.
      if (outcome.kind === 'retry') this.deps.router.report(ep, false);
      lastFailure = outcome.failure;
      if (outcome.kind === 'final') break;
    }
    res.off('close', onClose);

    if (!answered && !cancelled) {
      const f = lastFailure ?? { status: 503, category: 'server' as ErrorCategory, message: 'no provider could take the request' };
      // Upstream errors about the request itself are relayed unchanged (Claude Code reads their wording to
      // recover); errors about the gateway's own provider keys are not the client's to fix.
      if (f.rawBody && f.rawFormat === format && f.category !== 'auth' && f.category !== 'insufficient_credits' && f.status !== 404) {
        res.writeHead(f.status, { 'content-type': 'application/json', 'x-homepilot-request-id': requestId, ...(f.headers ?? {}) });
        res.end(f.rawBody);
      } else {
        const status = f.status === 429 ? 429 : f.status >= 400 && f.status < 500 && f.category === 'bad_request' ? f.status : f.status === 402 ? 402 : 502;
        fail(status, attempts.length > 1 || tried.length > 1 ? `all providers failed; last error: ${f.message}` : f.message, f.headers ?? {});
      }
    }

    const last = attempts[attempts.length - 1];
    const ok = answered && last?.ok === true;
    this.saveRequest({
      requestId,
      key,
      format,
      model,
      ir,
      plan,
      status: ok ? 200 : cancelled ? 499 : (lastFailure?.status ?? 502),
      outcome: ok ? 'ok' : cancelled ? 'cancelled' : 'error',
      attempts,
      ...(ok || !lastFailure ? {} : { error: lastFailure.message }),
      started,
      sessionId: sessionHeader,
    });
  }

  /** One try against one provider. Answers the client only once the upstream has produced content. */
  private async attempt(a: {
    req: IncomingMessage;
    res: ServerResponse;
    format: ClientFormat;
    ir: IRRequest;
    original: Obj;
    ep: Endpoint;
    plan: RoutePlan;
    requestId: string;
    attemptNo: number;
    started: number;
    abort: AbortController;
  }): Promise<
    | { kind: 'answered'; record: AttemptRecord }
    | { kind: 'retry' | 'final'; record: AttemptRecord; failure: Failure }
    | { kind: 'cancelled'; record: AttemptRecord }
  > {
    const { req, res, format, ir, original, ep, plan, requestId } = a;
    const { providers, config } = this.deps;
    const t0 = performance.now();
    const record: AttemptRecord = { endpoint: ep, ok: false, latencyMs: 0 };
    const done = (): AttemptRecord => ({ ...record, latencyMs: performance.now() - t0 });

    const { body, passthrough, stream: upstreamStreams } = this.upstreamBody(ep, format, original, ir);
    const clientStreams = ir.stream;
    const url = `${providers.baseUrl(ep.provider)}${ep.provider.format === 'anthropic' ? '/messages' : '/chat/completions'}`;

    // One controller per attempt, chained to the client's: a timeout here must not end the request.
    const ctl = new AbortController();
    const chain = (): void => ctl.abort();
    a.abort.signal.addEventListener('abort', chain, { once: true });
    let timer: NodeJS.Timeout | undefined = setTimeout(() => ctl.abort(), config.firstByteTimeoutMs);
    const resetIdle = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => ctl.abort(), config.idleTimeoutMs);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      a.abort.signal.removeEventListener('abort', chain);
    };

    let upstream: Response;
    try {
      upstream = await providers.fetch(url, { method: 'POST', headers: this.upstreamHeaders(ep, req, passthrough), body: JSON.stringify(body), signal: ctl.signal });
    } catch {
      cleanup();
      if (a.abort.signal.aborted) return { kind: 'cancelled', record: done() };
      const timedOut = ctl.signal.aborted;
      record.category = timedOut ? 'timeout' : 'network';
      return { kind: 'retry', record: done(), failure: { status: timedOut ? 504 : 502, category: record.category, message: `${ep.provider.label} ${timedOut ? 'did not answer in time' : 'could not be reached'}` } };
    }

    const relayed: Record<string, string> = {};
    upstream.headers.forEach((v, k) => {
      if (RELAY_HEADERS.test(k)) relayed[k] = v;
    });

    if (!upstream.ok) {
      const text = await upstream.text().catch(() => '');
      cleanup();
      const { category, tryNext } = categorize(upstream.status);
      record.status = upstream.status;
      record.category = category;
      const message = `${ep.provider.label} returned HTTP ${upstream.status}${summarizeError(text)}`;
      return {
        kind: tryNext ? 'retry' : 'final',
        record: done(),
        failure: { status: upstream.status, category, message, rawBody: text.slice(0, 64_000), rawFormat: ep.provider.format, headers: relayed },
      };
    }

    const respHeaders: Record<string, string> = {
      'x-homepilot-request-id': requestId,
      'x-homepilot-model': ep.model,
      'x-homepilot-provider': ep.provider.name,
      'x-homepilot-route': headerSafe(plan.reason),
      ...relayed,
    };
    const collector = new ResultCollector();
    const isSse = (upstream.headers.get('content-type') ?? '').includes('text/event-stream');

    // ---- whole JSON answer (same-format, non-streamed request) ----
    if (!upstreamStreams || !isSse || !upstream.body) {
      let text: string;
      try {
        text = await upstream.text();
      } catch {
        cleanup();
        record.category = 'network';
        return { kind: 'retry', record: done(), failure: { status: 502, category: 'network', message: `${ep.provider.label} answer was cut off` } };
      }
      cleanup();
      // A whole answer arrives at once, so its first token comes when the answer does.
      record.ttftMs = performance.now() - t0;
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        record.category = 'server';
        return { kind: 'retry', record: done(), failure: { status: 502, category: 'server', message: `${ep.provider.label} sent an answer that is not JSON` } };
      }
      const evs = ep.provider.format === 'anthropic' ? anthropicMessageToEvents(json) : openaiCompletionToEvents(json);
      for (const ev of evs) collector.push(ev);
      const result = collector.result(ep.model);
      Object.assign(record, { ok: true, status: 200, usage: result.usage, generationId: result.id, upstreamProvider: result.provider ?? ep.provider.name, finishReason: result.stopReason });
      if (format === ep.provider.format) {
        res.writeHead(200, { 'content-type': 'application/json', ...respHeaders });
        res.end(text);
      } else {
        const out = format === 'anthropic' ? resultToAnthropicMessage(result, requestId, ep.model) : resultToOpenAICompletion(result, requestId, ep.model, this.nowSec());
        res.writeHead(200, { 'content-type': 'application/json', ...respHeaders });
        res.end(JSON.stringify(out));
      }
      return { kind: 'answered', record: done() };
    }

    // ---- streamed answer ----
    const parser = ep.provider.format === 'anthropic' ? new AnthropicStreamParser() : new OpenAIStreamParser();
    const encoder =
      clientStreams && !passthrough
        ? format === 'anthropic'
          ? new AnthropicStreamEncoder(requestId, ep.model)
          : new OpenAIStreamEncoder(requestId, ep.model, ir.streamUsage === true, this.nowSec())
        : undefined;
    const pending: string[] = [];
    let flushed = false;
    let lastWrite = performance.now();
    let ping: NodeJS.Timeout | undefined;

    const write = async (chunks: string[]): Promise<void> => {
      for (const c of chunks) {
        if (!c) continue;
        if (res.destroyed) throw new ClientGone();
        lastWrite = performance.now();
        if (!res.write(c)) await new Promise<void>((resolve) => res.once('drain', resolve));
      }
    };
    const flush = async (): Promise<void> => {
      if (flushed || !clientStreams) return;
      flushed = true;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', ...respHeaders });
      await write(pending.splice(0));
      // Anthropic clients abort a silent stream; keep it alive when a translated upstream sends no pings.
      if (format === 'anthropic' && !passthrough) {
        ping = setInterval(() => {
          if (performance.now() - lastWrite >= config.pingSeconds * 1000 && !res.destroyed) {
            lastWrite = performance.now();
            res.write(ANTHROPIC_PING);
          }
        }, 1000);
      }
    };
    const emit = async (raw: string, evs: IREvent[]): Promise<void> => {
      for (const ev of evs) collector.push(ev);
      if (!clientStreams) return;
      let out: string[];
      if (passthrough) {
        // OpenAI-style: drop the usage-only chunk the gateway asked for if the client did not.
        const usageOnly = format === 'openai' && !ir.streamUsage && /"choices"\s*:\s*\[\s*\]/.test(raw) && evs.every((e) => e.type === 'usage' || e.type === 'start');
        out = usageOnly ? [] : [raw];
      } else {
        out = evs.flatMap((ev) => encoder!.push(ev));
      }
      if (!flushed) {
        pending.push(...out);
        if (collector.sawContent) await flush();
      } else await write(out);
    };

    let streamError: { category: ErrorCategory; message: string; kind?: string } | undefined;
    try {
      resetIdle();
      for await (const msg of readSse(upstream.body, ctl.signal)) {
        resetIdle();
        if (record.ttftMs === undefined && collector.sawContent) record.ttftMs = performance.now() - t0;
        const evs = parser.parse(msg);
        await emit(msg.raw, evs);
        if (record.ttftMs === undefined && collector.sawContent) record.ttftMs = performance.now() - t0;
      }
      if (parser instanceof OpenAIStreamParser) await emit('', parser.end());
      // A cancelled reader ends the loop quietly: tell a client hang-up from an upstream that went silent.
      if (a.abort.signal.aborted) throw new ClientGone();
      if (ctl.signal.aborted) throw new Error('idle timeout');
    } catch (err) {
      if (err instanceof ClientGone || a.abort.signal.aborted) {
        cleanup();
        clearInterval(ping);
        const r = collector.result(ep.model);
        Object.assign(record, { usage: r.usage, category: 'unknown' as ErrorCategory });
        return { kind: 'cancelled', record: done() };
      }
      if (err instanceof UpstreamStreamError) streamError = { category: err.kind.includes('overloaded') || err.kind.includes('rate') ? 'rate_limit' : 'server', message: `${ep.provider.label} stream error: ${err.message.slice(0, 200)}`, kind: err.kind };
      else streamError = ctl.signal.aborted ? { category: 'timeout', message: `${ep.provider.label} went silent mid-answer` } : { category: 'network', message: `${ep.provider.label} stream was cut off` };
    }
    cleanup();
    clearInterval(ping);

    const result = collector.result(ep.model);
    Object.assign(record, { usage: result.usage, generationId: result.id, upstreamProvider: result.provider ?? ep.provider.name, finishReason: result.stopReason });

    if (streamError) {
      record.category = streamError.category;
      // Nothing reached the client yet: let the next provider try.
      if (!flushed && clientStreams) return { kind: 'retry', record: done(), failure: { status: 502, category: streamError.category, message: streamError.message } };
      if (!clientStreams) return { kind: 'retry', record: done(), failure: { status: 502, category: streamError.category, message: streamError.message } };
      const type = streamError.kind ?? (streamError.category === 'timeout' ? 'timeout_error' : 'api_error');
      try {
        await write(format === 'anthropic' ? (encoder as AnthropicStreamEncoder | undefined)?.error(type, streamError.message) ?? [`event: error\ndata: ${JSON.stringify(anthropicError(type, streamError.message))}\n\n`] : (encoder as OpenAIStreamEncoder | undefined)?.error(type, streamError.message) ?? [`data: ${JSON.stringify(openaiError(502, streamError.message))}\n\n`, 'data: [DONE]\n\n']);
      } catch {
        // client already gone
      }
      res.end();
      return { kind: 'answered', record: done() };
    }

    if (!collector.sawContent && result.stopReason !== 'max_tokens' && result.stopReason !== 'refusal') {
      // An empty answer is a provider failure worth retrying elsewhere, if nothing was sent yet.
      if (!flushed) {
        record.category = 'invalid_output';
        return { kind: 'retry', record: done(), failure: { status: 502, category: 'invalid_output', message: `${ep.provider.label} returned an empty answer` } };
      }
    }

    record.ok = true;
    record.status = 200;
    try {
      if (clientStreams) {
        await flush();
        if (encoder) await write(encoder.finish());
        res.end();
      } else {
        const out = format === 'anthropic' ? resultToAnthropicMessage(result, requestId, ep.model) : resultToOpenAICompletion(result, requestId, ep.model, this.nowSec());
        res.writeHead(200, { 'content-type': 'application/json', ...respHeaders });
        res.end(JSON.stringify(out));
      }
    } catch {
      return { kind: 'cancelled', record: done() };
    }
    return { kind: 'answered', record: done() };
  }

  private nowSec(): number {
    return Math.floor(this.deps.clock.now().getTime() / 1000);
  }

  // -------------------------------------------------------------------------------------------

  private recordAttempt(r: AttemptRecord, ctx: { plan: RoutePlan; key: GatewayKey; requestId: string; attemptNo: number; format: ClientFormat }): void {
    const u = r.usage;
    this.deps.telemetry.recordLlmCall({
      correlationId: ctx.requestId,
      workflow: 'gateway',
      feature: ctx.format === 'anthropic' ? 'messages' : 'chat',
      taskClass: classForDifficulty(ctx.plan.difficulty ?? 3),
      provider: r.endpoint.provider.name,
      via: r.endpoint.provider.via,
      model: r.endpoint.model,
      usage: { inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cachedTokens: u?.cacheReadTokens ?? 0 },
      ...(u?.costUsd !== undefined ? { reportedCostUsd: u.costUsd } : {}),
      latencyMs: r.latencyMs,
      timedOut: r.category === 'timeout',
      attempt: ctx.attemptNo,
      isFallback: ctx.attemptNo > 1,
      outcome: r.ok ? 'ok' : r.category === 'invalid_output' ? 'invalid_output' : 'error',
      ...(r.ok ? {} : { errorCategory: r.category ?? 'unknown' }),
      ...(r.ttftMs !== undefined ? { ttftMs: r.ttftMs } : {}),
      ...(ctx.plan.skill ? { skill: ctx.plan.skill } : {}),
      ...(ctx.plan.difficulty ? { difficulty: ctx.plan.difficulty } : {}),
      ...(r.endpoint.provider.via !== 'mock' ? { keyLabel: r.endpoint.provider.keyLabel } : {}),
      ...(r.generationId ? { generationId: r.generationId } : {}),
      ...(r.upstreamProvider ? { upstreamProvider: r.upstreamProvider } : {}),
      ...(r.finishReason ? { finishReason: r.finishReason } : {}),
      clientKey: ctx.key.name,
      ...(u?.cacheWriteTokens ? { cacheWriteTokens: u.cacheWriteTokens } : {}),
    });
  }

  private saveRequest(r: {
    requestId: string;
    key: GatewayKey;
    format: ClientFormat;
    model: string;
    ir: IRRequest;
    plan?: RoutePlan;
    status: number;
    outcome: 'ok' | 'error' | 'rejected' | 'cancelled';
    attempts: AttemptRecord[];
    error?: string;
    started: number;
    sessionId?: string;
  }): void {
    const last = r.attempts[r.attempts.length - 1];
    const winner = r.outcome === 'ok' ? last : undefined;
    const spend = this.deps.telemetry.spendFor(r.requestId);
    const simulated = r.attempts.some((x) => x.endpoint.provider.via === 'mock');
    let baselineCost: number | null = null;
    if (winner?.usage && r.plan?.baselineModel) {
      const p = this.deps.prices.get(r.plan.baselineModel);
      if (p) baselineCost = costFor({ inputTokens: winner.usage.inputTokens, outputTokens: winner.usage.outputTokens, cachedTokens: winner.usage.cacheReadTokens }, p).usd;
    }
    // TTFT for the client: from when the gateway got the request to the winner's first token.
    const ttft = winner?.ttftMs !== undefined ? r.attempts.slice(0, -1).reduce((s, x) => s + x.latencyMs, 0) + winner.ttftMs : undefined;
    this.deps.db.run(
      `INSERT INTO gateway_requests (id, ts, client_key, client_format, requested_model, mode, routed_model, provider, via, skill, difficulty,
         route_reason, stream, passthrough, status, outcome, attempts, ttft_ms, latency_ms, input_tokens, output_tokens, cached_tokens,
         cost_usd, simulated, baseline_model, baseline_cost_usd, session_id, error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      r.requestId,
      this.deps.clock.now().toISOString(),
      r.key.name,
      r.format,
      r.model.slice(0, 200),
      r.plan?.mode ?? null,
      winner?.endpoint.model ?? last?.endpoint.model ?? null,
      winner?.endpoint.provider.name ?? last?.endpoint.provider.name ?? null,
      winner?.endpoint.provider.via ?? null,
      r.plan?.skill ?? null,
      r.plan?.difficulty ?? null,
      r.plan?.reason.slice(0, 500) ?? null,
      r.ir.stream,
      winner ? winner.endpoint.provider.format === r.format : false,
      r.status,
      r.outcome,
      r.attempts.length,
      ttft !== undefined ? Math.round(ttft) : null,
      Math.round(performance.now() - r.started),
      winner?.usage?.inputTokens ?? 0,
      winner?.usage?.outputTokens ?? 0,
      winner?.usage?.cacheReadTokens ?? 0,
      spend.realUsd + spend.simulatedUsd,
      simulated,
      baselineCost !== null ? r.plan!.baselineModel! : null,
      baselineCost,
      r.sessionId ? createHash('sha256').update(r.sessionId).digest('hex').slice(0, 16) : null,
      r.error?.slice(0, 300) ?? null,
    );
    this.log(
      `gateway ${r.requestId} ${r.format} ${r.model} -> ${winner?.endpoint.model ?? '-'} via ${winner?.endpoint.provider.name ?? '-'} ${r.outcome} ${r.status} attempts=${r.attempts.length}`,
    );
  }

  /** Month-to-date numbers for the dashboard. */
  monthStart(): string {
    return startOfLocalMonth(this.deps.clock.now(), this.deps.timezone).toISOString();
  }
}

function summarizeError(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
    const m = typeof j.error === 'string' ? j.error : typeof j.error?.message === 'string' ? j.error.message : typeof j.message === 'string' ? j.message : undefined;
    return m ? `: ${m.slice(0, 200)}` : '';
  } catch {
    return '';
  }
}
