import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { anthropicRequestToIR, irToAnthropicBody } from '../src/gateway/anthropic.js';
import { claudeTier, estimateRequest } from '../src/gateway/estimate.js';
import { openaiRequestToIR, irToOpenAIBody, OpenAIStreamParser, sanitizeSchema } from '../src/gateway/openai.js';
import { readSse } from '../src/gateway/sse.js';
import { ResultCollector } from '../src/gateway/ir.js';
import { harness, type Harness } from './helpers.js';

// ---------------------------------------------------------------------------------------------
// Fake upstream providers: real HTTP servers that speak just enough Anthropic and OpenAI.

interface Seen {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

type Scenario = 'ok' | 'tool' | 'overloaded' | 'bad_request' | 'error_before_content' | 'error_after_content' | 'empty';

class FakeUpstream {
  server: Server;
  seen: Seen[] = [];
  queue: Scenario[] = [];
  url = '';

  constructor(private readonly kind: 'anthropic' | 'openai') {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {};
        this.seen.push({ path: req.url ?? '', headers: req.headers, body });
        if (req.url?.endsWith('/messages/count_tokens')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ input_tokens: 4242 }));
          return;
        }
        const scenario = this.queue.shift() ?? 'ok';
        if (scenario === 'overloaded') {
          res.writeHead(this.kind === 'anthropic' ? 529 : 503, { 'content-type': 'application/json', 'retry-after': '2' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }));
          return;
        }
        if (scenario === 'bad_request') {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking.type: adaptive is not supported' } }));
          return;
        }
        if (this.kind === 'anthropic') this.anthropic(res, body, scenario);
        else this.openai(res, body, scenario);
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}/v1`;
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()));
  }

  private anthropic(res: import('node:http').ServerResponse, body: Record<string, unknown>, scenario: Scenario): void {
    const usage = { input_tokens: 100, cache_read_input_tokens: 50, cache_creation_input_tokens: 10, output_tokens: 1 };
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json', 'request-id': 'req_fake' });
      res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'Hello there' }], stop_reason: 'end_turn', stop_sequence: null, usage: { ...usage, output_tokens: 7 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-unified-status': 'allowed' });
    const ev = (name: string, data: unknown): void => {
      res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    ev('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage } });
    if (scenario === 'error_before_content') {
      ev('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      res.end();
      return;
    }
    ev('ping', { type: 'ping' });
    if (scenario !== 'empty') {
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hello' } });
      if (scenario === 'error_after_content') {
        ev('error', { type: 'error', error: { type: 'api_error', message: 'boom' } });
        res.end();
        return;
      }
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' there' } });
      ev('content_block_stop', { type: 'content_block_stop', index: 0 });
    }
    if (scenario === 'tool') {
      ev('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } });
      ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"command":' } });
      ev('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"ls"}' } });
      ev('content_block_stop', { type: 'content_block_stop', index: 1 });
    }
    ev('message_delta', { type: 'message_delta', delta: { stop_reason: scenario === 'tool' ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } });
    ev('message_stop', { type: 'message_stop' });
    res.end();
  }

  private openai(res: import('node:http').ServerResponse, body: Record<string, unknown>, scenario: Scenario): void {
    const usage = { prompt_tokens: 120, completion_tokens: 9, total_tokens: 129, prompt_tokens_details: { cached_tokens: 20 }, cost: 0.00042 };
    if (body.stream !== true) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl-1', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'Hi from openai' }, finish_reason: 'stop' }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (o: unknown): void => {
      res.write(`data: ${JSON.stringify(o)}\n\n`);
    };
    const chunk = (delta: unknown, finish: string | null = null): unknown => ({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: body.model, provider: 'FakeCloud', choices: [{ index: 0, delta, finish_reason: finish }] });
    if (scenario === 'error_before_content') {
      send({ error: { message: 'upstream exploded', code: 502 } });
      res.end();
      return;
    }
    send(chunk({ role: 'assistant', content: '' }));
    if (scenario === 'tool') {
      send(chunk({ tool_calls: [{ index: 0, id: 'call_abc', type: 'function', function: { name: 'Bash', arguments: '' } }] }));
      send(chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] }));
      send(chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls"}' } }] }));
      send(chunk({}, 'tool_calls'));
    } else if (scenario !== 'empty') {
      send(chunk({ content: 'Hi' }));
      send(chunk({ content: ' from openai' }));
      send(chunk({}, 'stop'));
    } else send(chunk({}, 'stop'));
    send({ id: 'chatcmpl-1', object: 'chat.completion.chunk', model: body.model, choices: [], usage });
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

async function sseEvents(res: Response): Promise<{ event?: string; data: unknown }[]> {
  const out: { event?: string; data: unknown }[] = [];
  for await (const m of readSse(res.body!)) {
    if (!m.data) continue;
    out.push({ ...(m.event ? { event: m.event } : {}), data: m.data === '[DONE]' ? '[DONE]' : JSON.parse(m.data) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------

let h: Harness;
let anthropic: FakeUpstream;
let openai: FakeUpstream;
let openrouter: FakeUpstream;
let gw: Server;
let base = '';
let key = '';

const PROVIDER_KEYS = { ANTHROPIC_API_KEY: 'sk-ant-PROVIDER', OPENAI_API_KEY: 'sk-oa-PROVIDER', OPENROUTER_API_KEY: 'sk-or-PROVIDER' };

beforeEach(async () => {
  anthropic = new FakeUpstream('anthropic');
  openai = new FakeUpstream('openai');
  openrouter = new FakeUpstream('openai');
  await Promise.all([anthropic.start(), openai.start(), openrouter.start()]);
  h = harness({
    app: {
      keyLookup: { env: PROVIDER_KEYS, keychain: () => undefined },
      gateway: { mock: false, baseUrls: { anthropic: anthropic.url, openai: openai.url, openrouter: openrouter.url } },
    },
  });
  for (const m of ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5', 'openai/gpt-6.1-terra']) h.app.allowlist.set(m, true, 'test');
  key = h.app.gatewayKeys.create('claude-code').key;
  gw = h.app.gateway().createServer();
  await new Promise<void>((r) => gw.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((r) => gw.close(() => r()));
  await Promise.all([anthropic.stop(), openai.stop(), openrouter.stop()]);
  h.cleanup();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers }, body: JSON.stringify(body) });

const claudeCodeBody = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  model: 'claude-sonnet-5-5',
  max_tokens: 32000,
  stream: true,
  system: [
    { type: 'text', text: 'x-anthropic-billing-header: cc_version=9.9' },
    { type: 'text', text: 'You are Claude Code.', cache_control: { type: 'ephemeral' } },
  ],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'list the files', cache_control: { type: 'ephemeral' } }] }],
  tools: [{ name: 'Bash', description: 'Run a shell command', input_schema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false } }],
  thinking: { type: 'adaptive' },
  context_management: { edits: [{ type: 'clear_tool_uses_20250919' }] },
  metadata: { user_id: 'session_abc' },
  ...extra,
});

describe('gateway: access', () => {
  it('needs a gateway key, and answers in the format of the endpoint', async () => {
    const r1 = await fetch(`${base}/v1/messages`, { method: 'POST', body: '{}' });
    expect(r1.status).toBe(401);
    expect(((await r1.json()) as { type: string; error: { type: string } }).error.type).toBe('authentication_error');
    const r2 = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { authorization: 'Bearer sk-or-PROVIDER' }, body: '{}' });
    expect(r2.status).toBe(401);
    expect(((await r2.json()) as { error: { message: string } }).error.message).toMatch(/gateway key/);
    // Provider keys are never accepted as gateway keys, and a disabled key stops working.
    h.app.gatewayKeys.setDisabled('claude-code', true);
    expect((await post('/v1/messages', claudeCodeBody())).status).toBe(401);
  });

  it('accepts the key as x-api-key too, and answers the Claude Code warm-up probe', async () => {
    const r = await fetch(`${base}/v1/models`, { headers: { 'x-api-key': key } });
    expect(r.status).toBe(200);
    const ids = ((await r.json()) as { data: { id: string }[] }).data.map((m) => m.id);
    expect(ids).toContain('auto');
    expect(ids).toContain('anthropic/claude-sonnet-5.5');
    expect((await fetch(`${base}/api/hello`, { method: 'HEAD' })).status).toBe(200);
  });

  it('stores only a hash of each gateway key', () => {
    const rows = h.app.db.all<Record<string, unknown>>('SELECT * FROM gateway_keys');
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(rows[0]!.key_prefix).toBe(`${key.slice(0, 8)}...`);
  });
});

describe('gateway: Claude Code to Anthropic (same format)', () => {
  it('forwards the body and the stream unchanged, with the provider key and anthropic-* headers', async () => {
    const r = await post('/v1/messages?beta=true', claudeCodeBody(), { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'context-management-2025-06-27,interleaved-thinking-2025-05-14', 'x-claude-code-session-id': 's1' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(r.headers.get('x-homepilot-model')).toBe('anthropic/claude-sonnet-5.5');
    expect(r.headers.get('x-homepilot-provider')).toBe('anthropic');
    expect(r.headers.get('anthropic-ratelimit-unified-status')).toBe('allowed');
    const events = await sseEvents(r);
    expect(events.map((e) => e.event)).toEqual(['message_start', 'ping', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);

    const up = anthropic.seen[0]!;
    expect(up.headers['x-api-key']).toBe('sk-ant-PROVIDER');
    expect(up.headers.authorization).toBeUndefined();
    expect(up.headers['anthropic-beta']).toBe('context-management-2025-06-27,interleaved-thinking-2025-05-14');
    expect(up.body.model).toBe('claude-sonnet-5-5');
    // Fields the gateway does not model still arrive, and the system array keeps its order and cache markers.
    expect(up.body.context_management).toEqual({ edits: [{ type: 'clear_tool_uses_20250919' }] });
    expect(up.body.thinking).toEqual({ type: 'adaptive' });
    expect(up.body.system).toEqual(claudeCodeBody().system);
    expect((up.body.tools as { input_schema: Record<string, unknown> }[])[0]!.input_schema.$schema).toBeDefined();

    const call = h.app.db.get<Record<string, unknown>>("SELECT * FROM llm_calls WHERE workflow = 'gateway'")!;
    expect(call).toMatchObject({ provider: 'anthropic', via: 'direct', model: 'anthropic/claude-sonnet-5.5', input_tokens: 160, cached_tokens: 50, cache_write_tokens: 10, output_tokens: 7, client_key: 'claude-code', key_label: 'anthropic:default', outcome: 'ok' });
    expect(call.ttft_ms).not.toBeNull();
    expect(call.cost_usd as number).toBeGreaterThan(0);
    const req = h.app.db.get<Record<string, unknown>>('SELECT * FROM gateway_requests')!;
    expect(req).toMatchObject({ outcome: 'ok', passthrough: 1, stream: 1, attempts: 1, requested_model: 'claude-sonnet-5-5', routed_model: 'anthropic/claude-sonnet-5.5', mode: 'explicit' });
    // Prompts never reach the database.
    expect(JSON.stringify(h.app.db.all('SELECT * FROM gateway_requests'))).not.toContain('list the files');
  });

  it('relays a request error unchanged and does not retry it elsewhere', async () => {
    anthropic.queue.push('bad_request');
    const r = await post('/v1/messages', claudeCodeBody());
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ type: 'error', error: { type: 'invalid_request_error', message: 'thinking.type: adaptive is not supported' } });
    expect(anthropic.seen).toHaveLength(1);
    expect(openrouter.seen).toHaveLength(0);
  });

  it('falls back to OpenRouter when Anthropic is overloaded, without the client noticing', async () => {
    anthropic.queue.push('overloaded');
    const r = await post('/v1/messages', claudeCodeBody({ stream: false }));
    expect(r.status).toBe(200);
    expect(r.headers.get('x-homepilot-provider')).toBe('openrouter');
    const msg = (await r.json()) as { type: string; content: { type: string; text: string }[]; usage: { input_tokens: number } };
    expect(msg.type).toBe('message');
    expect(msg.content[0]!.text).toBe('Hi from openai');
    // OpenRouter got an OpenAI-style body that keeps Claude's cache markers.
    const up = openrouter.seen[0]!;
    expect(up.body.model).toBe('anthropic/claude-sonnet-5.5');
    expect(up.headers.authorization).toBe('Bearer sk-or-PROVIDER');
    expect(JSON.stringify(up.body.messages)).toContain('cache_control');
    const req = h.app.db.get<Record<string, unknown>>('SELECT * FROM gateway_requests')!;
    expect(req).toMatchObject({ outcome: 'ok', attempts: 2, provider: 'openrouter' });
    const calls = h.app.db.all<{ provider: string; outcome: string; cost_kind: string }>("SELECT provider, outcome, cost_kind FROM llm_calls WHERE workflow = 'gateway' ORDER BY rowid");
    expect(calls.map((c) => `${c.provider}:${c.outcome}`)).toEqual(['anthropic:error', 'openrouter:ok']);
    expect(calls[1]!.cost_kind).toBe('provider_reported');
    expect(h.app.gatewayView().summary.rescued).toBe(1);
  });

  it('retries elsewhere when a stream fails before any content, but reports an error once content was sent', async () => {
    anthropic.queue.push('error_before_content');
    const r1 = await post('/v1/messages', claudeCodeBody());
    const ev1 = await sseEvents(r1);
    expect(r1.headers.get('x-homepilot-provider')).toBe('openrouter');
    expect(ev1.map((e) => e.event)).toContain('message_stop');

    anthropic.queue.push('error_after_content');
    const r2 = await post('/v1/messages', claudeCodeBody());
    const ev2 = await sseEvents(r2);
    expect(ev2[ev2.length - 1]).toMatchObject({ event: 'error', data: { type: 'error', error: { type: 'api_error' } } });
    expect(openrouter.seen).toHaveLength(1);
  });

  it('rests a provider that keeps failing', async () => {
    anthropic.queue.push('overloaded', 'overloaded', 'overloaded');
    for (let i = 0; i < 3; i++) await (await post('/v1/messages', claudeCodeBody({ stream: false }))).json();
    expect(anthropic.seen).toHaveLength(3);
    await (await post('/v1/messages', claudeCodeBody({ stream: false }))).json();
    expect(anthropic.seen).toHaveLength(3); // skipped while resting
    expect(h.app.gatewayView().health[0]).toMatchObject({ provider: 'anthropic', consecutiveFailures: 3 });
  });

  it('serves count_tokens from Anthropic, or estimates it', async () => {
    const r = await post('/v1/messages/count_tokens', { model: 'claude-sonnet-5-5', messages: [{ role: 'user', content: 'hi' }] });
    expect(await r.json()).toEqual({ input_tokens: 4242 });
    const r2 = await post('/v1/messages/count_tokens', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'x'.repeat(400) }] });
    const est = ((await r2.json()) as { input_tokens: number }).input_tokens;
    expect(est).toBeGreaterThanOrEqual(100);
    expect(est).toBeLessThan(110);
  });
});

describe('gateway: translating between formats', () => {
  it('runs a Claude Code tool loop on an OpenAI model and streams it back as Anthropic events', async () => {
    openai.queue.push('tool');
    const body = claudeCodeBody({
      model: 'openai/gpt-6.1-terra',
      messages: [
        { role: 'user', content: 'list the files' },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'sig' }, { type: 'text', text: 'Running ls.' }, { type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'pwd' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: '/home/cole' }, { type: 'text', text: 'now list' }] },
      ],
    });
    const r = await post('/v1/messages', body);
    expect(r.status).toBe(200);
    const events = await sseEvents(r);

    const up = openai.seen[0]!;
    expect(up.headers.authorization).toBe('Bearer sk-oa-PROVIDER');
    expect(up.body.model).toBe('gpt-6.1-terra');
    expect(up.body.max_completion_tokens).toBe(32000);
    expect(up.body.stream_options).toEqual({ include_usage: true });
    const msgs = up.body.messages as Record<string, unknown>[];
    expect(msgs.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(msgs[2]).toMatchObject({ content: 'Running ls.', tool_calls: [{ id: 'toolu_9', type: 'function', function: { name: 'Bash', arguments: '{"command":"pwd"}' } }] });
    expect(msgs[3]).toMatchObject({ tool_call_id: 'toolu_9', content: '/home/cole' });
    const params = ((up.body.tools as Record<string, { parameters: Record<string, unknown> }>[])[0]!.function as { parameters: Record<string, unknown> }).parameters;
    expect(params.$schema).toBeUndefined();
    expect(params.required).toEqual(['command']);

    expect(events.map((e) => e.event)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
    expect(events[1]!.data).toMatchObject({ index: 0, content_block: { type: 'tool_use', id: 'call_abc', name: 'Bash' } });
    const json = events.filter((e) => e.event === 'content_block_delta').map((e) => (e.data as { delta: { partial_json: string } }).delta.partial_json).join('');
    expect(JSON.parse(json)).toEqual({ command: 'ls' });
    expect(events[5]!.data).toMatchObject({ delta: { stop_reason: 'tool_use' }, usage: { input_tokens: 100, cache_read_input_tokens: 20, output_tokens: 9 } });
  });

  it('answers an OpenAI-style client from Claude, streamed and not', async () => {
    const r = await post('/v1/chat/completions', {
      model: 'anthropic/claude-haiku-5.5',
      messages: [
        { role: 'system', content: 'Be brief.' },
        { role: 'user', content: 'Say hello' },
      ],
      max_tokens: 50,
      temperature: 0.2,
    });
    expect(r.status).toBe(200);
    const c = (await r.json()) as { object: string; model: string; choices: { message: { content: string }; finish_reason: string }[]; usage: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } } };
    expect(c.object).toBe('chat.completion');
    expect(c.model).toBe('anthropic/claude-haiku-5.5');
    expect(c.choices[0]).toMatchObject({ message: { content: 'Hello there' }, finish_reason: 'stop' });
    expect(c.usage).toMatchObject({ prompt_tokens: 160, prompt_tokens_details: { cached_tokens: 50 } });
    const up = anthropic.seen[0]!.body;
    expect(up).toMatchObject({ model: 'claude-haiku-5-5', max_tokens: 50, temperature: 0.2, system: [{ type: 'text', text: 'Be brief.' }], messages: [{ role: 'user', content: [{ type: 'text', text: 'Say hello' }] }], stream: true });

    const s = await post('/v1/chat/completions', { model: 'anthropic/claude-haiku-5.5', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Say hello' }] });
    const chunks = await sseEvents(s);
    const text = chunks.flatMap((e) => (typeof e.data === 'object' && e.data && 'choices' in e.data ? (e.data as { choices: { delta: { content?: string } }[] }).choices.map((ch) => ch.delta.content ?? '') : [])).join('');
    expect(text).toBe('Hello there');
    expect(chunks[chunks.length - 1]!.data).toBe('[DONE]');
    expect(chunks[chunks.length - 2]!.data).toMatchObject({ choices: [], usage: { prompt_tokens: 160 } });
  });

  it('passes OpenAI-style requests through to OpenAI, dropping OpenRouter-only fields and the usage chunk nobody asked for', async () => {
    const r = await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', stream: true, provider: { sort: 'price' }, messages: [{ role: 'user', content: 'hi' }] });
    const chunks = await sseEvents(r);
    expect(openai.seen[0]!.body.provider).toBeUndefined();
    expect(openai.seen[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(chunks.some((c) => typeof c.data === 'object' && c.data !== null && Array.isArray((c.data as { choices: unknown[] }).choices) && (c.data as { choices: unknown[] }).choices.length === 0)).toBe(false);
    // ...but the usage still reached the books.
    expect(h.app.db.get<{ input_tokens: number }>("SELECT input_tokens FROM llm_calls WHERE workflow = 'gateway'")!.input_tokens).toBe(120);
  });

  it('gives OpenRouter room to think when an app asks for a tiny answer without reasoning', async () => {
    openai.queue.push('overloaded');
    expect((await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', max_tokens: 20, messages: [{ role: 'user', content: 'pong?' }] })).status).toBe(200);
    expect(openrouter.seen.at(-1)!.body.max_tokens).toBe(1024);
    openai.queue.push('overloaded');
    const asked = { model: 'openai/gpt-6.1-terra', max_tokens: 20, reasoning_effort: 'low', messages: [{ role: 'user', content: 'pong?' }] };
    expect((await post('/v1/chat/completions', asked)).status).toBe(200);
    expect(openrouter.seen.at(-1)!.body.max_tokens).toBe(20);
  });

  it('tries the next model in an OpenRouter-style "models" list', async () => {
    openai.queue.push('overloaded');
    openrouter.queue.push('overloaded');
    const r = await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', models: ['anthropic/claude-haiku-5.5'], messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(200);
    expect(r.headers.get('x-homepilot-model')).toBe('anthropic/claude-haiku-5.5');
  });
});

describe('gateway: routing and limits', () => {
  it('auto routes by skill and difficulty, says why, and keeps a conversation on its model', async () => {
    const body = { ...claudeCodeBody({ model: 'auto', stream: false }) };
    const r = await post('/v1/messages', body, { 'x-claude-code-session-id': 'sess-1' });
    expect(r.status).toBe(200);
    const first = r.headers.get('x-homepilot-model')!;
    expect(h.app.allowlist.isEnabled(first)).toBe(true);
    expect(r.headers.get('x-homepilot-route')).toMatch(/coding/);
    const row = h.app.db.get<{ mode: string; skill: string; baseline_model: string }>('SELECT mode, skill, baseline_model FROM gateway_requests')!;
    expect(row).toMatchObject({ mode: 'auto', skill: 'coding', baseline_model: 'anthropic/claude-sonnet-5.5' });

    // Turn the first pick's rivals off and on again: the conversation still keeps its model.
    const r2 = await post('/v1/messages', body, { 'x-claude-code-session-id': 'sess-1' });
    expect(r2.headers.get('x-homepilot-model')).toBe(first);
    expect(r2.headers.get('x-homepilot-route')).toMatch(/kept/);
  });

  it('respects the model checklist and unknown names', async () => {
    h.app.allowlist.set('openai/gpt-6.1-terra', false, 'test');
    const r = await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] });
    expect(r.status).toBe(403);
    const r2 = await post('/v1/chat/completions', { model: 'made-up/model', messages: [{ role: 'user', content: 'hi' }] });
    expect(r2.status).toBe(404);
    expect(h.app.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM gateway_requests WHERE outcome = 'rejected'")!.n).toBe(2);
  });

  it('enforces per-key rate limits and monthly caps', async () => {
    h.app.gatewayKeys.setLimits('claude-code', { rpmLimit: 1 });
    expect((await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(200);
    const limited = await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] });
    expect(limited.status).toBe(429);
    expect(limited.headers.get('retry-after')).toBeTruthy();
    h.app.gatewayKeys.setLimits('claude-code', { rpmLimit: null, monthlyLimitUsd: 0 });
    expect((await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] })).status).toBe(402);
  });

  it('keeps gateway spend out of HomePilot\'s own budget', async () => {
    await (await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] })).json();
    const t = h.app.telemetry;
    expect(t.monthSpendUsd({ workflow: 'gateway' })).toBeGreaterThan(0);
    expect(t.monthSpendUsd({ excludeWorkflow: 'gateway' })).toBe(0);
    expect(h.app.gatewayKeys.list()[0]!.monthRequests).toBe(1);
  });

  it('reports a dashboard view with spend, savings and provider status', async () => {
    await (await post('/v1/chat/completions', { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] })).json();
    const v = h.app.gatewayView();
    expect(v.summary).toMatchObject({ requests: 1, ok: 1 });
    expect(v.byModel[0]).toMatchObject({ model: 'openai/gpt-6.1-terra', provider: 'openai', requests: 1 });
    expect(v.providers.find((p) => p.name === 'google')).toMatchObject({ keyPresent: false });
    expect(v.providers.find((p) => p.name === 'anthropic')).toMatchObject({ keyPresent: true, secretName: 'ANTHROPIC_API_KEY' });
    expect(JSON.stringify(v)).not.toContain('PROVIDER');
  });
});

describe('gateway: demo mode', () => {
  it('answers with the simulated provider and books the cost as simulated', async () => {
    const d = harness({ app: { keyLookup: { env: {}, keychain: () => undefined }, gateway: { mock: true } } });
    const k = d.app.gatewayKeys.create('demo').key;
    const server = d.app.gateway().createServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const r = await fetch(`${url}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${k}` }, body: JSON.stringify({ model: 'auto', stream: true, messages: [{ role: 'user', content: 'hello there' }] }) });
      const chunks = await sseEvents(r);
      const text = chunks.flatMap((e) => (typeof e.data === 'object' && e.data && 'choices' in e.data ? (e.data as { choices: { delta: { content?: string } }[] }).choices.map((ch) => ch.delta.content ?? '') : [])).join('');
      expect(text).toMatch(/Demo answer/);
      const row = d.app.db.get<{ simulated: number; via: string }>('SELECT simulated, via FROM gateway_requests')!;
      expect(row).toMatchObject({ simulated: 1, via: 'mock' });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      d.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Translator units

describe('translators', () => {
  it('Anthropic to IR to OpenAI keeps tool history in the right order and drops server tools', () => {
    const ir = anthropicRequestToIR({
      model: 'x',
      system: 'sys',
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { path: 'x' } }, { type: 'tool_use', id: 'b', name: 'Read', input: { path: 'y' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text: 'X' }] }, { type: 'tool_result', tool_use_id: 'b', content: 'Y', is_error: true }] },
      ],
      tools: [{ name: 'Read', input_schema: { type: 'object' } }, { type: 'web_search_20250305', name: 'web_search' }],
      tool_choice: { type: 'any', disable_parallel_tool_use: true },
    });
    expect(ir.tools.map((t) => t.name)).toEqual(['Read']);
    const body = irToOpenAIBody(ir, 'm');
    expect((body.messages as { role: string }[]).map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    expect((body.messages as Record<string, unknown>[])[4]).toMatchObject({ tool_call_id: 'b', content: '[error] Y' });
    expect(body.tool_choice).toBe('required');
    expect(body.parallel_tool_calls).toBe(false);
  });

  it('OpenAI to IR to Anthropic merges turns, puts tool results first and only keeps signed thinking', () => {
    const ir = openaiRequestToIR({
      model: 'x',
      messages: [
        { role: 'developer', content: 'dev' },
        { role: 'assistant', content: 'hello first' },
        { role: 'user', content: 'q' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'r1' },
        { role: 'user', content: [{ type: 'text', text: 'more' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
      ],
      reasoning_effort: 'high',
      response_format: { type: 'json_object' },
    });
    const body = irToAnthropicBody(ir, 'claude-x');
    const msgs = body.messages as { role: string; content: { type: string }[] }[];
    expect(msgs[0]!.role).toBe('user'); // a conversation can't start with the assistant
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user']);
    expect(msgs[4]!.content.map((c) => c.type)).toEqual(['tool_result', 'text', 'image']);
    // The pending tool turn has no signed thinking, so thinking is left off for this request.
    expect(body.thinking).toBeUndefined();
    expect(JSON.stringify(body.system)).toContain('JSON');
  });

  it('turns on thinking with a budget that fits under max_tokens', () => {
    const ir = openaiRequestToIR({ model: 'x', max_tokens: 1000, reasoning_effort: 'medium', temperature: 0.5, messages: [{ role: 'user', content: 'think' }] });
    const body = irToAnthropicBody(ir, 'claude-x');
    expect(body.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
    expect(body.max_tokens as number).toBeGreaterThan(8192);
    expect(body.temperature).toBeUndefined();
  });

  it('parses OpenAI streams with reasoning, text and parallel tool calls', () => {
    const p = new OpenAIStreamParser();
    const c = new ResultCollector();
    const feed = (o: unknown): void => {
      for (const ev of p.parse({ data: JSON.stringify(o), raw: '' })) c.push(ev);
    };
    feed({ id: 'g1', model: 'm', choices: [{ delta: { reasoning_content: 'let me think' } }] });
    feed({ choices: [{ delta: { content: 'Doing two things.' } }] });
    feed({ choices: [{ delta: { tool_calls: [{ index: 0, id: 't0', function: { name: 'a', arguments: '{"x"' } }, { index: 1, id: 't1', function: { name: 'b', arguments: '{}' } }] } }] });
    feed({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] } }] });
    feed({ choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, prompt_cache_hit_tokens: 4 } });
    const r = c.result('m');
    expect(r.parts.map((x) => x.type)).toEqual(['thinking', 'text', 'tool_call', 'tool_call']);
    expect(r.parts[2]).toMatchObject({ id: 't0', name: 'a', input: { x: 1 } });
    expect(r.stopReason).toBe('tool_use');
    expect(r.usage).toMatchObject({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 4 });
  });

  it('cleans tool schemas for Gemini without touching property names', () => {
    const s = sanitizeSchema({ $schema: 'x', type: 'object', additionalProperties: false, properties: { default: { type: 'string', default: 'a', format: 'uri' } } }, 'gemini');
    expect(s).toEqual({ type: 'object', properties: { default: { type: 'string' } } });
  });

  it('rejects malformed requests with a clear message', () => {
    expect(() => anthropicRequestToIR({ model: 'x' })).toThrow(/messages/);
    expect(() => openaiRequestToIR({ model: 'x', messages: [{ role: 'wizard', content: 'hi' }] })).toThrow(/role/);
    expect(() => openaiRequestToIR({ model: 'x', n: 2, messages: [{ role: 'user', content: 'hi' }] })).toThrow(/n > 1/);
  });
});

describe('difficulty estimate', () => {
  const ir = (text: string, extra: Record<string, unknown> = {}) => anthropicRequestToIR({ messages: [{ role: 'user', content: text }], ...extra });

  it('reads skill and difficulty from the request', () => {
    expect(estimateRequest(ir('translate "hello" to French'))).toMatchObject({ skill: 'general', difficulty: 1 });
    expect(estimateRequest(ir('Fix this TypeError in my python function'))).toMatchObject({ skill: 'coding' });
    expect(estimateRequest(ir('design the system architecture for a distributed queue and prove it has no race condition'))).toMatchObject({ difficulty: 3 });
    expect(estimateRequest(ir('x'.repeat(500_000))).difficulty).toBe(4);
  });

  it('treats a coding agent turn as level 3, adjusted by the words of the ask, not by its system prompt', () => {
    const agent = (text: string) =>
      ir(`<system-reminder>${'context '.repeat(3000)}</system-reminder>${text}`, {
        system: 'You are a coding agent. '.repeat(4000),
        tools: ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob', 'TodoWrite', 'WebFetch'].map((name) => ({ name, input_schema: { type: 'object' } })),
      });
    expect(estimateRequest(agent('Say hello in five words'))).toMatchObject({ skill: 'coding', difficulty: 2 });
    expect(estimateRequest(agent('add a --verbose flag to the CLI'))).toMatchObject({ skill: 'coding', difficulty: 3 });
    expect(estimateRequest(agent('refactor the storage layer and migrate the schema'))).toMatchObject({ skill: 'coding', difficulty: 4 });
  });

  it('lets hints and Claude Code side requests win', () => {
    expect(estimateRequest(ir('anything'), { difficulty: 5 }).difficulty).toBe(5);
    expect(estimateRequest(ir('refactor everything'), { requestClass: 'auxiliary' }).difficulty).toBe(1);
    expect(claudeTier('claude-haiku-5-5')).toBe(1);
    expect(claudeTier('claude-opus-5-5')).toBe(4);
    expect(claudeTier('gpt-6')).toBeUndefined();
    expect(estimateRequest(ir('hello'), { tierDifficulty: 4 }).difficulty).toBe(4);
  });
});
