import type { AgentRun, AgentRunDetail, ApiKey, RoutingModel, RoutingView, Skill } from "./schemas";

/**
 * Made-up routing, agent and key data for the public demo. The model list and benchmark numbers
 * mirror the service's seed rankings file (Artificial Analysis, read 2026-12-10); usage numbers
 * are invented. Nothing here is personal.
 */

type Bench = RoutingModel["bench"];
const bench = (b: Partial<Bench>): Bench => ({
  aaName: null,
  intelligenceIndex: null,
  codingAgentIndex: null,
  codingAgent: null,
  imageElo: null,
  imageRank: null,
  ttftS: null,
  firstAnswerTokenS: null,
  outputTps: null,
  costPerTaskUsd: null,
  timePerTaskMin: null,
  contextWindow: 1_000_000,
  ...b,
});

interface Seed {
  id: string;
  label: string;
  ii?: number;
  coding?: [number, string];
  elo?: number;
  rank?: number;
  inP: number;
  outP: number;
  perImage?: number;
  fat?: number;
  verified?: boolean;
  on?: boolean;
  calls?: number;
  ttft?: number;
  pass?: number;
}

const MAX_II = 65;
const MAX_CODING = 58.5;
const SEEDS: Seed[] = [
  { id: "anthropic/claude-fable-5.2", label: "Claude Fable 5.2", ii: 65, coding: [58.5, "Claude Code (xhigh)"], inP: 8, outP: 40, fat: 233.78, on: true, calls: 14, ttft: 1850, pass: 0.93 },
  { id: "openai/gpt-6.2-astra", label: "GPT-6.2 Astra", ii: 62, inP: 8, outP: 40, fat: 194.95 },
  { id: "google/gemini-4-neon", label: "Gemini 4 Neon", ii: 62, inP: 3, outP: 15, fat: 52.73 },
  { id: "google/gemini-4-carbon", label: "Gemini 4 Carbon", ii: 60, coding: [55.4, "Antigravity CLI (high)"], inP: 4, outP: 20, fat: 70.26 },
  { id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", ii: 59, coding: [58.2, "Claude Code (max)"], inP: 4, outP: 20, fat: 311.05, verified: false },
  { id: "openai/gpt-6.2-sol", label: "GPT-6.2 Sol", ii: 57, inP: 2, outP: 10, fat: 126.12 },
  { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", ii: 55, coding: [56.3, "Claude Code (max)"], inP: 2, outP: 10, fat: 242.75, verified: false },
  { id: "google/gemini-4-hydrogen", label: "Gemini 4 Hydrogen", ii: 54, inP: 1.5, outP: 7.5, fat: 42.1, on: true, calls: 61, ttft: 620, pass: 0.71 },
  { id: "openai/gpt-6.1-terra", label: "GPT-6.1 Terra", ii: 51, inP: 1, outP: 5, fat: 177.63, on: true, calls: 88, ttft: 940, pass: 0.88 },
  { id: "minimax/minimax-m4", label: "MiniMax M4", ii: 47, inP: 0.8, outP: 3.1, fat: 89.79 },
  { id: "meta/muse-ember", label: "Muse Ember", ii: 41, inP: 0.1, outP: 0.5, fat: 10.83 },
  { id: "anthropic/claude-haiku-5.5", label: "Claude Haiku 5.5", ii: 37, inP: 0.1, outP: 0.5, fat: 170.31, verified: false },
  { id: "deepseek/deepseek-v4.1-flash-1017", label: "DeepSeek V4.1 Flash", ii: 32, inP: 0.15, outP: 0.6, fat: 30.79, on: true, calls: 412, ttft: 410, pass: 0.9 },
  { id: "tencent/hy4-flash", label: "Tencent Hy4 Flash", ii: 24, inP: 0.07, outP: 0.281, fat: 26.43, on: true, calls: 57, ttft: 380, pass: 0.84 },
  { id: "google/gemini-nano-banana-3", label: "Nano Banana 3", elo: 1212, rank: 4, inP: 1.5, outP: 7.5, perImage: 0.0336, on: true, calls: 9, ttft: 2900, pass: 1 },
];

const pct = (v: number, max: number) => Math.round(Math.max(0, Math.min(100, (v / max) * 100)));

function model(s: Seed, enabled: boolean): RoutingModel {
  const text = s.elo === undefined;
  const ii = s.ii ?? null;
  const gen = ii !== null ? pct(ii, MAX_II) : null;
  const coding = s.coding ? pct(s.coding[0], MAX_CODING) : gen !== null ? Math.round(gen * 0.9) : null;
  const img = s.elo !== undefined ? pct(s.elo - 700, 1266 - 700) : null;
  const src = (v: number | null, kind: "aa" | "aa_coding_agent" | "estimated") => (v === null ? "none" : kind);
  return {
    id: s.id,
    label: s.label,
    kind: text ? "text" : "image",
    idVerified: s.verified ?? true,
    enabled,
    scores: { general: gen, reasoning: gen, coding, extraction: gen, image: img },
    scoreSource: {
      general: src(gen, "aa"),
      reasoning: src(gen, "aa"),
      coding: src(coding, s.coding ? "aa_coding_agent" : "estimated"),
      extraction: src(gen, "aa"),
      image: src(img, "aa"),
    },
    penalties: { general: 0, reasoning: 0, coding: s.id === "google/gemini-4-hydrogen" ? 12 : 0, extraction: 0, image: 0 },
    bench: bench({
      aaName: s.label,
      intelligenceIndex: ii,
      codingAgentIndex: s.coding?.[0] ?? null,
      codingAgent: s.coding?.[1] ?? null,
      imageElo: s.elo ?? null,
      imageRank: s.rank ?? null,
      firstAnswerTokenS: s.fat ?? null,
    }),
    price: { inputPerMTok: s.inP, outputPerMTok: s.outP, perImageUsd: s.perImage ?? null },
    blendedPerMTok: (3 * s.inP + s.outP) / 4,
    measured: s.calls
      ? {
          calls: s.calls,
          okRate: 0.97,
          p50LatencyMs: (s.ttft ?? 500) * 2.4,
          p95LatencyMs: (s.ttft ?? 500) * 5.1,
          p50TtftMs: s.ttft ?? null,
          avgOutputTps: text ? 70 + (s.calls % 60) : null,
          costUsd: Math.round(s.calls * ((3 * s.inP + s.outP) / 4) * 0.0009 * 10000) / 10000,
          simulatedCostUsd: 0,
          testPassRate: s.pass ?? null,
          jobAttempts: Math.round(s.calls / 3),
        }
      : null,
  };
}

const SKILL_LIST: { id: Skill; label: string }[] = [
  { id: "general", label: "Writing and everyday questions" },
  { id: "reasoning", label: "Planning and analysis" },
  { id: "coding", label: "Code" },
  { id: "extraction", label: "Reading and classifying text" },
  { id: "image", label: "Making images" },
];

export function demoRouting(enabled: ReadonlySet<string>): RoutingView {
  return {
    mode: "auto",
    rankings: {
      name: "Artificial Analysis",
      url: "https://artificialanalysis.ai/",
      attribution: "Benchmark data: Artificial Analysis (https://artificialanalysis.ai/). Attribution is required by their terms.",
      fetchedAt: "2026-12-10T17:30:00.000Z",
      method: "seed",
      notes: ["Demo data. The live service reads rankings/artificialanalysis.json and refreshes it from the Artificial Analysis Data API."],
      error: null,
    },
    escalation: { failureRate: 0.4, minSamples: 5, window: 20 },
    skills: SKILL_LIST,
    requiredScores: { "1": 0, "2": 35, "3": 55, "4": 75, "5": 90 },
    models: SEEDS.map((s) => model(s, enabled.has(s.id))),
    leaderboards: {
      llm: SEEDS.filter((s) => s.ii !== undefined).map((s) => ({ name: s.label, intelligenceIndex: s.ii, firstAnswerTokenS: s.fat ?? null })),
      codingAgents: [
        { agent: "Claude Code", model: "Claude Fable 5.2", effort: "xhigh", index: 58.5, costPerTaskUsd: 15.47, timePerTaskMin: 53.3 },
        { agent: "Claude Code", model: "Claude Opus 5.5", effort: "max", index: 58.2, costPerTaskUsd: null, timePerTaskMin: null },
        { agent: "Claude Code", model: "Claude Sonnet 5.5", effort: "max", index: 56.3, costPerTaskUsd: null, timePerTaskMin: null },
        { agent: "Antigravity CLI", model: "Gemini 4 Carbon", effort: "high", index: 55.4, costPerTaskUsd: 7.13, timePerTaskMin: null },
        { agent: "Codex", model: "GPT-6 Astra", effort: "max", index: 53.1, costPerTaskUsd: 7.63, timePerTaskMin: 26 },
        { agent: "Claude Code", model: "GLM-5.3-Flash", effort: "max", index: 39, costPerTaskUsd: 0.58, timePerTaskMin: null },
        { agent: "Mistral Vibe", model: "GLM-5.3-Flash", effort: "max", index: 37, costPerTaskUsd: 0.38, timePerTaskMin: null },
        { agent: "Codex", model: "GPT-6 Luna", effort: "max", index: 26, costPerTaskUsd: 0.19, timePerTaskMin: null },
        { agent: "Pi", model: "GPT-6 Luna", effort: "max", index: 21, costPerTaskUsd: 0.11, timePerTaskMin: null },
      ],
      textToImage: [
        { rank: 1, name: "GPT Image 2.6 Sunburst (max)", elo: 1266, ci95: 13, pricePer1kImagesUsd: 210.72 },
        { rank: 4, name: "Nano Banana 3", elo: 1212, ci95: 14, pricePer1kImagesUsd: 33.6 },
        { rank: 6, name: "MAI-Image-2.7", elo: 1206, ci95: 13, pricePer1kImagesUsd: 34.82 },
        { rank: 8, name: "FLUX 3.1 Image (Fast)", elo: 1186, ci95: 12, pricePer1kImagesUsd: 15 },
        { rank: 17, name: "Seedream 5.5", elo: 1133, ci95: 12, pricePer1kImagesUsd: 20 },
      ],
    },
  };
}

export const DEMO_ENABLED = SEEDS.filter((s) => s.on).map((s) => s.id);

const SVG =
  "data:image/svg+xml;base64," +
  btoa('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" rx="16" fill="#4f46e5"/><text x="120" y="92" font-size="28" text-anchor="middle" fill="#fff" font-family="sans-serif">AUSTIN</text></svg>');

interface DemoRun {
  detail: AgentRunDetail;
}

function makeRun(id: string, now: Date, minutesAgo: number, kind: "trip" | "code" | "short", text: string): DemoRun {
  const t = (m: number) => new Date(now.getTime() - (minutesAgo - m) * 60_000).toISOString();
  type Job = AgentRunDetail["jobs"][number];
  type Attempt = AgentRunDetail["attempts"][number];
  const job = (j: Partial<Job> & Pick<Job, "jobId" | "seq" | "title" | "skill" | "difficulty" | "model">): Job => ({
    dependsOn: [],
    tests: ["at least 1 characters"],
    status: "passed",
    attempts: 1,
    escalations: 0,
    testsTotal: 1,
    testsPassed: 1,
    ...j,
  });
  const att = (jobId: string, attempt: number, model: string, outcome: Attempt["outcome"], ttftMs: number, failedTests: string[] = []): Attempt => ({
    jobId,
    attempt,
    ts: t(1),
    model,
    outcome,
    testsTotal: 2,
    testsPassed: outcome === "passed" ? 2 : 1,
    failedTests,
    ttftMs,
    latencyMs: ttftMs * 3,
  });
  let jobs: Job[];
  let attempts: Attempt[];
  let result: string;
  let images: string[] = [];
  if (kind === "trip") {
    jobs = [
      job({ jobId: "options", seq: 0, title: "Work out the options", skill: "reasoning", difficulty: 3, model: "openai/gpt-6.1-terra", tests: ["at least 200 characters", 'must contain "option"'], testsTotal: 2, testsPassed: 2 }),
      job({ jobId: "poster", seq: 1, title: "Make a poster", skill: "image", difficulty: 3, model: "google/gemini-nano-banana-3", tests: ["must include an image"] }),
      job({ jobId: "draft", seq: 2, title: "Write the plan", skill: "general", difficulty: 2, model: "openai/gpt-6.1-terra", dependsOn: ["options"], tests: ['must contain "next step"', "reviewer check: one clear recommendation"], testsTotal: 2, testsPassed: 2, attempts: 2, escalations: 1 }),
      job({ jobId: "final", seq: 3, title: "Put the answer together", skill: "general", difficulty: 3, model: "openai/gpt-6.1-terra", dependsOn: ["options", "poster", "draft"] }),
    ];
    attempts = [
      att("options", 1, "openai/gpt-6.1-terra", "passed", 910),
      att("poster", 1, "google/gemini-nano-banana-3", "passed", 2900),
      att("draft", 1, "tencent/hy4-flash", "tests_failed", 380, ['must contain "next step"']),
      att("draft", 2, "openai/gpt-6.1-terra", "passed", 940),
      att("final", 1, "openai/gpt-6.1-terra", "passed", 960),
    ];
    result = "Drive down Saturday morning, stay two nights near South Congress (about $140 a night), and spend Sunday at Barton Springs and a food-truck lot. Next step: book the hotel by Thursday while the weekend rate holds.";
    images = [SVG];
  } else if (kind === "code") {
    jobs = [job({ jobId: "code", seq: 0, title: "Write the script", skill: "coding", difficulty: 4, model: "anthropic/claude-fable-5.2", tests: ['must contain "```"', "at least 120 characters"], testsTotal: 2, testsPassed: 2, attempts: 2, escalations: 1 })];
    attempts = [att("code", 1, "google/gemini-4-hydrogen", "tests_failed", 620, ["at least 120 characters (got 31)"]), att("code", 2, "anthropic/claude-fable-5.2", "passed", 1850)];
    result = "```python\nfrom pathlib import Path\nfrom datetime import datetime\n\nfor p in Path('.').glob('*.jpg'):\n    stamp = datetime.fromtimestamp(p.stat().st_mtime).strftime('%Y-%m-%d_%H%M%S')\n    p.rename(p.with_name(f'{stamp}{p.suffix}'))\n```";
  } else {
    jobs = [job({ jobId: "answer", seq: 0, title: "Answer the question", skill: "general", difficulty: 2, model: "tencent/hy4-flash" })];
    attempts = [att("answer", 1, "tencent/hy4-flash", "passed", 360)];
    result = `Demo answer for "${text.slice(0, 80)}". On the real service the orchestrator plans jobs, picks the cheapest enabled model that is good enough for each, and checks every answer.`;
  }
  const calls = attempts.map((a) => ({
    ts: a.ts,
    feature: `agent.job.${jobs.find((j) => j.jobId === a.jobId)!.skill}`,
    model: a.model,
    skill: jobs.find((j) => j.jobId === a.jobId)!.skill,
    difficulty: jobs.find((j) => j.jobId === a.jobId)!.difficulty,
    input_tokens: 900,
    output_tokens: 420,
    cost_usd: a.model.includes("fable") ? 0.0241 : a.model.includes("terra") ? 0.003 : 0.0002,
    cost_kind: "provider_reported",
    latency_ms: a.latencyMs,
    ttft_ms: a.ttftMs,
    output_tps: 85,
    outcome: "ok",
  }));
  const costUsd = Math.round(calls.reduce((s, c) => s + c.cost_usd, 0) * 10000) / 10000;
  const run: AgentRun = {
    id,
    correlationId: `wf_${id}`,
    channel: kind === "short" ? "dashboard" : "imessage",
    startedAt: t(0),
    finishedAt: t(2),
    status: "succeeded",
    summary: kind === "trip" ? "Plan a cheap weekend in Austin with a poster" : kind === "code" ? "Write a script that renames photos by date" : `Answer: ${text.slice(0, 80)}`,
    orchestratorModel: "openai/gpt-6.1-terra",
    plannedBy: "model",
    jobs: jobs.length,
    attempts: attempts.length,
    escalations: jobs.reduce((s, j) => s + j.escalations, 0),
    costUsd,
    simulated: false,
    images: images.length,
    error: null,
  };
  return { detail: { run: { ...run, result }, jobs, attempts, calls, images } };
}

export function demoRuns(now: Date, extra: { id: string; text: string; at: Date }[]): DemoRun[] {
  const base = [makeRun("run_demo_trip", now, 95, "trip", ""), makeRun("run_demo_code", now, 1440 + 30, "code", "")];
  const added = extra.map((e) => makeRun(e.id, now, Math.max(0, (now.getTime() - e.at.getTime()) / 60_000), "short", e.text));
  return [...added.reverse(), ...base];
}

export function demoKeys(): ApiKey[] {
  return [
    {
      label: "openrouter:default",
      secretName: "OPENROUTER_API_KEY",
      provider: "openrouter",
      purpose: "Every model call: reading texts, agent jobs, reviewer checks and images.",
      getUrl: "https://openrouter.ai/settings/keys",
      requiredWhen: "HOMEPILOT_MODEL_PROVIDER=openrouter",
      present: true,
      source: "keychain",
      fingerprint: "3f9a12c0",
      monthSpendUsd: 1.87,
      monthSimulatedUsd: 0,
      monthCalls: 641,
      monthlyLimitUsd: 20,
      lastCheckedAt: "2026-12-10T15:00:00.000Z",
      lastCheck: { usageUsd: 6.42, limitUsd: null, limitRemainingUsd: null, isFreeTier: false },
    },
    {
      label: "artificialanalysis:default",
      secretName: "ARTIFICIAL_ANALYSIS_API_KEY",
      provider: "artificialanalysis",
      purpose: "Refreshing model rankings. Free tier covers LLMs and text-to-image; coding-agent data needs Pro.",
      getUrl: "https://artificialanalysis.ai/data-api",
      requiredWhen: "running homepilot rankings refresh",
      present: false,
      source: "missing",
      fingerprint: null,
      monthSpendUsd: 0,
      monthSimulatedUsd: 0,
      monthCalls: 0,
      monthlyLimitUsd: null,
      lastCheckedAt: null,
      lastCheck: null,
    },
  ];
}
