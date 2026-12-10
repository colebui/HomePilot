import { z } from 'zod';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { EventLog } from '../domain/events.js';
import { newId } from '../ids.js';
import type { ModelRouter } from '../models/router.js';
import type { Telemetry } from '../telemetry/usage.js';
import { describeTest, JobTestSchema, JudgeVerdictSchema, runChecks, type JobTest, type TestResult } from './checks.js';
import type { OutcomeStats } from './outcomes.js';
import type { ModelSelector } from './selector.js';
import { clampDifficulty, SKILLS, type Difficulty, type Skill } from './types.js';

/** Markers let the offline demo provider recognise each kind of prompt. Harmless to real models. */
export const PLANNER_MARKER = '[homepilot:planner]';
export const JOB_MARKER = '[homepilot:job]';
export const JUDGE_MARKER = '[homepilot:judge]';

export const PlanSchema = z.object({
  summary: z.string().min(1).max(400),
  jobs: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        title: z.string().min(1).max(160),
        skill: z.enum(SKILLS),
        difficulty: z.number().min(1).max(5),
        instructions: z.string().min(1).max(6000),
        dependsOn: z.array(z.string()).max(12).default([]),
        tests: z.array(z.unknown()).max(8).default([]),
      }),
    )
    .min(1)
    .max(16),
  final: z.enum(['last', 'synthesize']).default('last'),
});
export type Plan = z.infer<typeof PlanSchema>;

export interface PlannedJob {
  id: string;
  seq: number;
  title: string;
  skill: Skill;
  difficulty: Difficulty;
  instructions: string;
  dependsOn: string[];
  tests: JobTest[];
}

export interface AgentSettings {
  maxJobs: number;
  maxAttemptsPerJob: number;
  /** Hard cap per run, USD. Simulated (mock) cost counts too, so the demo shows the cap working. */
  maxRunUsd: number;
  concurrency: number;
  plannerDifficulty: Difficulty;
  timeoutMs: number;
  maxOutputTokens: number;
  stream: boolean;
}

export type RunStatus = 'running' | 'succeeded' | 'partial' | 'failed' | 'budget';
export type JobStatus = 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'budget';

export interface AgentRunSummary {
  id: string;
  correlationId: string;
  channel: string;
  startedAt: string;
  finishedAt: string | null;
  status: RunStatus;
  summary: string | null;
  orchestratorModel: string | null;
  plannedBy: 'model' | 'fallback';
  jobs: number;
  attempts: number;
  escalations: number;
  costUsd: number;
  simulated: boolean;
  images: number;
  error: string | null;
}

export interface AgentRunResult extends AgentRunSummary {
  result: string | null;
  /** data: URLs of generated images. Returned to the caller only; never stored. */
  imageData: string[];
  modelsUsed: string[];
}

export interface AgentJobRow {
  jobId: string;
  seq: number;
  title: string;
  skill: Skill;
  difficulty: number;
  dependsOn: string[];
  tests: string[];
  status: JobStatus;
  model: string | null;
  attempts: number;
  escalations: number;
  testsTotal: number;
  testsPassed: number;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface AgentAttemptRow {
  jobId: string;
  attempt: number;
  ts: string;
  model: string;
  outcome: 'passed' | 'tests_failed' | 'model_failed';
  testsTotal: number;
  testsPassed: number;
  failedTests: string[];
  ttftMs: number | null;
  latencyMs: number;
}

interface JobOutcome {
  status: JobStatus;
  output: string;
  images: string[];
  model: string | null;
}

const PLANNER_SYSTEM = `${PLANNER_MARKER}
You are the orchestrator of a personal assistant. Read the owner's request and split it into the
smallest set of jobs that gets it done. Each job is handed to its own AI agent, and HomePilot picks
the cheapest model good enough for that job's skill and difficulty.

Skills: general (writing, everyday questions), reasoning (planning, analysis, comparisons),
coding (code, scripts, queries), extraction (pull facts out of text, classify, reformat),
image (make a picture).
Difficulty: 1 trivial, 2 easy, 3 moderate, 4 hard, 5 very hard. Be honest: overrating wastes money,
underrating fails tests and costs a retry on a stronger model.

Every job needs 1 to 4 automatic tests that a correct answer passes and a wrong one fails.
Test kinds (JSON): {"kind":"contains","value":"..."}, {"kind":"not_contains","value":"..."},
{"kind":"regex","pattern":"..."}, {"kind":"min_length","chars":N}, {"kind":"max_length","chars":N},
{"kind":"json","requiredKeys":["..."]}, {"kind":"has_image"}, {"kind":"judge","criterion":"..."}.
Prefer code checks; use at most one "judge" per job, only when nothing else can tell.

Use dependsOn (ids of EARLIER jobs) when a job needs another job's result; jobs without
dependencies run at the same time. Use final "synthesize" when several jobs each produce part of the
answer, "last" when the last job's output is the answer. Never plan actions in the outside world
(sending messages, buying, booking, deleting): jobs only produce text or images.

Reply with ONLY a JSON object:
{"summary":"one sentence","final":"last"|"synthesize","jobs":[{"id":"short_id","title":"...",
"skill":"...","difficulty":1-5,"instructions":"...","dependsOn":[],"tests":[...]}]}`;

const JOB_SYSTEM = `${JOB_MARKER}
You are one agent in a small team working on the owner's request. Do ONLY your job, completely,
and answer with the result itself (no preamble). Your answer is checked by automatic tests that are
listed in the prompt. If you learn a fact the other agents should know, add a line starting with
"NOTE:" (it is shared with them and removed from the final answer).`;

const JUDGE_SYSTEM = `${JUDGE_MARKER}
You check another model's answer against one criterion. Be strict but fair. Reply with ONLY JSON:
{"pass": true|false, "reason": "short reason"}`;

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}\n[...cut]` : s);

/** Keep the plan safe to run: unique ids, dependencies only on earlier jobs, valid tests, capped. */
export function normalizePlan(plan: Plan, maxJobs: number): { summary: string; final: 'last' | 'synthesize'; jobs: PlannedJob[]; droppedTests: number } {
  const seen = new Set<string>();
  const jobs: PlannedJob[] = [];
  let droppedTests = 0;
  for (const j of plan.jobs.slice(0, maxJobs)) {
    let id = j.id.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 24) || `job${jobs.length + 1}`;
    while (seen.has(id)) id = `${id}_${jobs.length + 1}`;
    const tests: JobTest[] = [];
    for (const raw of j.tests) {
      const t = JobTestSchema.safeParse(raw);
      if (t.success) tests.push(t.data);
      else droppedTests++;
    }
    // Every answer must at least exist; image jobs must produce an image.
    if (j.skill === 'image' && !tests.some((t) => t.kind === 'has_image')) tests.unshift({ kind: 'has_image' });
    if (j.skill !== 'image' && !tests.some((t) => t.kind === 'min_length')) tests.unshift({ kind: 'min_length', chars: 1 });
    const mapped = j.dependsOn.map((d) => d.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 24));
    jobs.push({
      id,
      seq: jobs.length,
      title: j.title,
      skill: j.skill,
      difficulty: clampDifficulty(j.difficulty),
      instructions: j.instructions,
      dependsOn: [...new Set(mapped.filter((d) => seen.has(d)))],
      tests,
    });
    seen.add(id);
  }
  return { summary: plan.summary, final: plan.final, jobs, droppedTests };
}

/**
 * The orchestrator: one model plans, several agents (one per job) do the work and share context,
 * every answer is tested, and a job whose answer fails its tests is retried on a stronger model.
 *
 * It produces text and images only. Anything that touches the outside world must still go through
 * the policy layer (tools/policy.ts) with its approvals; the orchestrator has no tools.
 */
export class Orchestrator {
  constructor(
    private readonly d: {
      db: Db;
      clock: Clock;
      router: ModelRouter;
      selector: ModelSelector;
      outcomes: OutcomeStats;
      telemetry: Telemetry;
      events: EventLog;
      settings: AgentSettings;
    },
  ) {}

  private get simulated(): boolean {
    return this.d.router.providerVia === 'mock';
  }

  /** Start a run and return its id at once; `done` resolves when it finishes. Never rejects. */
  start(input: { text: string; channel: string }): { runId: string; done: Promise<AgentRunResult> } {
    const runId = newId('run');
    const wf = this.d.telemetry.startWorkflow({ workflow: 'agent', feature: 'agent.run' });
    this.d.db.run(
      "INSERT INTO agent_runs (id, correlation_id, channel, started_at, status, simulated) VALUES (?, ?, ?, ?, 'running', ?)",
      runId,
      wf.correlationId,
      input.channel,
      this.d.clock.now().toISOString(),
      this.simulated,
    );
    const done = this.execute(runId, wf.correlationId, input.text)
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'unknown error';
        this.d.db.run("UPDATE agent_runs SET status = 'failed', finished_at = ?, error = ? WHERE id = ?", this.d.clock.now().toISOString(), msg.slice(0, 300), runId);
        return { ...this.summary(runId)!, result: null, imageData: [], modelsUsed: [] };
      })
      .then((r) => {
        wf.finish({ succeeded: r.status === 'succeeded', detail: `agent run ${r.status}`, feature: 'agent.run' });
        this.d.events.record({ kind: 'agent.run.finished', actor: 'homepilot', correlationId: r.correlationId, subjectType: 'agent_run', subjectId: runId, data: { status: r.status, jobs: r.jobs, escalations: r.escalations, costUsd: r.costUsd } });
        return r;
      });
    return { runId, done };
  }

  async run(input: { text: string; channel: string }): Promise<AgentRunResult> {
    return this.start(input).done;
  }

  private runSpend(correlationId: string): number {
    const s = this.d.telemetry.spendFor(correlationId);
    return s.realUsd + s.simulatedUsd;
  }

  private async plan(text: string, correlationId: string): Promise<{ plan: ReturnType<typeof normalizePlan>; model: string | null; by: 'model' | 'fallback' }> {
    const sel = this.d.selector.select({ skill: 'reasoning', difficulty: this.d.settings.plannerDifficulty });
    if (sel) {
      const res = await this.d.router.complete({
        models: sel.ladder.slice(0, 2),
        workflow: 'agent',
        feature: 'agent.plan',
        correlationId,
        system: PLANNER_SYSTEM,
        prompt: `REQUEST:\n${clip(text, 6000)}\n\nLimits: at most ${this.d.settings.maxJobs} jobs.`,
        schema: PlanSchema,
        skill: 'reasoning',
        difficulty: this.d.settings.plannerDifficulty,
        timeoutMs: this.d.settings.timeoutMs,
        maxOutputTokens: Math.max(1024, Math.min(4096, this.d.settings.maxOutputTokens)),
        maxRetries: 1,
      });
      if (res.ok && res.value) return { plan: normalizePlan(res.value, this.d.settings.maxJobs), model: res.model, by: 'model' };
    }
    // No planner available or it failed: do the request as one moderate general job.
    const fallback: Plan = {
      summary: 'Answer the request directly (the planner was not available).',
      final: 'last',
      jobs: [{ id: 'answer', title: 'Answer the request', skill: 'general', difficulty: 3, instructions: text, dependsOn: [], tests: [{ kind: 'min_length', chars: 20 }] }],
    };
    return { plan: normalizePlan(fallback, 1), model: null, by: 'fallback' };
  }

  private async execute(runId: string, correlationId: string, text: string): Promise<AgentRunResult> {
    const { db, clock } = this.d;
    const { plan, model: plannerModel, by } = await this.plan(text, correlationId);
    db.run('UPDATE agent_runs SET summary = ?, orchestrator_model = ?, planned_by = ?, jobs = ? WHERE id = ?', plan.summary.slice(0, 300), plannerModel, by, plan.jobs.length, runId);

    const jobs = [...plan.jobs];
    const synthesize = plan.final === 'synthesize' && jobs.length > 1;
    for (const j of jobs) this.insertJob(runId, j);

    const outcomes = new Map<string, JobOutcome>();
    const notes: string[] = [];
    let budgetHit = false;
    let attempts = 0;
    let escalations = 0;

    const pending = [...jobs];
    while (pending.length) {
      const ready = pending.filter((j) => j.dependsOn.every((d) => outcomes.has(d)));
      if (ready.length === 0) break; // cannot happen with normalized plans; guard anyway
      for (let i = 0; i < ready.length; i += this.d.settings.concurrency) {
        const wave = ready.slice(i, i + this.d.settings.concurrency);
        const results = await Promise.all(
          wave.map(async (job) => {
            const depsFailed = job.dependsOn.some((d) => outcomes.get(d)?.status !== 'passed');
            const none = (status: JobStatus): [PlannedJob, JobOutcome, number, number] => [job, { status, output: '', images: [], model: null }, 0, 0];
            if (budgetHit) return none('budget');
            if (depsFailed) return none('skipped');
            const r = await this.runJob(runId, correlationId, text, plan.summary, job, outcomes, notes, jobs);
            return [job, r.outcome, r.attempts, r.escalations] as [PlannedJob, JobOutcome, number, number];
          }),
        );
        for (const [job, out, a, e] of results) {
          outcomes.set(job.id, out);
          attempts += a;
          escalations += e;
          if (out.status === 'budget') budgetHit = true;
          if (out.status === 'skipped' || out.status === 'budget') this.updateJob(runId, job.id, { status: out.status });
        }
      }
      for (const j of ready) pending.splice(pending.indexOf(j), 1);
    }

    // Final answer: a synthesis job when several jobs each made part of it, else the end jobs.
    let finalText = '';
    const passed = jobs.filter((j) => outcomes.get(j.id)?.status === 'passed');
    if (synthesize && passed.length > 1 && !budgetHit) {
      const synth: PlannedJob = {
        id: 'final',
        seq: jobs.length,
        title: 'Put the answer together',
        skill: 'general',
        difficulty: clampDifficulty(Math.min(4, Math.max(2, ...passed.map((j) => j.difficulty)))),
        instructions: 'Combine the results from the earlier jobs into one clear, complete answer to the overall request. Keep every fact; drop repetition.',
        dependsOn: passed.map((j) => j.id),
        tests: [{ kind: 'min_length', chars: 20 }],
      };
      this.insertJob(runId, synth);
      jobs.push(synth);
      const r = await this.runJob(runId, correlationId, text, plan.summary, synth, outcomes, notes, jobs);
      outcomes.set(synth.id, r.outcome);
      attempts += r.attempts;
      escalations += r.escalations;
      if (r.outcome.status === 'budget') budgetHit = true;
      if (r.outcome.status === 'passed') finalText = r.outcome.output;
    }
    if (!finalText) {
      const dependedOn = new Set(jobs.flatMap((j) => j.dependsOn));
      const ends = jobs.filter((j) => !dependedOn.has(j.id) && outcomes.get(j.id)?.status === 'passed');
      const pick = ends.length ? ends : passed;
      finalText = pick
        .map((j) => outcomes.get(j.id)!.output)
        .filter(Boolean)
        .join('\n\n');
    }
    finalText = finalText.replace(/^NOTE:.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim();

    const images = jobs.flatMap((j) => outcomes.get(j.id)?.images ?? []);
    const statuses = jobs.map((j) => outcomes.get(j.id)?.status);
    const status: RunStatus = budgetHit
      ? 'budget'
      : statuses.every((s) => s === 'passed')
        ? 'succeeded'
        : statuses.some((s) => s === 'passed')
          ? 'partial'
          : 'failed';

    db.run(
      `UPDATE agent_runs SET status = ?, finished_at = ?, jobs = ?, attempts = ?, escalations = ?, cost_usd = ?, result = ?, images = ? WHERE id = ?`,
      status,
      clock.now().toISOString(),
      jobs.length,
      attempts,
      escalations,
      this.runSpend(correlationId),
      finalText ? finalText.slice(0, 20_000) : null,
      images.length,
      runId,
    );
    const modelsUsed = [...new Set(jobs.map((j) => outcomes.get(j.id)?.model).filter((m): m is string => !!m))];
    return { ...this.summary(runId)!, result: finalText || null, imageData: images, modelsUsed };
  }

  private insertJob(runId: string, j: PlannedJob): void {
    this.d.db.run(
      `INSERT INTO agent_jobs (run_id, job_id, seq, title, skill, difficulty, depends_on, tests, status, tests_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      runId,
      j.id,
      j.seq,
      j.title.slice(0, 160),
      j.skill,
      j.difficulty,
      JSON.stringify(j.dependsOn),
      JSON.stringify(j.tests.map(describeTest)),
      j.tests.length,
    );
  }

  private updateJob(runId: string, jobId: string, f: Partial<{ status: JobStatus; model: string; attempts: number; escalations: number; testsPassed: number; startedAt: string; finishedAt: string }>): void {
    const sets: string[] = [];
    const vals: (string | number)[] = [];
    const map: Record<string, string> = { status: 'status', model: 'model', attempts: 'attempts', escalations: 'escalations', testsPassed: 'tests_passed', startedAt: 'started_at', finishedAt: 'finished_at' };
    for (const [k, v] of Object.entries(f)) {
      if (v === undefined) continue;
      sets.push(`${map[k]} = ?`);
      vals.push(v);
    }
    if (sets.length) this.d.db.run(`UPDATE agent_jobs SET ${sets.join(', ')} WHERE run_id = ? AND job_id = ?`, ...vals, runId, jobId);
  }

  private jobPrompt(request: string, planSummary: string, job: PlannedJob, outcomes: Map<string, JobOutcome>, notes: string[], all: PlannedJob[], feedback: TestResult[] | null): string {
    const deps = job.dependsOn
      .map((d) => {
        const o = outcomes.get(d);
        const t = all.find((x) => x.id === d)?.title ?? d;
        return o?.output ? `### ${d}: ${t}\n${clip(o.output, 4000)}` : null;
      })
      .filter(Boolean);
    const parts = [
      `OVERALL REQUEST:\n${clip(request, 4000)}`,
      `PLAN: ${planSummary}`,
      `YOUR JOB (${job.id}): ${job.title}`,
      `SKILL: ${job.skill}`,
      `DIFFICULTY: ${job.difficulty}`,
      `INSTRUCTIONS:\n${job.instructions}`,
    ];
    if (deps.length) parts.push(`RESULTS FROM EARLIER JOBS:\n${deps.join('\n\n')}`);
    if (notes.length) parts.push(`SHARED NOTES FROM OTHER AGENTS:\n${notes.map((n) => `- ${n}`).join('\n')}`);
    parts.push(`ACCEPTANCE TESTS (your answer is checked automatically):\n\`\`\`json\n${JSON.stringify(job.tests)}\n\`\`\``);
    if (feedback) parts.push(`YOUR PREVIOUS ATTEMPT FAILED THESE CHECKS, fix them:\n${feedback.filter((r) => !r.passed).map((r) => `- ${r.detail}`).join('\n')}`);
    return parts.join('\n\n');
  }

  private judge(correlationId: string): (criterion: string, output: string) => Promise<{ pass: boolean; reason: string } | undefined> {
    return async (criterion, output) => {
      const sel = this.d.selector.select({ skill: 'extraction', difficulty: 2 });
      if (!sel) return undefined;
      const res = await this.d.router.complete({
        models: sel.ladder.slice(0, 2),
        workflow: 'agent',
        feature: 'agent.judge',
        correlationId,
        system: JUDGE_SYSTEM,
        prompt: `CRITERION: ${criterion}\n\nANSWER TO CHECK:\n${clip(output, 6000)}`,
        schema: JudgeVerdictSchema,
        skill: 'extraction',
        difficulty: 2,
        timeoutMs: this.d.settings.timeoutMs,
        maxOutputTokens: 300,
        maxRetries: 1,
      });
      return res.ok && res.value ? { pass: res.value.pass, reason: res.value.reason } : undefined;
    };
  }

  private async runJob(
    runId: string,
    correlationId: string,
    request: string,
    planSummary: string,
    job: PlannedJob,
    outcomes: Map<string, JobOutcome>,
    notes: string[],
    all: PlannedJob[],
  ): Promise<{ outcome: JobOutcome; attempts: number; escalations: number }> {
    const { settings, router, outcomes: stats, clock } = this.d;
    this.updateJob(runId, job.id, { status: 'running', startedAt: clock.now().toISOString() });
    const sel = this.d.selector.select({ skill: job.skill, difficulty: job.difficulty });
    if (!sel) {
      this.updateJob(runId, job.id, { status: 'failed', finishedAt: clock.now().toISOString() });
      return { outcome: { status: 'failed', output: '', images: [], model: null }, attempts: 0, escalations: 0 };
    }

    let feedback: TestResult[] | null = null;
    let prevModel: string | null = null;
    let sameModelTries = 0;
    let escalations = 0;
    let attempts = 0;
    let last: JobOutcome = { status: 'failed', output: '', images: [], model: null };

    for (let k = 0; k < settings.maxAttemptsPerJob; k++) {
      const model = sel.ladder[Math.min(k, sel.ladder.length - 1)]!;
      sameModelTries = model === prevModel ? sameModelTries + 1 : 1;
      if (sameModelTries > 2) break; // nothing stronger left and it already failed twice
      if (prevModel && model !== prevModel) escalations++;
      prevModel = model;

      if (this.runSpend(correlationId) >= settings.maxRunUsd) {
        last = { status: 'budget', output: '', images: [], model };
        break;
      }
      attempts++;
      const res = await router.complete({
        models: [model],
        workflow: 'agent',
        feature: `agent.job.${job.skill}`,
        correlationId,
        system: JOB_SYSTEM,
        prompt: this.jobPrompt(request, planSummary, job, outcomes, notes, all, feedback),
        skill: job.skill,
        difficulty: job.difficulty,
        timeoutMs: settings.timeoutMs,
        maxOutputTokens: settings.maxOutputTokens,
        maxRetries: 0,
        stream: settings.stream && job.skill !== 'image',
        ...(job.skill === 'image' ? { modalities: ['image', 'text'] as ('image' | 'text')[] } : {}),
      });

      if (!res.ok) {
        stats.record({ runId, jobId: job.id, attempt: k + 1, model, skill: job.skill, difficulty: job.difficulty, outcome: 'model_failed', testsTotal: job.tests.length, testsPassed: 0, failedTests: [res.reason], latencyMs: 0, simulated: this.simulated });
        if (res.reason === 'budget_exceeded') {
          last = { status: 'budget', output: '', images: [], model };
          break;
        }
        continue; // provider trouble: move up the ladder
      }

      const results = await runChecks(job.tests, res.text, { images: res.images, judge: this.judge(correlationId) });
      const passedCount = results.filter((r) => r.passed).length;
      const ok = passedCount === results.length;
      stats.record({
        runId,
        jobId: job.id,
        attempt: k + 1,
        model: res.model,
        skill: job.skill,
        difficulty: job.difficulty,
        outcome: ok ? 'passed' : 'tests_failed',
        testsTotal: results.length,
        testsPassed: passedCount,
        failedTests: results.filter((r) => !r.passed).map((r) => r.detail.slice(0, 120)),
        ...(res.ttftMs !== undefined ? { ttftMs: res.ttftMs } : {}),
        latencyMs: res.latencyMs,
        simulated: this.simulated,
      });
      this.updateJob(runId, job.id, { model: res.model, attempts, escalations, testsPassed: passedCount });
      last = { status: ok ? 'passed' : 'failed', output: res.text, images: res.images, model: res.model };
      if (ok) {
        for (const m of res.text.matchAll(/^NOTE:\s*(.+)$/gm)) if (notes.length < 20) notes.push(m[1]!.slice(0, 300));
        break;
      }
      feedback = results;
    }

    this.updateJob(runId, job.id, { status: last.status, attempts, escalations, finishedAt: clock.now().toISOString(), ...(last.model ? { model: last.model } : {}) });
    return { outcome: last, attempts, escalations };
  }

  // ---------------------------------------------------------------------------------------------
  // Read side (dashboard, CLI)
  // ---------------------------------------------------------------------------------------------

  summary(runId: string): AgentRunSummary | undefined {
    const r = this.d.db.get<Record<string, string | number | null>>('SELECT * FROM agent_runs WHERE id = ?', runId);
    return r ? toSummary(r) : undefined;
  }

  list(limit = 30): AgentRunSummary[] {
    return this.d.db.all<Record<string, string | number | null>>('SELECT * FROM agent_runs ORDER BY started_at DESC, id DESC LIMIT ?', limit).map(toSummary);
  }

  detail(runId: string): { run: AgentRunSummary & { result: string | null }; jobs: AgentJobRow[]; attempts: AgentAttemptRow[] } | undefined {
    const r = this.d.db.get<Record<string, string | number | null>>('SELECT * FROM agent_runs WHERE id = ?', runId);
    if (!r) return undefined;
    const jobs = this.d.db
      .all<Record<string, string | number | null>>('SELECT * FROM agent_jobs WHERE run_id = ? ORDER BY seq', runId)
      .map((j) => ({
        jobId: String(j.job_id),
        seq: Number(j.seq),
        title: String(j.title),
        skill: j.skill as Skill,
        difficulty: Number(j.difficulty),
        dependsOn: JSON.parse(String(j.depends_on)) as string[],
        tests: JSON.parse(String(j.tests)) as string[],
        status: j.status as JobStatus,
        model: (j.model as string | null) ?? null,
        attempts: Number(j.attempts),
        escalations: Number(j.escalations),
        testsTotal: Number(j.tests_total),
        testsPassed: Number(j.tests_passed),
        startedAt: (j.started_at as string | null) ?? null,
        finishedAt: (j.finished_at as string | null) ?? null,
      }));
    const attempts = this.d.db
      .all<Record<string, string | number | null>>('SELECT * FROM agent_attempts WHERE run_id = ? ORDER BY id', runId)
      .map((a) => ({
        jobId: String(a.job_id),
        attempt: Number(a.attempt),
        ts: String(a.ts),
        model: String(a.model),
        outcome: a.outcome as AgentAttemptRow['outcome'],
        testsTotal: Number(a.tests_total),
        testsPassed: Number(a.tests_passed),
        failedTests: JSON.parse(String(a.failed_tests)) as string[],
        ttftMs: a.ttft_ms === null ? null : Number(a.ttft_ms),
        latencyMs: Number(a.latency_ms),
      }));
    return { run: { ...toSummary(r), result: (r.result as string | null) ?? null }, jobs, attempts };
  }
}

function toSummary(r: Record<string, string | number | null>): AgentRunSummary {
  return {
    id: String(r.id),
    correlationId: String(r.correlation_id),
    channel: String(r.channel),
    startedAt: String(r.started_at),
    finishedAt: (r.finished_at as string | null) ?? null,
    status: r.status as RunStatus,
    summary: (r.summary as string | null) ?? null,
    orchestratorModel: (r.orchestrator_model as string | null) ?? null,
    plannedBy: r.planned_by as 'model' | 'fallback',
    jobs: Number(r.jobs),
    attempts: Number(r.attempts),
    escalations: Number(r.escalations),
    costUsd: Number(r.cost_usd),
    simulated: Number(r.simulated) === 1,
    images: Number(r.images),
    error: (r.error as string | null) ?? null,
  };
}
