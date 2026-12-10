/** One server-sent event: the optional `event:` name and the joined `data:` lines. */
export interface SseMessage {
  event?: string;
  data: string;
  /** The raw text of the event, including the blank line that ends it, for byte-faithful relays. */
  raw: string;
}

/**
 * Splits a server-sent-events byte stream into events. Handles \n and \r\n line ends, events split
 * across chunks, comment lines (": keep-alive") and multi-line data.
 */
export async function* readSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const onAbort = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const m = /\r?\n\r?\n/.exec(buffer);
        if (!m) break;
        const block = buffer.slice(0, m.index);
        const raw = buffer.slice(0, m.index + m[0].length);
        buffer = buffer.slice(m.index + m[0].length);
        const msg = parseBlock(block, raw);
        if (msg) yield msg;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const msg = parseBlock(buffer, buffer.endsWith('\n\n') ? buffer : `${buffer}\n\n`);
      if (msg) yield msg;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

function parseBlock(block: string, raw: string): SseMessage | undefined {
  let event: string | undefined;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  if (event === undefined && data.length === 0) return { data: '', raw };
  return { ...(event !== undefined ? { event } : {}), data: data.join('\n'), raw };
}

export function sseEvent(event: string | undefined, data: unknown): string {
  const body = typeof data === 'string' ? data : JSON.stringify(data);
  return `${event ? `event: ${event}\n` : ''}data: ${body}\n\n`;
}

/** An error event inside an otherwise successful (HTTP 200) stream. */
export class UpstreamStreamError extends Error {
  constructor(
    message: string,
    /** Provider's error type, e.g. "overloaded_error". */
    public readonly kind: string,
  ) {
    super(message);
    this.name = 'UpstreamStreamError';
  }
}
