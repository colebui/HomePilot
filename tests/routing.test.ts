import { afterEach, describe, expect, it } from 'vitest';
import { loadRankings, matchRow, normName, refreshRankings, RankingsSchema, type Rankings } from '../src/routing/rankings.js';
import { buildCatalog } from '../src/routing/catalog.js';
import { runChecks, type JobTest } from '../src/routing/checks.js';
import { fingerprint } from '../src/routing/keys.js';
import { fetchOpenRouterKeyInfo, OpenRouterProvider, type FetchLike } from '../src/models/openrouter.js';
import { harness, type Harness } from './helpers.js';

const RANKINGS_PATH = './rankings/artificialanalysis.json';
const TIERS = { fast: ['deepseek/deepseek-v4.1-flash-1017', 'tencent/hy4-flash'], balanced: ['openai/gpt-6.1-terra', 'google/gemini-4-hydrogen'], premium: ['anthropic/claude-fable-5.2'] };

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

describe('rankings file', () => {
  it('is valid, attributes Artificial Analysis, and every catalog entry finds its benchmark row', () => {
    const { rankings, error } = loadRankings(RANKINGS_PATH);
    expect(error).toBeUndefined();
    expect(rankings.source.attribution).toMatch(/Artificial Analysis/);
    expect(rankings.llm.length).toBeGreaterThan(10);
    expect(rankings.textToImage.length).toBeGreaterThan(10);
    const catalog = buildCatalog(rankings, { tiers: TIERS });
    for (const m of catalog.filter((x) => !x.fromConfig || x.bench.aaName)) {
      expect(m.bench.aaName, `${m.id} has no benchmark row`).not.toBeNull();
    }
  });

  it('a missing file falls back to tier scores instead of crashing', () => {
    const { rankings, error } = loadRankings('./does-not-exist.json');
    expect(error).toMatch(/not found/);
    const catalog = buildCatalog(rankings, { tiers: TIERS });
    expect(catalog.find((m) => m.id === 'anthropic/claude-fable-5.2')?.scores.reasoning).toBe(85);
    expect(catalog.find((m) => m.id === 'tencent/hy4-flash')?.scoreSource.general).toBe('tier_default');
  });

  it('matches names loosely and prefers the best-scoring variant', () => {
    expect(normName('GPT-6.2 Astra (Max)')).toBe('gpt62astramax');
    const rows = [{ name: 'Foo 1 Low', s: 10 }, { name: 'Foo 1 High', s: 30 }, { name: 'Bar', s: 50 }];
    expect(matchRow(rows, undefined, 'Foo 1', (r) => r.s)?.name).toBe('Foo 1 High');
    expect(matchRow(rows, 'bar', 'x', (r) => r.s)?.name).toBe('Bar');
  });
});

describe('catalog scores', () => {
  const { rankings } = loadRankings(RANKINGS_PATH);
  const catalog = buildCatalog(rankings, { tiers: TIERS });
  const get = (id: string) => catalog.find((m) => m.id === id)!;

  it('normalises to the best model = 100 and uses coding-agent results for coding when they exist', () => {
    expect(get('anthropic/claude-fable-5.2').scores.reasoning).toBe(100);
    expect(get('anthropic/claude-fable-5.2').scoreSource.coding).toBe('aa_coding_agent');
    expect(get('google/gemini-4-hydrogen').scoreSource.coding).toBe('estimated');
    expect(get('google/gemini-4-carbon').scores.coding).toBeGreaterThan(get('google/gemini-4-carbon').scores.reasoning! - 5);
  });

  it('scores image models from the text-to-image arena and prices them per image', () => {
    const img = get('google/gemini-nano-banana-3');
    expect(img.kind).toBe('image');
    expect(img.scores.image).toBeGreaterThan(80);
    expect(img.scores.general).toBeNull();
    expect(img.price.perImageUsd).toBeCloseTo(0.0336);
  });

  it('uses the live price book over the file when it has the model', () => {
    const c = buildCatalog(rankings, { tiers: TIERS, livePrice: (id) => (id === 'openai/gpt-6.1-terra' ? { inputPerMTok: 2, outputPerMTok: 6 } : undefined) });
    expect(c.find((m) => m.id === 'openai/gpt-6.1-terra')!.blendedPerMTok).toBe(3);
  });
});

describe('selector', () => {
  it('picks the cheapest enabled model good enough for the difficulty, with stronger ones to escalate to', () => {
    h = harness();
    const easy = h.app.selector.select({ skill: 'general', difficulty: 2 })!;
    const hard = h.app.selector.select({ skill: 'reasoning', difficulty: 5 })!;
    expect(easy.primary).toBe('tencent/hy4-flash');
    expect(hard.primary).toBe('anthropic/claude-fable-5.2');
    expect(easy.ladder[0]).toBe(easy.primary);
    // ladder climbs in strength
    const score = (id: string) => easy.candidates.find((c) => c.id === id)!.effectiveScore;
    for (let i = 1; i < easy.ladder.length; i++) expect(score(easy.ladder[i]!)).toBeGreaterThan(score(easy.ladder[i - 1]!));
    expect(hard.belowTarget).toBe(false);
  });

  it('never picks a disabled model, and says when nothing enabled is strong enough', () => {
    h = harness();
    h.app.setModelEnabled('anthropic/claude-fable-5.2', false, 'test');
    const sel = h.app.selector.select({ skill: 'reasoning', difficulty: 5 })!;
    expect(sel.ladder).not.toContain('anthropic/claude-fable-5.2');
    expect(sel.belowTarget).toBe(true);
    expect(sel.primary).toBe('google/gemini-4-hydrogen');
    expect(sel.reason).toMatch(/no enabled model reaches it/);
  });

  it('enabling a stronger, cheaper model changes the pick', () => {
    h = harness();
    expect(h.app.selector.select({ skill: 'reasoning', difficulty: 5 })!.primary).toBe('anthropic/claude-fable-5.2');
    h.app.setModelEnabled('google/gemini-4-neon', true, 'test');
    expect(h.app.selector.select({ skill: 'reasoning', difficulty: 5 })!.primary).toBe('google/gemini-4-neon');
  });

  it('returns nothing for a skill no enabled model has', () => {
    h = harness();
    h.app.setModelEnabled('google/gemini-nano-banana-3', false, 'test');
    expect(h.app.selector.select({ skill: 'image', difficulty: 2 })).toBeUndefined();
  });
});

describe('learning from failed tests', () => {
  const fail = (h: Harness, model: string, skill: 'coding', difficulty: 4, attempt = 1, outcome: 'tests_failed' | 'passed' = 'tests_failed') =>
    h.app.outcomes.record({ runId: 'r', jobId: 'j', attempt, model, skill, difficulty, outcome, testsTotal: 2, testsPassed: outcome === 'passed' ? 2 : 1, failedTests: [], latencyMs: 10, simulated: true });

  it('a model that keeps failing a skill is passed over for it', () => {
    h = harness();
    expect(h.app.selector.select({ skill: 'coding', difficulty: 4 })!.primary).toBe('google/gemini-4-hydrogen');
    for (let i = 0; i < 4; i++) fail(h, 'google/gemini-4-hydrogen', 'coding', 4);
    // 4 samples is below the default minimum of 5: no change yet
    expect(h.app.outcomes.penalty('google/gemini-4-hydrogen', 'coding')).toBe(0);
    fail(h, 'google/gemini-4-hydrogen', 'coding', 4);
    expect(h.app.outcomes.penalty('google/gemini-4-hydrogen', 'coding')).toBe(40);
    const sel = h.app.selector.select({ skill: 'coding', difficulty: 4 })!;
    expect(sel.primary).toBe('anthropic/claude-fable-5.2');
    expect(sel.reason).toMatch(/raised 20/); // first tries at coding/4 also failed, so the bar went up
  });

  it('recovers once recent attempts pass again (sliding window)', () => {
    h = harness({ env: { HOMEPILOT_ESCALATION_WINDOW: '5' } });
    for (let i = 0; i < 5; i++) fail(h, 'google/gemini-4-hydrogen', 'coding', 4);
    expect(h.app.outcomes.penalty('google/gemini-4-hydrogen', 'coding')).toBeGreaterThan(0);
    for (let i = 0; i < 5; i++) fail(h, 'google/gemini-4-hydrogen', 'coding', 4, 1, 'passed');
    expect(h.app.outcomes.penalty('google/gemini-4-hydrogen', 'coding')).toBe(0);
    expect(h.app.outcomes.bump('coding', 4).points).toBe(0);
  });
});

describe('job checks', () => {
  const run = (tests: JobTest[], out: string, images: string[] = []) => runChecks(tests, out, { images });

  it('runs every code check', async () => {
    const r = await run(
      [
        { kind: 'contains', value: 'Austin' },
        { kind: 'not_contains', value: 'sorry' },
        { kind: 'regex', pattern: '\\$\\d+' },
        { kind: 'min_length', chars: 10 },
        { kind: 'max_length', chars: 100 },
      ],
      'Fly to austin for $120.',
    );
    expect(r.map((x) => x.passed)).toEqual([true, true, true, true, true]);
    const bad = await run([{ kind: 'contains', value: 'Austin', caseSensitive: true }, { kind: 'regex', pattern: '(' }, { kind: 'max_length', chars: 3 }], 'austin');
    expect(bad.map((x) => x.passed)).toEqual([false, false, false]);
    expect(bad[1]!.detail).toMatch(/invalid pattern/);
  });

  it('checks JSON keys and images', async () => {
    expect((await run([{ kind: 'json', requiredKeys: ['a', 'b'] }], '```json\n{"a":1,"b":2}\n```'))[0]!.passed).toBe(true);
    expect((await run([{ kind: 'json', requiredKeys: ['a', 'c'] }], '{"a":1}'))[0]!.passed).toBe(false);
    expect((await run([{ kind: 'has_image' }], 'here', ['data:image/png;base64,AA']))[0]!.passed).toBe(true);
    expect((await run([{ kind: 'has_image' }], 'here'))[0]!.passed).toBe(false);
  });

  it('asks the reviewer once per job, and an unavailable reviewer does not fail the job', async () => {
    let calls = 0;
    const judge = async () => {
      calls++;
      return { pass: false, reason: 'too vague' };
    };
    const r = await runChecks([{ kind: 'judge', criterion: 'is specific' }, { kind: 'judge', criterion: 'is kind' }], 'x', { images: [], judge });
    expect(calls).toBe(1);
    expect(r.map((x) => x.passed)).toEqual([false, true]);
    const r2 = await runChecks([{ kind: 'judge', criterion: 'is specific' }], 'x', { images: [], judge: async () => undefined });
    expect(r2[0]!.passed).toBe(true);
  });
});

describe('API keys', () => {
  it('reports where each key is, by fingerprint only, with spend per key and an optional cap', async () => {
    h = harness();
    const status = h.app.keys.status();
    expect(status.map((k) => k.label)).toEqual(['openrouter:default', 'anthropic:default', 'openai:default', 'google:default', 'deepseek:default', 'artificialanalysis:default']);
    expect(JSON.stringify(status)).not.toMatch(/sk-or/);
    expect(fingerprint('sk-or-v1-abc')).toHaveLength(8);
    h.app.keys.setLimit('openrouter:default', 5);
    expect(h.app.keys.status()[0]!.monthlyLimitUsd).toBe(5);
    expect(() => h!.app.keys.setLimit('nope', 1)).toThrow(/unknown key/);
  });

  it('a per-key cap blocks further calls on that key', async () => {
    const recorded: unknown[] = [];
    const provider = {
      name: 'fake',
      via: 'openrouter' as const,
      keyLabel: 'openrouter:default',
      async complete() {
        recorded.push(1);
        return { text: '{"intent":"list"}', model: 'm', usage: { inputTokens: 10, outputTokens: 10, cachedTokens: 0 }, reportedCostUsd: 1 };
      },
    };
    h = harness({ app: { provider } });
    h.app.keys.setLimit('openrouter:default', 1.5);
    const r1 = await h.app.router.complete({ models: ['m'], workflow: 'w', feature: 'f', correlationId: 'c1', prompt: 'x' });
    const r2 = await h.app.router.complete({ models: ['m'], workflow: 'w', feature: 'f', correlationId: 'c2', prompt: 'x' });
    const r3 = await h.app.router.complete({ models: ['m'], workflow: 'w', feature: 'f', correlationId: 'c3', prompt: 'x' });
    expect([r1.ok, r2.ok, r3.ok]).toEqual([true, true, false]);
    expect(recorded).toHaveLength(2);
    expect(h.app.keys.status()[0]!.monthSpendUsd).toBe(2);
  });

  it('reads key usage and limit from OpenRouter, sending the key only as a header', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetch: FetchLike = async (url, init) => {
      seen = { url, init };
      return new Response(JSON.stringify({ data: { label: 'sk-or-...', usage: 3.2, limit: 20, limit_remaining: 16.8, is_free_tier: false } }), { status: 200 });
    };
    const info = await fetchOpenRouterKeyInfo({ apiKey: 'sk-or-v1-TEST', fetch });
    expect(info).toEqual({ usageUsd: 3.2, limitUsd: 20, limitRemainingUsd: 16.8, isFreeTier: false });
    expect(seen!.url).toBe('https://openrouter.ai/api/v1/key');
    expect((seen!.init!.headers as Record<string, string>).Authorization).toBe('Bearer sk-or-v1-TEST');
  });
});

describe('time to first token', () => {
  const sse = (chunks: string[]): Response => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
        c.close();
      },
    });
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  it('streams, measures TTFT, and still reads usage and cost from the last chunk', async () => {
    const fetch: FetchLike = async () =>
      sse([
        ': OPENROUTER PROCESSING\n\n',
        'data: {"id":"gen-9","model":"m/x","provider":"Fireworks","choices":[{"delta":{"content":"Hel"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n',
        '\ndata: {"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":2,"cost":0.0004,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
        'data: [DONE]\n\n',
      ]);
    const p = new OpenRouterProvider({ apiKey: 'k', fetch });
    const res = await p.complete({ model: 'm/x', prompt: 'hi', maxOutputTokens: 10, stream: true });
    expect(res.text).toBe('Hello');
    expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 2, cachedTokens: 4 });
    expect(res.reportedCostUsd).toBe(0.0004);
    expect(res.timing?.ttftMs).toBeGreaterThanOrEqual(0);
    expect(res).toMatchObject({ generationId: 'gen-9', upstreamProvider: 'Fireworks', finishReason: 'stop' });
  });

  it('turns a mid-stream error into a retryable provider error', async () => {
    const fetch: FetchLike = async () => sse(['data: {"error":{"message":"overloaded","code":502}}\n\n']);
    await expect(new OpenRouterProvider({ apiKey: 'k', fetch }).complete({ model: 'm', prompt: 'hi', maxOutputTokens: 5, stream: true })).rejects.toMatchObject({ category: 'server', retryable: true });
  });

  it('reads generated images from a non-streamed answer', async () => {
    const fetch: FetchLike = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok', images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] } }] }), { status: 200 });
    const res = await new OpenRouterProvider({ apiKey: 'k', fetch }).complete({ model: 'img', prompt: 'cat', maxOutputTokens: 5, stream: true, modalities: ['image', 'text'] });
    expect(res.images).toEqual(['data:image/png;base64,AA']);
  });

  it('stores TTFT and output speed for each call', () => {
    h = harness();
    h.app.telemetry.recordLlmCall({
      correlationId: 'c', workflow: 'agent', feature: 'agent.job.general', taskClass: 'fast', provider: 'openrouter', via: 'openrouter',
      model: 'm', usage: { inputTokens: 100, outputTokens: 200, cachedTokens: 0 }, latencyMs: 2500, ttftMs: 500, timedOut: false, attempt: 1,
      isFallback: false, outcome: 'ok', reportedCostUsd: 0.01, skill: 'general', difficulty: 2, keyLabel: 'openrouter:default',
    });
    const row = h.app.db.get<Record<string, unknown>>('SELECT ttft_ms, output_tps, skill, difficulty, key_label FROM llm_calls');
    expect(row).toEqual({ ttft_ms: 500, output_tps: 100, skill: 'general', difficulty: 2, key_label: 'openrouter:default' });
    expect(h.app.modelMetrics().m).toMatchObject({ calls: 1, p50TtftMs: 500, avgOutputTps: 100, costUsd: 0.01 });
  });
});

describe('rankings refresh (fake Artificial Analysis API)', () => {
  const { rankings: seed } = loadRankings(RANKINGS_PATH);

  function api(opts: { codingStatus?: number }) {
    const seen: string[] = [];
    const fetch: FetchLike = async (url, init) => {
      seen.push(url);
      expect((init?.headers as Record<string, string>)['x-api-key']).toBe('aa-test');
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
      if (url.includes('/language/models/free')) {
        const page = Number(new URL(url).searchParams.get('page'));
        if (page === 1)
          return json({
            tier: 'free',
            data: [
              { id: '1', name: 'Claude Fable 5.2', slug: 'fable', model_creator: { name: 'Anthropic' }, evaluations: { artificial_analysis_intelligence_index: 66 }, pricing: { price_1m_input_tokens: 8, price_1m_output_tokens: 40 }, performance: null, performance_v3: { mean_output_tokens_per_second: 70, mean_time_to_first_token_seconds: 1.2, mean_time_to_first_answer_token_seconds: 9 } },
              { name: 42 }, // malformed: skipped, not fatal
            ],
            pagination: { page: 1, has_more: true },
          });
        return json({ tier: 'free', data: [{ name: 'Tencent Hy4 Flash', evaluations: { artificial_analysis_intelligence_index: 25 }, performance: { median_output_tokens_per_second: 200, median_time_to_first_token_seconds: 0.3 } }], pagination: { has_more: false } });
      }
      if (url.includes('/language/agents/coding')) {
        if (opts.codingStatus) return json({ error: 'tier' }, opts.codingStatus);
        return json({ data: [{ agent: { name: 'Claude Code' }, model: { name: 'Claude Fable 5.2', effort: 'max' }, coding_agent_index: 60, cost_per_task: 14, time_per_task_seconds: 3000 }] });
      }
      if (url.includes('/media/text-to-image/models/free')) return json({ tier: 'free', data: [{ name: 'Nano Banana 3', elo: 1220, ci_95: '±12' }, { name: 'Brand New Image', elo: 1300, ci_95: [1290, 1310] }] });
      return json({}, 404);
    };
    return { fetch, seen };
  }

  it('replaces benchmark rows, keeps the catalog and image prices, and follows pages', async () => {
    const { fetch, seen } = api({});
    const r = await refreshRankings({ apiKey: 'aa-test', previous: seed, nowIso: '2026-12-11T00:00:00.000Z', fetch });
    expect(seen.filter((u) => u.includes('/language/models/free'))).toHaveLength(2);
    expect(r.llm).toBe(2);
    expect(r.codingAgents).toBe(1);
    const out: Rankings = RankingsSchema.parse(r.rankings);
    expect(out.source.method).toBe('api');
    expect(out.catalog).toEqual(seed.catalog);
    expect(out.llm[0]).toMatchObject({ name: 'Claude Fable 5.2', intelligenceIndex: 66, ttftS: 1.2, outputTps: 70, firstAnswerTokenS: 9 });
    expect(out.llm[1]).toMatchObject({ outputTps: 200, ttftS: 0.3 });
    expect(out.textToImage[0]).toMatchObject({ name: 'Brand New Image', rank: 1, ci95: 10 });
    expect(out.textToImage.find((x) => x.name === 'Nano Banana 3')).toMatchObject({ pricePer1kImagesUsd: 33.6, ci95: 12 });
    // The refreshed file still routes: Fable matched by label prefix
    const cat = buildCatalog(out, { tiers: TIERS });
    expect(cat.find((m) => m.id === 'anthropic/claude-fable-5.2')!.bench.intelligenceIndex).toBe(66);
    expect(cat.find((m) => m.id === 'anthropic/claude-fable-5.2')!.bench.codingAgentIndex).toBe(60);
  });

  it('keeps the old coding-agent rows when the key is free tier (403)', async () => {
    const { fetch } = api({ codingStatus: 403 });
    const r = await refreshRankings({ apiKey: 'aa-test', previous: seed, nowIso: '2026-12-11T00:00:00.000Z', fetch });
    expect(r.codingAgents).toBe('kept (needs a Pro key)');
    expect(r.rankings.codingAgents).toEqual(seed.codingAgents);
    expect(r.rankings.source.notes.join(' ')).toMatch(/Pro key/);
  });

  it('fails loudly on a bad key', async () => {
    const fetch: FetchLike = async () => new Response('{}', { status: 401 });
    await expect(refreshRankings({ apiKey: 'aa-test', previous: seed, nowIso: 'x', fetch })).rejects.toThrow(/401/);
  });
});
