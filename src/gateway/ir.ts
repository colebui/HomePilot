import { randomBytes } from 'node:crypto';

/**
 * The gateway's internal request and stream format. Every client format (OpenAI chat completions,
 * Anthropic messages) is parsed into this, and every upstream format is produced from it, so N
 * client formats and M upstream formats need N + M translators instead of N x M.
 *
 * When the client and the upstream speak the same format the gateway forwards the original body
 * instead (see gateway.ts), so nothing here has to model every field a provider accepts.
 */

/** Anthropic-style prompt-cache marker, e.g. { type: 'ephemeral', ttl: '1h' }. Kept opaque. */
export type CacheControl = Record<string, unknown>;

export type IRPart =
  | { type: 'text'; text: string; cache?: CacheControl }
  | { type: 'image'; mediaType?: string; data?: string; url?: string; cache?: CacheControl }
  | { type: 'tool_call'; id: string; name: string; input: unknown; cache?: CacheControl }
  | { type: 'tool_result'; toolCallId: string; content: IRPart[]; isError?: boolean; cache?: CacheControl }
  /** Visible reasoning. Only Anthropic signs it, and only signed thinking can be sent back to Anthropic. */
  | { type: 'thinking'; text: string; signature?: string }
  | { type: 'redacted_thinking'; data: string };

export interface IRMessage {
  /** 'system' here means a system message in the middle of the conversation. */
  role: 'system' | 'user' | 'assistant';
  parts: IRPart[];
}

export interface IRTool {
  name: string;
  description?: string;
  /** JSON Schema for the arguments. */
  parameters: Record<string, unknown>;
  cache?: CacheControl;
}

export type IRToolChoice = { type: 'auto' } | { type: 'none' } | { type: 'required' } | { type: 'tool'; name: string };

export type Effort = 'low' | 'medium' | 'high';

export interface IRRequest {
  system: { text: string; cache?: CacheControl }[];
  messages: IRMessage[];
  tools: IRTool[];
  toolChoice?: IRToolChoice;
  parallelToolCalls?: boolean;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string[];
  /** Ask for a JSON object answer. */
  json?: boolean;
  /** Reasoning wanted: a token budget (Anthropic style) or an effort level (OpenAI style). */
  thinking?: { budgetTokens?: number; effort?: Effort };
  stream: boolean;
  /** The client asked for a usage chunk at the end of an OpenAI-style stream. */
  streamUsage?: boolean;
  user?: string;
}

export type IRStopReason = 'end_turn' | 'max_tokens' | 'tool_use' | 'stop_sequence' | 'refusal' | 'error';

export interface IRUsage {
  /** All prompt tokens, including those read from or written to a prompt cache. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** What the provider says it charged, when it says (OpenRouter does). */
  costUsd?: number;
}

export function emptyUsage(): IRUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
}

/**
 * One step of an answer as it streams. `index` numbers the content blocks of the answer in order
 * (text, thinking or tool call), the way Anthropic numbers them.
 */
export type IREvent =
  | { type: 'start'; id?: string; model?: string; provider?: string }
  | { type: 'text'; index: number; text: string }
  | { type: 'thinking'; index: number; text: string }
  | { type: 'thinking_signature'; index: number; signature: string }
  | { type: 'redacted_thinking'; index: number; data: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | { type: 'tool_call_args'; index: number; json: string }
  | { type: 'block_stop'; index: number }
  | { type: 'usage'; usage: Partial<IRUsage> }
  | { type: 'stop'; reason: IRStopReason; stopSequence?: string };

/** A whole answer, built by collecting the events of a stream. */
export interface IRResult {
  id: string;
  model: string;
  provider?: string;
  parts: IRPart[];
  stopReason: IRStopReason;
  stopSequence?: string;
  usage: IRUsage;
}

export function mergeUsage(into: IRUsage, u: Partial<IRUsage>): void {
  if (u.inputTokens !== undefined) into.inputTokens = u.inputTokens;
  if (u.outputTokens !== undefined) into.outputTokens = u.outputTokens;
  if (u.cacheReadTokens !== undefined) into.cacheReadTokens = u.cacheReadTokens;
  if (u.cacheWriteTokens !== undefined) into.cacheWriteTokens = u.cacheWriteTokens;
  if (u.costUsd !== undefined) into.costUsd = u.costUsd;
}

/** Builds an IRResult from a stream of events. */
export class ResultCollector {
  private readonly blocks = new Map<number, IRPart & { argsJson?: string }>();
  private id = '';
  private model = '';
  private provider: string | undefined;
  private stopReason: IRStopReason = 'end_turn';
  private stopSequence: string | undefined;
  readonly usage: IRUsage = emptyUsage();
  /** Set once any answer content (not just the start event) arrived. */
  sawContent = false;

  push(ev: IREvent): void {
    switch (ev.type) {
      case 'start':
        this.id ||= ev.id ?? '';
        this.model ||= ev.model ?? '';
        this.provider ??= ev.provider;
        return;
      case 'text': {
        this.sawContent = true;
        const b = this.blocks.get(ev.index);
        if (b && b.type === 'text') b.text += ev.text;
        else this.blocks.set(ev.index, { type: 'text', text: ev.text });
        return;
      }
      case 'thinking': {
        this.sawContent = true;
        const b = this.blocks.get(ev.index);
        if (b && b.type === 'thinking') b.text += ev.text;
        else this.blocks.set(ev.index, { type: 'thinking', text: ev.text });
        return;
      }
      case 'thinking_signature': {
        const b = this.blocks.get(ev.index);
        if (b && b.type === 'thinking') b.signature = (b.signature ?? '') + ev.signature;
        else this.blocks.set(ev.index, { type: 'thinking', text: '', signature: ev.signature });
        return;
      }
      case 'redacted_thinking':
        this.sawContent = true;
        this.blocks.set(ev.index, { type: 'redacted_thinking', data: ev.data });
        return;
      case 'tool_call_start':
        this.sawContent = true;
        this.blocks.set(ev.index, { type: 'tool_call', id: ev.id, name: ev.name, input: {}, argsJson: '' });
        return;
      case 'tool_call_args': {
        const b = this.blocks.get(ev.index);
        if (b && b.type === 'tool_call') b.argsJson = (b.argsJson ?? '') + ev.json;
        return;
      }
      case 'block_stop':
        return;
      case 'usage':
        mergeUsage(this.usage, ev.usage);
        return;
      case 'stop':
        this.stopReason = ev.reason;
        this.stopSequence = ev.stopSequence;
        return;
    }
  }

  result(fallbackModel: string): IRResult {
    const parts: IRPart[] = [...this.blocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => {
        if (b.type !== 'tool_call') return b;
        const { argsJson, ...rest } = b;
        return { ...rest, input: parseArgs(argsJson ?? '') };
      });
    return {
      id: this.id,
      model: this.model || fallbackModel,
      ...(this.provider ? { provider: this.provider } : {}),
      parts,
      stopReason: this.stopReason,
      ...(this.stopSequence ? { stopSequence: this.stopSequence } : {}),
      usage: this.usage,
    };
  }
}

/** Tool arguments arrive as JSON text. Empty means no arguments; broken JSON is kept, not dropped. */
export function parseArgs(json: string): unknown {
  if (!json.trim()) return {};
  try {
    return JSON.parse(json);
  } catch {
    return { _unparsed_arguments: json };
  }
}

/** Tool call ids must look like [A-Za-z0-9_-]+ for Anthropic. Other providers are looser. */
export function safeToolId(id: string | undefined, fallbackSeed: number): string {
  const clean = (id ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
  return clean || `toolu_hp${randomBytes(6).toString('hex')}${fallbackSeed}`;
}

/** Text of a request, for size estimates and routing heuristics. */
export function requestText(ir: IRRequest): { system: string; lastUser: string; all: string } {
  const sys = ir.system.map((s) => s.text).join('\n');
  const partText = (p: IRPart): string => {
    switch (p.type) {
      case 'text':
        return p.text;
      case 'tool_call':
        return `${p.name} ${JSON.stringify(p.input)}`;
      case 'tool_result':
        return p.content.map(partText).join('\n');
      case 'thinking':
        return p.text;
      default:
        return '';
    }
  };
  const msgs = ir.messages.map((m) => m.parts.map(partText).join('\n'));
  const lastUserMsg = [...ir.messages].reverse().find((m) => m.role === 'user' && m.parts.some((p) => p.type === 'text'));
  const lastUser = lastUserMsg ? lastUserMsg.parts.filter((p) => p.type === 'text').map(partText).join('\n') : '';
  const tools = ir.tools.map((t) => `${t.name} ${t.description ?? ''} ${JSON.stringify(t.parameters)}`).join('\n');
  return { system: sys, lastUser, all: [sys, tools, ...msgs].join('\n') };
}

/** Rough token count (about 4 characters a token, images about 1,500). Used only for routing. */
export function estimateTokens(ir: IRRequest): number {
  let images = 0;
  for (const m of ir.messages) {
    for (const p of m.parts) {
      if (p.type === 'image') images++;
      if (p.type === 'tool_result') images += p.content.filter((c) => c.type === 'image').length;
    }
  }
  return Math.ceil(requestText(ir).all.length / 4) + images * 1500;
}
