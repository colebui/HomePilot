import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../src/api/server.js';
import type { MockReply } from '../src/models/mock.js';
import type { ModelRequest } from '../src/models/types.js';
import { installDemoAgent } from '../src/routing/demo-provider.js';
import { JOB_MARKER, JUDGE_MARKER, normalizePlan, PLANNER_MARKER } from '../src/routing/orchestrator.js';
import { harness, type Harness } from './helpers.js';

let h: Harness | undefined;
afterEach(() => {
  h?.cleanup();
  h = undefined;
});

const jobId = (req: ModelRequest): string => /^YOUR JOB \(([^)]+)\)/m.exec(req.prompt)?.[1] ?? '?';

/** Script the mock: a fixed plan, and per-job answers that can depend on the model. */
function script(h: Harness, plan: object, answer: (job: string, req: ModelRequest) => MockReply | string) {
  const prompts: ModelRequest[] = [];
  h.provider.setDefault((req) => {
    prompts.push(req);
    if (req.system?.startsWith(PLANNER_MARKER)) return { text: JSON.stringify(plan), outputTokens: 200 };
    if (req.system?.startsWith(JUDGE_MARKER)) return { text: '{"pass":true,"reason":"fine"}' };
    if (req.system?.startsWith(JOB_MARKER)) {
      const a = answer(jobId(req), req);
      return typeof a === 'string' ? { text: a, ttftMs: 300, totalMs: 900 } : a;
    }
    return { text: '{"intent":"unknown"}' };
  });
  return prompts;
}

const TRIP_PLAN = {
  summary: 'Plan a weekend trip',
  final: 'synthesize',
  jobs: [
    { id: 'flights', title: 'Find flights', skill: 'reasoning', difficulty: 3, instructions: 'Find flights', dependsOn: [], tests: [{ kind: 'contains', value: 'flight' }] },
    { id: 'hotels', title: 'Find hotels', skill: 'general', difficulty: 2, instructions: 'Find hotels', dependsOn: [], tests: [{ kind: 'contains', value: 'hotel' }] },
    { id: 'itinerary', title: 'Write the itinerary', skill: 'general', difficulty: 2, instructions: 'Combine', dependsOn: ['flights', 'hotels'], tests: [{ kind: 'min_length', chars: 10 }] },
  ],
};

describe('orchestrator', () => {
  it('plans, runs independent jobs side by side, shares results and notes, and puts the answer together', async () => {
    h = harness();
    const prompts = script(h, TRIP_PLAN, (job) =>
      job === 'flights' ? 'flight AA12 at 9am\nNOTE: the owner prefers mornings' : job === 'hotels' ? 'hotel Ella, $140' : job === 'itinerary' ? 'Day 1: fly, check in. Day 2: explore.' : 'Final: fly AA12 at 9am, stay at hotel Ella, then explore.',
    );
    const r = await h.app.runAgent('plan a weekend in Austin', 'test');

    expect(r.status).toBe('succeeded');
    expect(r.plannedBy).toBe('model');
    expect(r.jobs).toBe(4); // three planned + the synthesis step
    expect(r.result).toBe('Final: fly AA12 at 9am, stay at hotel Ella, then explore.');

    const itinerary = prompts.find((p) => jobId(p) === 'itinerary')!;
    expect(itinerary.prompt).toContain('flight AA12 at 9am'); // dependency output is shared
    expect(itinerary.prompt).toContain('hotel Ella');
    expect(itinerary.prompt).toContain('- the owner prefers mornings'); // notes are shared
    expect(itinerary.prompt).toContain('ACCEPTANCE TESTS');
    expect(prompts.find((p) => jobId(p) === 'flights')!.stream).toBe(true);

    // each job ran on the model the selector chose for its skill and difficulty
    const d = h.app.orchestrator.detail(r.id)!;
    const byJob = Object.fromEntries(d.jobs.map((j) => [j.jobId, j]));
    expect(byJob.flights!.model).toBe(h.app.selector.select({ skill: 'reasoning', difficulty: 3 })!.primary);
    expect(byJob.hotels!.model).toBe('tencent/hy4-flash');
    expect(d.attempts.every((a) => a.ttftMs === 300)).toBe(true);

    // telemetry: every call is under the run's workflow, with skill and TTFT
    const calls = h.app.db.all<{ feature: string; skill: string; ttft_ms: number | null }>('SELECT feature, skill, ttft_ms FROM llm_calls WHERE correlation_id = ?', r.correlationId);
    expect(calls.map((c) => c.feature).sort()).toEqual(['agent.job.general', 'agent.job.general', 'agent.job.general', 'agent.job.reasoning', 'agent.plan'].sort());
    expect(r.simulated).toBe(true);
  });

  it('escalates to a stronger model when a job fails its tests, and passes the failures back', async () => {
    h = harness();
    const prompts = script(
      h,
      { summary: 's', final: 'last', jobs: [{ id: 'code', title: 'Code', skill: 'coding', difficulty: 4, instructions: 'write code', dependsOn: [], tests: [{ kind: 'contains', value: 'def ' }] }] },
      (_job, req) => (req.model === 'google/gemini-4-hydrogen' ? 'I think you should use a loop.' : 'def rename(): pass'),
    );
    const r = await h.app.runAgent('write a rename script', 'test');
    expect(r.status).toBe('succeeded');
    expect(r.escalations).toBe(1);
    const d = h.app.orchestrator.detail(r.id)!;
    expect(d.attempts.map((a) => [a.model, a.outcome])).toEqual([
      ['google/gemini-4-hydrogen', 'tests_failed'],
      ['anthropic/claude-fable-5.2', 'passed'],
    ]);
    const retry = prompts.filter((p) => jobId(p) === 'code')[1]!;
    expect(retry.prompt).toMatch(/PREVIOUS ATTEMPT FAILED[\s\S]*must contain "def "/);
  });

  it('gives up after the top model fails twice, and reports failure honestly', async () => {
    h = harness();
    script(h, { summary: 's', jobs: [{ id: 'x', title: 'X', skill: 'reasoning', difficulty: 5, instructions: 'x', tests: [{ kind: 'contains', value: 'impossible' }] }] }, () => 'nope');
    const r = await h.app.runAgent('do x', 'test');
    expect(r.status).toBe('failed');
    expect(r.result).toBeNull();
    const d = h.app.orchestrator.detail(r.id)!;
    expect(d.attempts.map((a) => a.model)).toEqual(['anthropic/claude-fable-5.2', 'anthropic/claude-fable-5.2']);
  });

  it('skips jobs whose inputs failed, and returns the parts that worked', async () => {
    h = harness();
    script(h, TRIP_PLAN, (job) => (job === 'flights' ? 'no idea' : job === 'hotels' ? 'hotel Ella' : 'unused'));
    const r = await h.app.runAgent('plan a weekend', 'test');
    expect(r.status).toBe('partial');
    const d = h.app.orchestrator.detail(r.id)!;
    expect(Object.fromEntries(d.jobs.map((j) => [j.jobId, j.status]))).toEqual({ flights: 'failed', hotels: 'passed', itinerary: 'skipped' });
    expect(r.result).toBe('hotel Ella');
  });

  it('falls back to a single job when the planner answers nonsense', async () => {
    h = harness();
    h.provider.setDefault((req) => (req.system?.startsWith(PLANNER_MARKER) ? { text: 'not json' } : { text: 'Here is a full answer to your question.' }));
    const r = await h.app.runAgent('what is a good name for a cat?', 'test');
    expect(r.plannedBy).toBe('fallback');
    expect(r.status).toBe('succeeded');
    expect(r.result).toBe('Here is a full answer to your question.');
  });

  it('stops at the per-run spending cap', async () => {
    h = harness({ env: { HOMEPILOT_AGENT_MAX_RUN_USD: '0.0000001' } });
    script(h, TRIP_PLAN, () => 'flight hotel words');
    const r = await h.app.runAgent('plan', 'test');
    expect(r.status).toBe('budget');
    const d = h.app.orchestrator.detail(r.id)!;
    expect(d.jobs.every((j) => j.status === 'budget')).toBe(true);
    expect(d.attempts).toHaveLength(0);
  });

  it('makes images on an image model and keeps them in memory only', async () => {
    h = harness();
    script(h, { summary: 's', jobs: [{ id: 'pic', title: 'Poster', skill: 'image', difficulty: 3, instructions: 'a poster', tests: [] }] }, (_j, req) => ({
      text: 'here',
      images: req.modalities?.includes('image') ? ['data:image/png;base64,AA'] : [],
    }));
    const r = await h.app.runAgent('make a poster', 'test');
    expect(r.status).toBe('succeeded');
    expect(r.images).toBe(1);
    expect(h.app.imagesFor(r.id)).toEqual(['data:image/png;base64,AA']);
    expect(h.app.orchestrator.detail(r.id)!.jobs[0]!.model).toBe('google/gemini-nano-banana-3');
    expect(JSON.stringify(h.app.db.all('SELECT * FROM agent_runs'))).not.toContain('base64');
  });
});

describe('plan normalisation', () => {
  it('drops forward or unknown dependencies and invalid tests, adds the must-exist checks, and caps jobs', () => {
    const p = normalizePlan(
      {
        summary: 's',
        final: 'last',
        jobs: [
          { id: 'A b', title: 'a', skill: 'general', difficulty: 9, instructions: 'x', dependsOn: ['c', 'ghost'], tests: [{ kind: 'bogus' }, { kind: 'contains', value: 'ok' }] },
          { id: 'c', title: 'c', skill: 'image', difficulty: 0.2, instructions: 'x', dependsOn: ['a_b'], tests: [] },
          { id: 'c', title: 'dup', skill: 'general', difficulty: 2, instructions: 'x', dependsOn: [], tests: [] },
          { id: 'd', title: 'over the cap', skill: 'general', difficulty: 2, instructions: 'x', dependsOn: [], tests: [] },
        ],
      },
      3,
    );
    expect(p.jobs.map((j) => j.id)).toEqual(['a_b', 'c', 'c_3']);
    expect(p.jobs[0]!.dependsOn).toEqual([]);
    expect(p.jobs[1]!.dependsOn).toEqual(['a_b']);
    expect(p.jobs[0]!.difficulty).toBe(5);
    expect(p.jobs[1]!.difficulty).toBe(1);
    expect(p.droppedTests).toBe(1);
    expect(p.jobs[0]!.tests[0]).toEqual({ kind: 'min_length', chars: 1 });
    expect(p.jobs[1]!.tests).toEqual([{ kind: 'has_image' }]);
  });
});

describe('agent by text', () => {
  it('"agent ..." runs the orchestrator and replies with the answer and a short trace', async () => {
    h = harness();
    installDemoAgent(h.provider, () => h!.app.catalog());
    const reply = await h.say('agent compare two options for a weekend trip');
    expect(reply).toMatch(/simulated/);
    expect(reply).toMatch(/\(\d+ jobs?.*\$\d+\.\d\d simulated/);
    expect(h.app.orchestrator.list()).toHaveLength(1);
  });

  it('can be turned off', async () => {
    h = harness({ env: { HOMEPILOT_AGENT_ENABLED: 'false' } });
    await h.say('agent do something');
    expect(h.app.orchestrator.list()).toHaveLength(0);
  });
});

describe('auto routing mode', () => {
  it('replaces the fixed tiers with the selector over enabled models, and follows the checklist', () => {
    h = harness({ env: { HOMEPILOT_ROUTING_MODE: 'auto' } });
    expect(h.app.router.policy.fast.models[0]).toBe('tencent/hy4-flash');
    expect(h.app.router.policy.premium.models[0]).toBe('anthropic/claude-fable-5.2');
    h.app.setModelEnabled('google/gemini-4-neon', true, 'test');
    expect(h.app.router.policy.premium.models[0]).toBe('google/gemini-4-neon');
  });

  it('tiers mode (the default) leaves the configured lists alone', () => {
    h = harness();
    expect(h.app.router.policy.fast.models).toEqual(['deepseek/deepseek-v4.1-flash-1017', 'tencent/hy4-flash']);
  });
});

describe('routing and agent API', () => {
  const TOKEN = 'test-token-0123456789abcdef';
  let server: Server;
  let base: string;
  const auth = { Authorization: `Bearer ${TOKEN}` };
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  async function start(): Promise<void> {
    h = harness();
    installDemoAgent(h.provider, () => h!.app.catalog());
    const probe = createApiServer(h.app, { token: TOKEN, port: 0 });
    await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((r) => probe.close(() => r()));
    server = createApiServer(h.app, { token: TOKEN, port });
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    base = `http://127.0.0.1:${port}`;
  }
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server.close(() => r()));
  });

  it('lists models with rankings attribution, and toggles the checklist', async () => {
    await start();
    expect((await fetch(`${base}/api/routing/models`)).status).toBe(401);
    const view = (await (await fetch(`${base}/api/routing/models`, { headers: auth })).json()) as { rankings: { attribution: string }; models: { id: string; enabled: boolean }[] };
    expect(view.rankings.attribution).toMatch(/Artificial Analysis/);
    expect(view.models.find((m) => m.id === 'google/gemini-4-neon')!.enabled).toBe(false);
    expect((await post('/api/routing/models', { id: 'google/gemini-4-neon', enabled: true })).status).toBe(200);
    expect((await post('/api/routing/models', { id: 'evil/model', enabled: true })).status).toBe(404);
    expect((await post('/api/routing/models', { id: 'google/gemini-4-neon' })).status).toBe(400);
    expect(h!.app.allowlist.isEnabled('google/gemini-4-neon')).toBe(true);
    const pick = (await (await fetch(`${base}/api/routing/select?skill=reasoning&difficulty=5`, { headers: auth })).json()) as { primary: string };
    expect(pick.primary).toBe('google/gemini-4-neon');
    expect((await fetch(`${base}/api/routing/select?skill=nope&difficulty=5`, { headers: auth })).status).toBe(400);
  });

  it('starts a run in the background and serves its detail', async () => {
    await start();
    const started = (await (await post('/api/agent/run', { text: 'make a logo image' })).json()) as { id: string; status: string };
    expect(started.status).toBe('running');
    let detail: { run: { status: string }; jobs: unknown[]; calls: unknown[]; images: string[] } | undefined;
    for (let i = 0; i < 50; i++) {
      detail = (await (await fetch(`${base}/api/agent/run?id=${started.id}`, { headers: auth })).json()) as typeof detail;
      if (detail!.run.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(detail!.run.status).not.toBe('running');
    expect(detail!.jobs.length).toBeGreaterThan(0);
    expect(detail!.calls.length).toBeGreaterThan(0);
    const runs = (await (await fetch(`${base}/api/agent/runs`, { headers: auth })).json()) as { id: string }[];
    expect(runs[0]!.id).toBe(started.id);
    expect((await post('/api/agent/run', { text: '' })).status).toBe(400);
    expect((await fetch(`${base}/api/agent/run?id=nope`, { headers: auth })).status).toBe(404);
  });

  it('shows keys without secrets and sets a cap', async () => {
    await start();
    const keys = (await (await fetch(`${base}/api/keys`, { headers: auth })).json()) as { label: string; monthlyLimitUsd: number | null }[];
    expect(keys.map((k) => k.label)).toContain('openrouter:default');
    expect((await post('/api/keys/limit', { label: 'openrouter:default', monthlyLimitUsd: 10 })).status).toBe(200);
    expect((await post('/api/keys/limit', { label: 'openrouter:default', monthlyLimitUsd: -1 })).status).toBe(400);
    expect((await post('/api/keys/limit', { label: 'nope', monthlyLimitUsd: 1 })).status).toBe(404);
    expect(h!.app.keys.limitFor('openrouter:default')).toBe(10);
  });
});
