import {
  ResultCollector,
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

/** A request the client got wrong: answered with HTTP 400 and never retried. */
export class BadRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BadRequestError';
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const cacheOf = (b: Obj): { cache?: CacheControl } => (isObj(b.cache_control) ? { cache: b.cache_control } : {});

// ---------------------------------------------------------------------------------------------
// Anthropic request -> IR

function blockToParts(b: unknown, where: string): IRPart[] {
  if (typeof b === 'string') return [{ type: 'text', text: b }];
  if (!isObj(b)) throw new BadRequestError(`${where}: content blocks must be objects`);
  switch (b.type) {
    case 'text':
      return [{ type: 'text', text: str(b.text) ?? '', ...cacheOf(b) }];
    case 'image': {
      const src = isObj(b.source) ? b.source : {};
      if (src.type === 'base64') return [{ type: 'image', mediaType: str(src.media_type), data: str(src.data) ?? '', ...cacheOf(b) }];
      if (src.type === 'url') return [{ type: 'image', url: str(src.url) ?? '', ...cacheOf(b) }];
      return [];
    }
    case 'tool_use':
      return [{ type: 'tool_call', id: str(b.id) ?? '', name: str(b.name) ?? '', input: b.input ?? {}, ...cacheOf(b) }];
    case 'tool_result': {
      const raw = b.content;
      const content: IRPart[] = typeof raw === 'string' ? [{ type: 'text', text: raw }] : Array.isArray(raw) ? raw.flatMap((c) => blockToParts(c, where)) : [];
      return [{ type: 'tool_result', toolCallId: str(b.tool_use_id) ?? '', content, ...(b.is_error === true ? { isError: true } : {}), ...cacheOf(b) }];
    }
    case 'thinking':
      return [{ type: 'thinking', text: str(b.thinking) ?? '', ...(str(b.signature) ? { signature: str(b.signature)! } : {}) }];
    case 'redacted_thinking':
      return [{ type: 'redacted_thinking', data: str(b.data) ?? '' }];
    case 'document':
      // PDFs and other documents only travel to Anthropic intact (same-format passthrough).
      return [{ type: 'text', text: `[document${isObj(b) && str(b.title) ? ` "${str(b.title)}"` : ''} not available to this model]` }];
    default:
      // Server tool blocks (web search results and the like) only mean something to Anthropic.
      return [];
  }
}

function contentToParts(content: unknown, where: string): IRPart[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (Array.isArray(content)) return content.flatMap((b) => blockToParts(b, where));
  if (content === undefined || content === null) return [];
  throw new BadRequestError(`${where}: content must be a string or an array`);
}

export function effortFromBudget(budget: number): Effort {
  if (budget < 4096) return 'low';
  if (budget < 16_384) return 'medium';
  return 'high';
}

export function anthropicRequestToIR(body: unknown): IRRequest {
  if (!isObj(body)) throw new BadRequestError('body must be a JSON object');
  if (!Array.isArray(body.messages)) throw new BadRequestError('messages: required array');

  const system: IRRequest['system'] = [];
  if (typeof body.system === 'string') system.push({ text: body.system });
  else if (Array.isArray(body.system)) {
    for (const s of body.system) if (isObj(s) && s.type === 'text') system.push({ text: str(s.text) ?? '', ...cacheOf(s) });
  }

  const messages: IRMessage[] = body.messages.map((m: unknown, i: number) => {
    if (!isObj(m)) throw new BadRequestError(`messages.${i}: must be an object`);
    const role = m.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') throw new BadRequestError(`messages.${i}.role: must be user or assistant`);
    return { role, parts: contentToParts(m.content, `messages.${i}`) };
  });

  const tools: IRTool[] = [];
  if (Array.isArray(body.tools)) {
    for (const t of body.tools) {
      // Server tools (web search, code execution...) have a dated type and no input_schema.
      if (!isObj(t) || !isObj(t.input_schema)) continue;
      if (t.type !== undefined && t.type !== 'custom') continue;
      tools.push({ name: str(t.name) ?? '', ...(str(t.description) ? { description: str(t.description)! } : {}), parameters: t.input_schema, ...cacheOf(t) });
    }
  }

  let toolChoice: IRToolChoice | undefined;
  let parallelToolCalls: boolean | undefined;
  if (isObj(body.tool_choice)) {
    const tc = body.tool_choice;
    if (tc.type === 'auto') toolChoice = { type: 'auto' };
    else if (tc.type === 'any') toolChoice = { type: 'required' };
    else if (tc.type === 'none') toolChoice = { type: 'none' };
    else if (tc.type === 'tool' && str(tc.name)) toolChoice = { type: 'tool', name: str(tc.name)! };
    if (tc.disable_parallel_tool_use === true) parallelToolCalls = false;
  }

  let thinking: IRRequest['thinking'];
  if (isObj(body.thinking)) {
    const budget = num(body.thinking.budget_tokens);
    if (body.thinking.type === 'enabled') thinking = { ...(budget ? { budgetTokens: budget, effort: effortFromBudget(budget) } : { effort: 'medium' }) };
    else if (body.thinking.type === 'adaptive') thinking = {};
  }
  const effort = isObj(body.output_config) ? str(body.output_config.effort) : undefined;
  if (effort === 'low' || effort === 'medium' || effort === 'high') thinking = { ...(thinking ?? {}), effort };

  const maxTokens = num(body.max_tokens);
  const stop = Array.isArray(body.stop_sequences) ? body.stop_sequences.filter((s): s is string => typeof s === 'string') : undefined;
  const user = isObj(body.metadata) ? str(body.metadata.user_id) : undefined;
  return {
    system,
    messages,
    tools,
    ...(toolChoice ? { toolChoice } : {}),
    ...(parallelToolCalls !== undefined ? { parallelToolCalls } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature)! } : {}),
    ...(num(body.top_p) !== undefined ? { topP: num(body.top_p)! } : {}),
    ...(stop?.length ? { stop } : {}),
    ...(thinking ? { thinking } : {}),
    stream: body.stream === true,
    ...(user ? { user } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// IR -> Anthropic request (used when a non-Anthropic client is routed to Claude)

const THINKING_BUDGET: Record<Effort, number> = { low: 2048, medium: 8192, high: 16_384 };

function partToBlock(p: IRPart): Obj | undefined {
  const cc = 'cache' in p && p.cache ? { cache_control: p.cache } : {};
  switch (p.type) {
    case 'text':
      return p.text ? { type: 'text', text: p.text, ...cc } : undefined;
    case 'image':
      if (p.data) return { type: 'image', source: { type: 'base64', media_type: p.mediaType ?? 'image/png', data: p.data }, ...cc };
      if (p.url) return { type: 'image', source: { type: 'url', url: p.url }, ...cc };
      return undefined;
    case 'tool_call':
      return { type: 'tool_use', id: safeToolId(p.id, 0), name: p.name, input: isObj(p.input) ? p.input : {}, ...cc };
    case 'tool_result': {
      const content = p.content.map(partToBlock).filter((b): b is Obj => b !== undefined);
      return { type: 'tool_result', tool_use_id: safeToolId(p.toolCallId, 0), content: content.length ? content : '', ...(p.isError ? { is_error: true } : {}), ...cc };
    }
    case 'thinking':
      // Unsigned reasoning (from another provider) cannot be sent back to Anthropic.
      return p.signature ? { type: 'thinking', thinking: p.text, signature: p.signature } : undefined;
    case 'redacted_thinking':
      return { type: 'redacted_thinking', data: p.data };
  }
}

export function irToAnthropicBody(ir: IRRequest, model: string): Obj {
  const system: Obj[] = ir.system.filter((s) => s.text).map((s) => ({ type: 'text', text: s.text, ...(s.cache ? { cache_control: s.cache } : {}) }));
  if (ir.json) system.push({ type: 'text', text: 'Respond with a single JSON object and nothing else.' });

  // Anthropic wants alternating user/assistant turns that start with the user, and tool results
  // first in a user turn. Mid-conversation system messages become marked user text.
  const merged: { role: 'user' | 'assistant'; blocks: Obj[] }[] = [];
  for (const m of ir.messages) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const parts = m.role === 'system' ? m.parts.map((p) => (p.type === 'text' ? { ...p, text: `<system>${p.text}</system>` } : p)) : m.parts;
    const blocks = parts.map(partToBlock).filter((b): b is Obj => b !== undefined);
    if (!blocks.length) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === role) last.blocks.push(...blocks);
    else merged.push({ role, blocks });
  }
  if (merged[0]?.role === 'assistant') merged.unshift({ role: 'user', blocks: [{ type: 'text', text: '(continue)' }] });
  for (const m of merged) {
    if (m.role === 'user') m.blocks.sort((a, b) => Number(b.type === 'tool_result') - Number(a.type === 'tool_result'));
  }

  let maxTokens = ir.maxTokens ?? 8192;
  let thinking: Obj | undefined;
  if (ir.thinking && (ir.thinking.budgetTokens || ir.thinking.effort)) {
    // With thinking on, a tool-use turn must start with its thinking block. A turn that came from a
    // model without signed thinking has none, so thinking stays off for that request.
    const lastAssistant = [...merged].reverse().find((m) => m.role === 'assistant');
    const pendingToolTurn = lastAssistant?.blocks.some((b) => b.type === 'tool_use') && merged[merged.length - 1]?.role === 'user';
    const hasSignedThinking = lastAssistant?.blocks[0]?.type === 'thinking' || lastAssistant?.blocks[0]?.type === 'redacted_thinking';
    if (!pendingToolTurn || hasSignedThinking) {
      const budget = Math.max(1024, ir.thinking.budgetTokens ?? THINKING_BUDGET[ir.thinking.effort ?? 'medium']);
      if (maxTokens <= budget) maxTokens = budget + 4096;
      thinking = { type: 'enabled', budget_tokens: budget };
    }
  }
  if (!thinking) {
    for (const m of merged) if (m.role === 'assistant') m.blocks = m.blocks.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
  }

  const tools = ir.tools.map((t) => ({ name: t.name, ...(t.description ? { description: t.description } : {}), input_schema: t.parameters, ...(t.cache ? { cache_control: t.cache } : {}) }));
  let toolChoice: Obj | undefined;
  if (ir.toolChoice || ir.parallelToolCalls === false) {
    const tc = ir.toolChoice ?? { type: 'auto' };
    toolChoice = tc.type === 'required' ? { type: 'any' } : tc.type === 'tool' ? { type: 'tool', name: tc.name } : { type: tc.type };
    if (ir.parallelToolCalls === false && tc.type !== 'none') toolChoice.disable_parallel_tool_use = true;
  }

  return {
    model,
    max_tokens: maxTokens,
    ...(system.length ? { system } : {}),
    messages: merged.map((m) => ({ role: m.role, content: m.blocks })),
    ...(tools.length && ir.toolChoice?.type !== 'none' ? { tools } : {}),
    ...(toolChoice && tools.length && ir.toolChoice?.type !== 'none' ? { tool_choice: toolChoice } : {}),
    // Anthropic rejects temperature and top_p alongside thinking.
    ...(!thinking && ir.temperature !== undefined ? { temperature: Math.min(1, ir.temperature) } : {}),
    ...(!thinking && ir.topP !== undefined ? { top_p: ir.topP } : {}),
    ...(ir.stop?.length ? { stop_sequences: ir.stop } : {}),
    ...(thinking ? { thinking } : {}),
    ...(ir.user ? { metadata: { user_id: ir.user.slice(0, 256) } } : {}),
    stream: true,
  };
}

// ---------------------------------------------------------------------------------------------
// Anthropic stream -> IR events

export function anthropicUsage(u: unknown): Partial<IRUsage> {
  if (!isObj(u)) return {};
  const input = num(u.input_tokens);
  const read = num(u.cache_read_input_tokens) ?? 0;
  const write = num(u.cache_creation_input_tokens) ?? 0;
  const out: Partial<IRUsage> = {};
  // Anthropic's input_tokens leaves out cached tokens; the gateway counts all prompt tokens.
  if (input !== undefined) out.inputTokens = input + read + write;
  if (num(u.output_tokens) !== undefined) out.outputTokens = num(u.output_tokens)!;
  if (u.cache_read_input_tokens !== undefined) out.cacheReadTokens = read;
  if (u.cache_creation_input_tokens !== undefined) out.cacheWriteTokens = write;
  return out;
}

export function anthropicStopReason(r: unknown): IRStopReason {
  switch (r) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'tool_use':
      return 'tool_use';
    case 'stop_sequence':
      return 'stop_sequence';
    case 'refusal':
      return 'refusal';
    default:
      return 'end_turn';
  }
}

/** Turns Anthropic stream events into IR events. Keeps the upstream's block numbering. */
export class AnthropicStreamParser {
  private readonly kinds = new Map<number, string>();
  /** True once text, thinking or a tool call has started: the point after which a retry would repeat output. */
  sawContent = false;

  parse(msg: SseMessage): IREvent[] {
    if (!msg.data) return [];
    let ev: Obj;
    try {
      const parsed: unknown = JSON.parse(msg.data);
      if (!isObj(parsed)) return [];
      ev = parsed;
    } catch {
      return [];
    }
    switch (ev.type) {
      case 'message_start': {
        const m = isObj(ev.message) ? ev.message : {};
        return [
          { type: 'start', ...(str(m.id) ? { id: str(m.id)! } : {}), ...(str(m.model) ? { model: str(m.model)! } : {}) },
          { type: 'usage', usage: anthropicUsage(m.usage) },
        ];
      }
      case 'content_block_start': {
        const index = num(ev.index) ?? 0;
        const b = isObj(ev.content_block) ? ev.content_block : {};
        this.kinds.set(index, str(b.type) ?? '');
        if (b.type === 'text') {
          this.sawContent = true;
          return str(b.text) ? [{ type: 'text', index, text: str(b.text)! }] : [{ type: 'text', index, text: '' }];
        }
        if (b.type === 'thinking') {
          this.sawContent = true;
          return [{ type: 'thinking', index, text: str(b.thinking) ?? '' }];
        }
        if (b.type === 'redacted_thinking') {
          this.sawContent = true;
          return [{ type: 'redacted_thinking', index, data: str(b.data) ?? '' }];
        }
        if (b.type === 'tool_use') {
          this.sawContent = true;
          const evs: IREvent[] = [{ type: 'tool_call_start', index, id: str(b.id) ?? '', name: str(b.name) ?? '' }];
          if (isObj(b.input) && Object.keys(b.input).length) evs.push({ type: 'tool_call_args', index, json: JSON.stringify(b.input) });
          return evs;
        }
        return [];
      }
      case 'content_block_delta': {
        const index = num(ev.index) ?? 0;
        const d = isObj(ev.delta) ? ev.delta : {};
        if (d.type === 'text_delta') return [{ type: 'text', index, text: str(d.text) ?? '' }];
        if (d.type === 'input_json_delta') return [{ type: 'tool_call_args', index, json: str(d.partial_json) ?? '' }];
        if (d.type === 'thinking_delta') return [{ type: 'thinking', index, text: str(d.thinking) ?? '' }];
        if (d.type === 'signature_delta') return [{ type: 'thinking_signature', index, signature: str(d.signature) ?? '' }];
        return [];
      }
      case 'content_block_stop': {
        const index = num(ev.index) ?? 0;
        const kind = this.kinds.get(index);
        return kind === 'text' || kind === 'thinking' || kind === 'redacted_thinking' || kind === 'tool_use' ? [{ type: 'block_stop', index }] : [];
      }
      case 'message_delta': {
        const d = isObj(ev.delta) ? ev.delta : {};
        const evs: IREvent[] = [{ type: 'usage', usage: anthropicUsage(ev.usage) }];
        if (d.stop_reason !== undefined && d.stop_reason !== null) {
          evs.push({ type: 'stop', reason: anthropicStopReason(d.stop_reason), ...(str(d.stop_sequence) ? { stopSequence: str(d.stop_sequence)! } : {}) });
        }
        return evs;
      }
      case 'error': {
        const e = isObj(ev.error) ? ev.error : {};
        throw new UpstreamStreamError(str(e.message) ?? 'upstream stream error', str(e.type) ?? 'api_error');
      }
      default:
        return [];
    }
  }
}

/** Reads a whole (non-streamed) Anthropic message into IR events, for usage accounting and translation. */
export function anthropicMessageToEvents(body: unknown): IREvent[] {
  if (!isObj(body)) return [];
  const evs: IREvent[] = [{ type: 'start', ...(str(body.id) ? { id: str(body.id)! } : {}), ...(str(body.model) ? { model: str(body.model)! } : {}) }];
  const content = Array.isArray(body.content) ? body.content : [];
  content.forEach((b: unknown, index: number) => {
    if (!isObj(b)) return;
    if (b.type === 'text') evs.push({ type: 'text', index, text: str(b.text) ?? '' });
    else if (b.type === 'thinking') {
      evs.push({ type: 'thinking', index, text: str(b.thinking) ?? '' });
      if (str(b.signature)) evs.push({ type: 'thinking_signature', index, signature: str(b.signature)! });
    } else if (b.type === 'tool_use') {
      evs.push({ type: 'tool_call_start', index, id: str(b.id) ?? '', name: str(b.name) ?? '' });
      evs.push({ type: 'tool_call_args', index, json: JSON.stringify(b.input ?? {}) });
    }
    evs.push({ type: 'block_stop', index });
  });
  evs.push({ type: 'usage', usage: anthropicUsage(body.usage) });
  evs.push({ type: 'stop', reason: anthropicStopReason(body.stop_reason), ...(str(body.stop_sequence) ? { stopSequence: str(body.stop_sequence)! } : {}) });
  return evs;
}

// ---------------------------------------------------------------------------------------------
// IR events -> Anthropic stream (answering an Anthropic client, e.g. Claude Code, from another provider)

export function toAnthropicStopReason(r: IRStopReason): string {
  return r === 'error' ? 'end_turn' : r;
}

function anthropicUsageOut(u: IRUsage): Obj {
  return {
    input_tokens: Math.max(0, u.inputTokens - u.cacheReadTokens - u.cacheWriteTokens),
    output_tokens: u.outputTokens,
    cache_read_input_tokens: u.cacheReadTokens,
    cache_creation_input_tokens: u.cacheWriteTokens,
  };
}

/**
 * Writes an Anthropic-format stream. Reasoning from other providers is left out: it has no
 * signature, and Anthropic clients send thinking blocks back expecting one.
 */
export class AnthropicStreamEncoder {
  private started = false;
  private readonly open = new Map<number, string>();
  /** IR block index -> Anthropic block index (dropped blocks leave no gaps). */
  private readonly indexMap = new Map<number, number>();
  private next = 0;
  private readonly usage: IRUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  private stopReason: IRStopReason = 'end_turn';
  private stopSequence: string | undefined;
  private finished = false;

  constructor(
    private readonly id: string,
    private readonly model: string,
    private readonly keepUnsignedThinking = false,
  ) {}

  private startIfNeeded(out: string[]): void {
    if (this.started) return;
    this.started = true;
    out.push(
      sseEvent('message_start', {
        type: 'message_start',
        message: { id: this.id, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: anthropicUsageOut(this.usage) },
      }),
    );
  }

  private openBlock(out: string[], irIndex: number, kind: string, block: Obj): number {
    let idx = this.indexMap.get(irIndex);
    if (idx !== undefined) return idx;
    // Anthropic blocks are sequential: close any other open block first.
    for (const [i] of this.open) this.closeBlock(out, i);
    idx = this.next++;
    this.indexMap.set(irIndex, idx);
    this.open.set(idx, kind);
    out.push(sseEvent('content_block_start', { type: 'content_block_start', index: idx, content_block: block }));
    return idx;
  }

  private closeBlock(out: string[], idx: number): void {
    if (!this.open.has(idx)) return;
    this.open.delete(idx);
    out.push(sseEvent('content_block_stop', { type: 'content_block_stop', index: idx }));
  }

  push(ev: IREvent): string[] {
    const out: string[] = [];
    if (this.finished) return out;
    this.startIfNeeded(out);
    switch (ev.type) {
      case 'start':
        break;
      case 'text': {
        const idx = this.openBlock(out, ev.index, 'text', { type: 'text', text: '' });
        if (ev.text) out.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'text_delta', text: ev.text } }));
        break;
      }
      case 'thinking': {
        if (!this.keepUnsignedThinking) break;
        const idx = this.openBlock(out, ev.index, 'thinking', { type: 'thinking', thinking: '', signature: '' });
        if (ev.text) out.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'thinking_delta', thinking: ev.text } }));
        break;
      }
      case 'thinking_signature': {
        const idx = this.indexMap.get(ev.index);
        if (idx !== undefined) out.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: ev.signature } }));
        break;
      }
      case 'redacted_thinking':
        if (this.keepUnsignedThinking) this.openBlock(out, ev.index, 'redacted_thinking', { type: 'redacted_thinking', data: ev.data });
        break;
      case 'tool_call_start':
        this.openBlock(out, ev.index, 'tool_use', { type: 'tool_use', id: safeToolId(ev.id, ev.index), name: ev.name, input: {} });
        break;
      case 'tool_call_args': {
        const idx = this.indexMap.get(ev.index);
        if (idx !== undefined && ev.json) out.push(sseEvent('content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: ev.json } }));
        break;
      }
      case 'block_stop': {
        const idx = this.indexMap.get(ev.index);
        if (idx !== undefined) this.closeBlock(out, idx);
        break;
      }
      case 'usage':
        Object.assign(this.usage, Object.fromEntries(Object.entries(ev.usage).filter(([, v]) => v !== undefined)));
        break;
      case 'stop':
        this.stopReason = ev.reason;
        this.stopSequence = ev.stopSequence;
        break;
    }
    return out;
  }

  /** Close open blocks and send message_delta and message_stop: Claude Code treats a stream without them as dropped. */
  finish(): string[] {
    const out: string[] = [];
    if (this.finished) return out;
    this.startIfNeeded(out);
    for (const [i] of this.open) this.closeBlock(out, i);
    this.finished = true;
    out.push(
      sseEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: toAnthropicStopReason(this.stopReason), stop_sequence: this.stopSequence ?? null },
        usage: anthropicUsageOut(this.usage),
      }),
    );
    out.push(sseEvent('message_stop', { type: 'message_stop' }));
    return out;
  }

  error(type: string, message: string): string[] {
    this.finished = true;
    return [sseEvent('error', { type: 'error', error: { type, message } })];
  }
}

export const ANTHROPIC_PING = sseEvent('ping', { type: 'ping' });

export function resultToAnthropicMessage(r: IRResult, id: string, model: string, keepUnsignedThinking = false): Obj {
  const content: Obj[] = [];
  for (const p of r.parts) {
    if (p.type === 'text') content.push({ type: 'text', text: p.text });
    else if (p.type === 'tool_call') content.push({ type: 'tool_use', id: safeToolId(p.id, content.length), name: p.name, input: isObj(p.input) ? p.input : {} });
    else if (p.type === 'thinking' && (p.signature || keepUnsignedThinking)) content.push({ type: 'thinking', thinking: p.text, signature: p.signature ?? '' });
    else if (p.type === 'redacted_thinking') content.push({ type: 'redacted_thinking', data: p.data });
  }
  return {
    id,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: toAnthropicStopReason(r.stopReason),
    stop_sequence: r.stopSequence ?? null,
    usage: anthropicUsageOut(r.usage),
  };
}

export function anthropicError(type: string, message: string): Obj {
  return { type: 'error', error: { type, message } };
}

export function anthropicErrorType(status: number): string {
  if (status === 400) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 402) return 'billing_error';
  if (status === 403) return 'permission_error';
  if (status === 404) return 'not_found_error';
  if (status === 413) return 'request_too_large';
  if (status === 429) return 'rate_limit_error';
  if (status === 529) return 'overloaded_error';
  return 'api_error';
}

export { ResultCollector };
