import type { FetchLike } from '../models/openrouter.js';

/**
 * A stand-in for a real provider, for demo mode and tests: it answers OpenAI-style chat requests
 * with a short simulated reply, streamed word by word, with plausible token counts. Nothing leaves
 * the machine and nothing is billed.
 */
export function mockUpstreamFetch(opts: { delayMs?: number } = {}): FetchLike {
  const delay = opts.delayMs ?? 15;
  return async (_url, init) => {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    } catch {
      return new Response(JSON.stringify({ error: { message: 'bad json' } }), { status: 400 });
    }
    const model = typeof body.model === 'string' ? body.model : 'mock';
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const promptChars = JSON.stringify(messages).length + JSON.stringify(body.tools ?? []).length;
    const last = [...messages].reverse().find((m) => typeof m === 'object' && m !== null && (m as { role?: string }).role === 'user') as { content?: unknown } | undefined;
    const lastText = typeof last?.content === 'string' ? last.content : Array.isArray(last?.content) ? JSON.stringify(last.content) : '';
    const reply = `(Demo answer from ${model}. In live mode the real model answers here.) You asked: "${lastText.slice(0, 80)}${lastText.length > 80 ? '...' : ''}"`;
    const words = reply.split(/(?<= )/);
    const usage = { prompt_tokens: Math.ceil(promptChars / 4), completion_tokens: words.length * 2, total_tokens: Math.ceil(promptChars / 4) + words.length * 2 };
    const id = `gen-mock-${Math.abs(hashCode(reply)).toString(36)}`;

    if (body.stream !== true) {
      return Response.json({
        id,
        object: 'chat.completion',
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
        usage,
      });
    }

    const enc = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (o: unknown): void => controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`));
        const chunk = (delta: unknown, finish: string | null = null): unknown => ({ id, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] });
        await sleep(delay * 4);
        send(chunk({ role: 'assistant', content: '' }));
        for (const w of words) {
          send(chunk({ content: w }));
          if (delay) await sleep(delay);
        }
        send(chunk({}, 'stop'));
        send({ id, object: 'chat.completion.chunk', model, choices: [], usage });
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function hashCode(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}
