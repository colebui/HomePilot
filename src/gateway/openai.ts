import { BadRequestError } from './anthropic.js';
import {
  safeToolId,
  type CacheControl,
  type Effort,
  type IREvent,
  type IRMessage,
  type IRPart,
  type IRRequest,
  type IRResult,
  type IRStopReason,
  type IRTool,
  type IRToolChoice,
  type IRUsage,
} from './ir.js';
import { sseEvent, UpstreamStreamError, type SseMessage } from './sse.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** How one OpenAI-compatible provider differs from the others. */
export interface OpenAIDialect {
  /** OpenAI's newer models want max_completion_tokens; most others take max_tokens. */
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** reasoning_effort (OpenAI, Gemini), reasoning: {...} (OpenRouter), or not supported. */
  reasoning: 'effort' | 'openrouter' | 'none';
  /** Keeps Anthropic-style cache_control markers on content parts (OpenRouter passes them to Claude). */
  cacheControl: boolean;
  /** Gemini accepts a smaller JSON Schema subset for tool parameters. */
  schema: 'standard' | 'gemini';
}

export const DEFAULT_DIALECT: OpenAIDialect = { maxTokensField: 'max_tokens', reasoning: 'none', cacheControl: false, schema: 'standard' };

// ---------------------------------------------------------------------------------------------
// OpenAI request -> IR

function parseDataUrl(url: string): { mediaType: string; data: string } | undefined {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
  return m ? { mediaType: m[1]!, data: m[2]! } : undefined;
}

function contentParts(content: unknown, where: string): IRPart[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  if (content === null || content === undefined) return [];
  if (!Array.isArray(content)) throw new BadRequestError(`${where}: content must be a string or an array`);
  const out: IRPart[] = [];
  for (const c of content) {
    if (!isObj(c)) continue;
    const cache = isObj(c.cache_control) ? { cache: c.cache_control as CacheControl } : {};
    if (c.type === 'text') out.push({ type: 'text', text: str(c.text) ?? '', ...cache });
    else if (c.type === 'image_url') {
      const url = isObj(c.image_url) ? str(c.image_url.url) : str(c.image_url);
      if (!url) continue;
      const d = parseDataUrl(url);
      out.push(d ? { type: 'image', mediaType: d.mediaType, data: d.data, ...cache } : { type: 'image', url, ...cache });
    }
  }
  return out;
}

const textOf = (parts: IRPart[]): string => parts.map((p) => (p.type === 'text' ? p.text : '')).join('');

export function openaiRequestToIR(body: unknown): IRRequest {
  if (!isObj(body)) throw new BadRequestError('body must be a JSON object');
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new BadRequestError('messages: required non-empty array');
  if (num(body.n) !== undefined && num(body.n)! > 1) throw new BadRequestError('n > 1 is not supported by this gateway');

  const system: IRRequest['system'] = [];
  const messages: IRMessage[] = [];
  body.messages.forEach((m: unknown, i: number) => {
    if (!isObj(m)) throw new BadRequestError(`messages.${i}: must be an object`);
    const where = `messages.${i}`;
    switch (m.role) {
      case 'system':
      case 'developer': {
        const parts = contentParts(m.content, where);
        if (messages.length === 0) for (const p of parts) if (p.type === 'text') system.push({ text: p.text, ...(p.cache ? { cache: p.cache } : {}) });
        else messages.push({ role: 'system', parts });
        return;
      }
      case 'user':
        messages.push({ role: 'user', parts: contentParts(m.content, where) });
        return;
      case 'assistant': {
        const parts = contentParts(m.content, where);
        if (Array.isArray(m.tool_calls)) {
          for (const tc of m.tool_calls) {
            if (!isObj(tc)) continue;
            const fn = isObj(tc.function) ? tc.function : {};
            const args = str(fn.arguments) ?? '';
            let input: unknown = {};
            try {
              input = args.trim() ? JSON.parse(args) : {};
            } catch {
              input = { _unparsed_arguments: args };
            }
            parts.push({ type: 'tool_call', id: str(tc.id) ?? '', name: str(fn.name) ?? '', input });
          }
        }
        messages.push({ role: 'assistant', parts });
        return;
      }
      case 'tool': {
        const part: IRPart = { type: 'tool_result', toolCallId: str(m.tool_call_id) ?? '', content: contentParts(m.content, where) };
        const last = messages[messages.length - 1];
        // Consecutive tool answers belong to one user turn in the Anthropic sense.
        if (last && last.role === 'user' && last.parts.every((p) => p.type === 'tool_result')) last.parts.push(part);
        else messages.push({ role: 'user', parts: [part] });
        return;
      }
      default:
        throw new BadRequestError(`${where}.role: unsupported role "${String(m.role)}"`);
    }
  });

  const tools: IRTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      if (!isObj(t) || t.type !== 'function' || !isObj(t.function)) continue;
      const fn = t.function;
      tools.push({
        name: str(fn.name) ?? '',
        ...(str(fn.description) ? { description: str(fn.description)! } : {}),
        parameters: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
        ...(isObj(t.cache_control) ? { cache: t.cache_control } : {}),
      });
    }
  }

  let toolChoice: IRToolChoice | undefined;
  const tc = body.tool_choice;
  if (tc === 'auto' || tc === 'none' || tc === 'required') toolChoice = { type: tc };
  else if (isObj(tc) && isObj(tc.function) && str(tc.function.name)) toolChoice = { type: 'tool', name: str(tc.function.name)! };

  let thinking: IRRequest['thinking'];
  const re = str(body.reasoning_effort);
  if (re === 'low' || re === 'medium' || re === 'high') thinking = { effort: re };
  else if (re === 'minimal') thinking = { effort: 'low' };
  if (isObj(body.reasoning)) {
    const e = str(body.reasoning.effort);
    const mt = num(body.reasoning.max_tokens);
    if (body.reasoning.enabled !== false && (e || mt)) {
      thinking = { ...(e === 'low' || e === 'medium' || e === 'high' ? { effort: e as Effort } : {}), ...(mt ? { budgetTokens: mt } : {}) };
    }
  }

  const rf = isObj(body.response_format) ? str(body.response_format.type) : undefined;
  const stop = typeof body.stop === 'string' ? [body.stop] : Array.isArray(body.stop) ? body.stop.filter((s): s is string => typeof s === 'string') : undefined;
  const maxTokens = num(body.max_completion_tokens) ?? num(body.max_tokens);
  return {
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    ...(typeof body.parallel_tool_calls === 'boolean' ? { parallelToolCalls: body.parallel_tool_calls } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature)! } : {}),
    ...(num(body.top_p) !== undefined ? { topP: num(body.top_p)! } : {}),
    ...(stop?.length ? { stop } : {}),
    ...(rf === 'json_object' || rf === 'json_schema' ? { json: true } : {}),
    ...(thinking ? { thinking } : {}),
    stream: body.stream === true,
    ...(isObj(body.stream_options) && body.stream_options.include_usage === true ? { streamUsage: true } : {}),
    ...(str(body.user) ? { user: str(body.user)! } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// IR -> OpenAI request

const GEMINI_DROP = new Set(['$schema', '$id', '$comment', 'additionalProperties', 'examples', 'default', 'patternProperties', 'unevaluatedProperties', 'propertyNames', 'const']);

/** Removes JSON Schema keywords a provider rejects. `$schema` goes everywhere: no provider needs it. */
export function sanitizeSchema(schema: unknown, mode: OpenAIDialect['schema']): unknown {
  if (Array.isArray(schema)) return schema.map((s) => sanitizeSchema(s, mode));
  if (!isObj(schema)) return schema;
  const out: Obj = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema') continue;
    if (mode === 'gemini' && GEMINI_DROP.has(k)) continue;
    if (mode === 'gemini' && k === 'format' && v !== 'enum' && v !== 'date-time') continue;
    // "properties" maps names to schemas: keep its keys (a property may be called "default").
    if (k === 'properties' && isObj(v)) out[k] = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, sanitizeSchema(pv, mode)]));
    else out[k] = sanitizeSchema(v, mode);
  }
  return out;
}

function irPartToContent(p: IRPart, dialect: OpenAIDialect): Obj | undefined {
  const cc = dialect.cacheControl && 'cache' in p && p.cache ? { cache_control: p.cache } : {};
  if (p.type === 'text') return { type: 'text', text: p.text, ...cc };
  if (p.type === 'image') {
    const url = p.data ? `data:${p.mediaType ?? 'image/png'};base64,${p.data}` : p.url;
    return url ? { type: 'image_url', image_url: { url }, ...cc } : undefined;
  }
  return undefined;
}

function userContent(parts: IRPart[], dialect: OpenAIDialect): string | Obj[] {
  const needsParts = parts.some((p) => p.type === 'image' || (dialect.cacheControl && 'cache' in p && p.cache));
  if (!needsParts) return textOf(parts);
  return parts.map((p) => irPartToContent(p, dialect)).filter((c): c is Obj => c !== undefined);
}

export function irToOpenAIBody(ir: IRRequest, model: string, dialect: OpenAIDialect = DEFAULT_DIALECT): Obj {
  const messages: Obj[] = [];
  if (ir.system.length) {
    const cached = dialect.cacheControl && ir.system.some((s) => s.cache);
    messages.push({
      role: 'system',
      content: cached
        ? ir.system.map((s) => ({ type: 'text', text: s.text, ...(s.cache ? { cache_control: s.cache } : {}) }))
        : ir.system.map((s) => s.text).join('\n\n'),
    });
  }
  for (const m of ir.messages) {
    if (m.role === 'system') {
      const text = textOf(m.parts);
      if (text) messages.push({ role: 'system', content: text });
      continue;
    }
    if (m.role === 'assistant') {
      const text = m.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
      const calls = m.parts
        .filter((p): p is Extract<IRPart, { type: 'tool_call' }> => p.type === 'tool_call')
        .map((p, i) => ({ id: safeToolId(p.id, i), type: 'function', function: { name: p.name, arguments: JSON.stringify(p.input ?? {}) } }));
      if (!text && !calls.length) continue;
      messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // A user turn: tool answers become role "tool" messages, the rest a user message after them.
    const rest: IRPart[] = [];
    const toolImages: IRPart[] = [];
    for (const p of m.parts) {
      if (p.type === 'tool_result') {
        const text = textOf(p.content);
        const images = p.content.filter((c) => c.type === 'image');
        toolImages.push(...images);
        messages.push({
          role: 'tool',
          tool_call_id: safeToolId(p.toolCallId, 0),
          content: `${p.isError ? '[error] ' : ''}${text}${images.length ? `${text ? '\n' : ''}[${images.length} image(s) attached below]` : ''}` || '(empty)',
        });
      } else if (p.type === 'text' || p.type === 'image') rest.push(p);
    }
    const all = [...toolImages, ...rest];
    if (all.length) {
      const content = userContent(all, dialect);
      if (typeof content !== 'string' || content) messages.push({ role: 'user', content });
    }
  }

  const tools = ir.tools.map((t) => ({
    type: 'function',
    function: { name: t.name, ...(t.description ? { description: t.description } : {}), parameters: sanitizeSchema(t.parameters, dialect.schema) },
    ...(dialect.cacheControl && t.cache ? { cache_control: t.cache } : {}),
  }));
  let toolChoice: unknown;
  if (ir.toolChoice) toolChoice = ir.toolChoice.type === 'tool' ? { type: 'function', function: { name: ir.toolChoice.name } } : ir.toolChoice.type;

  let reasoning: Obj = {};
  if (ir.thinking && dialect.reasoning === 'effort' && ir.thinking.effort) reasoning = { reasoning_effort: ir.thinking.effort };
  if (ir.thinking && dialect.reasoning === 'openrouter') {
    reasoning = { reasoning: ir.thinking.budgetTokens ? { max_tokens: ir.thinking.budgetTokens } : { effort: ir.thinking.effort ?? 'medium' } };
  }

  return {
    model,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(tools.length && ir.parallelToolCalls !== undefined ? { parallel_tool_calls: ir.parallelToolCalls } : {}),
    ...(ir.maxTokens !== undefined ? { [dialect.maxTokensField]: ir.maxTokens } : {}),
    ...(ir.temperature !== undefined ? { temperature: ir.temperature } : {}),
    ...(ir.topP !== undefined ? { top_p: ir.topP } : {}),
    ...(ir.stop?.length ? { stop: ir.stop } : {}),
    ...(ir.json ? { response_format: { type: 'json_object' } } : {}),
    ...reasoning,
    ...(ir.user ? { user: ir.user.slice(0, 256) } : {}),
    stream: true,
    stream_options: { include_usage: true },
  };
}

// ---------------------------------------------------------------------------------------------
// OpenAI stream -> IR events

export function openaiUsage(u: unknown): Partial<IRUsage> {
  if (!isObj(u)) return {};
  const out: Partial<IRUsage> = {};
  if (num(u.prompt_tokens) !== undefined) out.inputTokens = num(u.prompt_tokens)!;
  if (num(u.completion_tokens) !== undefined) out.outputTokens = num(u.completion_tokens)!;
  const details = isObj(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  // DeepSeek reports cache hits as prompt_cache_hit_tokens.
  const cached = num(details.cached_tokens) ?? num(u.prompt_cache_hit_tokens);
  if (cached !== undefined) out.cacheReadTokens = cached;
  const written = num(details.cache_write_tokens);
  if (written !== undefined) out.cacheWriteTokens = written;
  if (num(u.cost) !== undefined) out.costUsd = num(u.cost)!;
  return out;
}

export function openaiFinishReason(r: unknown): IRStopReason {
  switch (r) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'content_filter':
      return 'refusal';
    case 'error':
      return 'error';
    default:
      return 'end_turn';
  }
}

/** Turns OpenAI-style chunks into IR events, numbering blocks in the order they start. */
export class OpenAIStreamParser {
  private next = 0;
  private textIndex: number | undefined;
  private thinkingIndex: number | undefined;
  private readonly toolIndex = new Map<number, number>();
  private current: number | undefined;
  private started = false;
  private stopped = false;
  sawContent = false;

  private switchTo(index: number, out: IREvent[]): void {
    if (this.current !== undefined && this.current !== index) out.push({ type: 'block_stop', index: this.current });
    this.current = index;
  }

  parse(msg: SseMessage): IREvent[] {
    const data = msg.data.trim();
    if (!data || data === '[DONE]') return [];
    let c: Obj;
    try {
      const parsed: unknown = JSON.parse(data);
      if (!isObj(parsed)) return [];
      c = parsed;
    } catch {
      return [];
    }
    if (isObj(c.error)) {
      const e = c.error;
      throw new UpstreamStreamError(str(e.message) ?? 'upstream stream error', String(e.code ?? e.type ?? 'api_error'));
    }
    const out: IREvent[] = [];
    if (!this.started) {
      this.started = true;
      out.push({ type: 'start', ...(str(c.id) ? { id: str(c.id)! } : {}), ...(str(c.model) ? { model: str(c.model)! } : {}), ...(str(c.provider) ? { provider: str(c.provider)! } : {}) });
    }
    const choice = Array.isArray(c.choices) && isObj(c.choices[0]) ? c.choices[0] : undefined;
    const delta = choice && isObj(choice.delta) ? choice.delta : undefined;
    if (delta) {
      const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
      if (reasoning) {
        this.sawContent = true;
        if (this.thinkingIndex === undefined) this.thinkingIndex = this.next++;
        this.switchTo(this.thinkingIndex, out);
        out.push({ type: 'thinking', index: this.thinkingIndex, text: reasoning });
      }
      const text = str(delta.content);
      if (text) {
        this.sawContent = true;
        if (this.textIndex === undefined) this.textIndex = this.next++;
        this.switchTo(this.textIndex, out);
        out.push({ type: 'text', index: this.textIndex, text });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const [pos, tc] of delta.tool_calls.entries()) {
          if (!isObj(tc)) continue;
          const tIdx = num(tc.index) ?? pos;
          const fn = isObj(tc.function) ? tc.function : {};
          let index = this.toolIndex.get(tIdx);
          if (index === undefined) {
            this.sawContent = true;
            index = this.next++;
            this.toolIndex.set(tIdx, index);
            this.switchTo(index, out);
            out.push({ type: 'tool_call_start', index, id: safeToolId(str(tc.id), index), name: str(fn.name) ?? '' });
          }
          const args = str(fn.arguments);
          if (args) out.push({ type: 'tool_call_args', index, json: args });
        }
      }
    }
    if (choice && choice.finish_reason !== undefined && choice.finish_reason !== null && !this.stopped) {
      this.stopped = true;
      if (this.current !== undefined) out.push({ type: 'block_stop', index: this.current });
      this.current = undefined;
      out.push({ type: 'stop', reason: openaiFinishReason(choice.finish_reason) });
    }
    if (isObj(c.usage)) out.push({ type: 'usage', usage: openaiUsage(c.usage) });
    return out;
  }

  /** Called when the stream ends: closes a block left open by a provider that never sent finish_reason. */
  end(): IREvent[] {
    const out: IREvent[] = [];
    if (this.current !== undefined) out.push({ type: 'block_stop', index: this.current });
    this.current = undefined;
    return out;
  }
}

/** Reads a whole (non-streamed) chat completion into IR events. */
export function openaiCompletionToEvents(body: unknown): IREvent[] {
  if (!isObj(body)) return [];
  const evs: IREvent[] = [{ type: 'start', ...(str(body.id) ? { id: str(body.id)! } : {}), ...(str(body.model) ? { model: str(body.model)! } : {}), ...(str(body.provider) ? { provider: str(body.provider)! } : {}) }];
  const choice = Array.isArray(body.choices) && isObj(body.choices[0]) ? body.choices[0] : {};
  const msg = isObj(choice.message) ? choice.message : {};
  let index = 0;
  const reasoning = str(msg.reasoning_content) ?? str(msg.reasoning);
  if (reasoning) evs.push({ type: 'thinking', index, text: reasoning }, { type: 'block_stop', index: index++ });
  if (str(msg.content)) evs.push({ type: 'text', index, text: str(msg.content)! }, { type: 'block_stop', index: index++ });
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (!isObj(tc)) continue;
      const fn = isObj(tc.function) ? tc.function : {};
      evs.push({ type: 'tool_call_start', index, id: safeToolId(str(tc.id), index), name: str(fn.name) ?? '' });
      if (str(fn.arguments)) evs.push({ type: 'tool_call_args', index, json: str(fn.arguments)! });
      evs.push({ type: 'block_stop', index: index++ });
    }
  }
  evs.push({ type: 'usage', usage: openaiUsage(body.usage) });
  evs.push({ type: 'stop', reason: openaiFinishReason(choice.finish_reason) });
  return evs;
}

// ---------------------------------------------------------------------------------------------
// IR events -> OpenAI stream (answering an OpenAI-style client from another provider)

export function toOpenAIFinish(r: IRStopReason): string {
  switch (r) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'refusal':
      return 'content_filter';
    default:
      return 'stop';
  }
}

function openaiUsageOut(u: IRUsage): Obj {
  return {
    prompt_tokens: u.inputTokens,
    completion_tokens: u.outputTokens,
    total_tokens: u.inputTokens + u.outputTokens,
    prompt_tokens_details: { cached_tokens: u.cacheReadTokens },
    ...(u.costUsd !== undefined ? { cost: u.costUsd } : {}),
  };
}

export class OpenAIStreamEncoder {
  private sentRole = false;
  private readonly toolIndex = new Map<number, number>();
  private readonly usage: IRUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  private stopReason: IRStopReason | undefined;
  private finished = false;

  constructor(
    private readonly id: string,
    private readonly model: string,
    private readonly includeUsage: boolean,
    /** Unix seconds, from the gateway's clock. */
    private readonly created: number,
  ) {}

  private chunk(delta: Obj, finish: string | null = null): string {
    return sseEvent(undefined, {
      id: this.id,
      object: 'chat.completion.chunk',
      created: this.created,
      model: this.model,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    });
  }

  private role(out: string[]): void {
    if (this.sentRole) return;
    this.sentRole = true;
    out.push(this.chunk({ role: 'assistant', content: '' }));
  }

  push(ev: IREvent): string[] {
    const out: string[] = [];
    if (this.finished) return out;
    switch (ev.type) {
      case 'text':
        this.role(out);
        if (ev.text) out.push(this.chunk({ content: ev.text }));
        break;
      case 'thinking':
        this.role(out);
        if (ev.text) out.push(this.chunk({ reasoning_content: ev.text }));
        break;
      case 'tool_call_start': {
        this.role(out);
        const i = this.toolIndex.size;
        this.toolIndex.set(ev.index, i);
        out.push(this.chunk({ tool_calls: [{ index: i, id: ev.id, type: 'function', function: { name: ev.name, arguments: '' } }] }));
        break;
      }
      case 'tool_call_args': {
        const i = this.toolIndex.get(ev.index);
        if (i !== undefined && ev.json) out.push(this.chunk({ tool_calls: [{ index: i, function: { arguments: ev.json } }] }));
        break;
      }
      case 'usage':
        Object.assign(this.usage, Object.fromEntries(Object.entries(ev.usage).filter(([, v]) => v !== undefined)));
        break;
      case 'stop':
        this.stopReason = ev.reason;
        break;
      default:
        break;
    }
    return out;
  }

  finish(): string[] {
    const out: string[] = [];
    if (this.finished) return out;
    this.role(out);
    this.finished = true;
    out.push(this.chunk({}, toOpenAIFinish(this.stopReason ?? 'end_turn')));
    if (this.includeUsage) {
      out.push(sseEvent(undefined, { id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: openaiUsageOut(this.usage) }));
    }
    out.push('data: [DONE]\n\n');
    return out;
  }

  error(type: string, message: string): string[] {
    this.finished = true;
    return [sseEvent(undefined, { error: { message, type, code: type } }), 'data: [DONE]\n\n'];
  }
}

export function resultToOpenAICompletion(r: IRResult, id: string, model: string, created: number): Obj {
  const text = r.parts.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
  const reasoning = r.parts.filter((p) => p.type === 'thinking').map((p) => (p as { text: string }).text).join('');
  const calls = r.parts
    .filter((p): p is Extract<IRPart, { type: 'tool_call' }> => p.type === 'tool_call')
    .map((p) => ({ id: p.id, type: 'function', function: { name: p.name, arguments: JSON.stringify(p.input ?? {}) } }));
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}), ...(reasoning ? { reasoning_content: reasoning } : {}) },
        finish_reason: toOpenAIFinish(r.stopReason),
        logprobs: null,
      },
    ],
    usage: openaiUsageOut(r.usage),
  };
}

export function openaiError(status: number, message: string): Obj {
  const type = status === 401 ? 'authentication_error' : status === 402 ? 'insufficient_quota' : status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return { error: { message, type, code: status } };
}
