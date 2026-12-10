import type { GatewayKeyCreated, GatewayView } from "./schemas";

/**
 * Made-up gateway traffic for the public demo: a Claude Code key and a scripts key, two weeks of
 * requests, a few provider failures rescued by fallbacks. Prices follow the seed catalog. Nothing
 * here is personal, and the demo never makes a real key.
 */

interface DemoKey {
  name: string;
  disabled: boolean;
  monthlyLimitUsd: number | null;
}

const MODELS: { model: string; provider: string; inP: number; outP: number; ttft: number; tps: number }[] = [
  { model: "deepseek/deepseek-v4.1-flash-1017", provider: "deepseek", inP: 0.15, outP: 0.6, ttft: 420, tps: 140 },
  { model: "openai/gpt-6.1-terra", provider: "openai", inP: 1, outP: 5, ttft: 610, tps: 95 },
  { model: "google/gemini-4-hydrogen", provider: "google", inP: 1.5, outP: 7.5, ttft: 380, tps: 180 },
  { model: "anthropic/claude-sonnet-5.5", provider: "anthropic", inP: 2, outP: 10, ttft: 900, tps: 70 },
  { model: "anthropic/claude-fable-5.2", provider: "anthropic", inP: 8, outP: 40, ttft: 1400, tps: 45 },
];

/** Small deterministic pseudo-random numbers, so the demo looks the same on every load. */
function rand(i: number): number {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
}

export function demoGateway(now: Date, keys: DemoKey[], created: Map<string, string>): GatewayView {
  const day = 86_400_000;
  const recent: GatewayView["recent"] = [];
  const daily: GatewayView["daily"] = [];
  let spend = 0;
  let baseline = 0;
  let requests = 0;
  let rescued = 0;
  let errors = 0;
  const ttfts: number[] = [];
  const byModel = new Map<string, { requests: number; errors: number; cost: number; ttft: number[]; tps: number }>();

  for (let d = 13; d >= 0; d--) {
    const n = 18 + Math.round(rand(d) * 30);
    let dayCost = 0;
    let daySave = 0;
    for (let i = 0; i < n; i++) {
      const seed = d * 100 + i;
      const r = rand(seed);
      const pick = r < 0.45 ? 0 : r < 0.62 ? 1 : r < 0.75 ? 2 : r < 0.95 ? 3 : 4;
      const m = MODELS[pick]!;
      const fromClaudeCode = rand(seed + 1) < 0.8;
      const input = Math.round((fromClaudeCode ? 18_000 : 1_500) * (0.5 + rand(seed + 2)));
      const cached = fromClaudeCode ? Math.round(input * 0.7) : 0;
      const output = Math.round(200 + rand(seed + 3) * 1400);
      const cost = ((input - cached) * m.inP + cached * m.inP * 0.1 + output * m.outP) / 1e6;
      const base = ((input - cached) * 2 + cached * 0.2 + output * 10) / 1e6;
      const failed = rand(seed + 4) < 0.02;
      const fellBack = !failed && rand(seed + 5) < 0.04;
      const ttft = Math.round(m.ttft * (0.6 + rand(seed + 6) * 0.9) + (fellBack ? 1200 : 0));
      requests++;
      if (failed) errors++;
      if (fellBack) rescued++;
      if (!failed) {
        spend += cost;
        baseline += base;
        dayCost += cost;
        daySave += base - cost;
        ttfts.push(ttft);
      }
      const g = byModel.get(m.model) ?? { requests: 0, errors: 0, cost: 0, ttft: [], tps: m.tps };
      g.requests++;
      if (failed) g.errors++;
      else {
        g.cost += cost;
        g.ttft.push(ttft);
      }
      byModel.set(m.model, g);
      if (d === 0 || (d === 1 && i > n - 10)) {
        const auto = fromClaudeCode || rand(seed + 7) < 0.5;
        recent.push({
          id: `gwr_demo_${seed}`,
          ts: new Date(now.getTime() - d * day - (n - i) * 7 * 60_000).toISOString(),
          clientKey: fromClaudeCode ? "claude-code" : "scripts",
          format: fromClaudeCode ? "anthropic" : "openai",
          requestedModel: auto ? "auto" : m.model,
          mode: auto ? "auto" : "explicit",
          routedModel: m.model,
          provider: fellBack ? "openrouter" : m.provider,
          skill: fromClaudeCode ? "coding" : "general",
          difficulty: pick + 1,
          reason: auto
            ? `${fromClaudeCode ? "coding" : "general"} difficulty ${pick + 1}: ${m.model} is the cheapest checked model that is good enough${fellBack ? `; ${m.provider} was overloaded, OpenRouter answered` : ""}`
            : `asked for ${m.model}`,
          stream: true,
          passthrough: (fromClaudeCode && m.provider === "anthropic") || (!fromClaudeCode && m.provider !== "anthropic"),
          status: failed ? 502 : 200,
          outcome: failed ? "error" : "ok",
          attempts: fellBack ? 2 : failed ? 3 : 1,
          ttftMs: failed ? null : ttft,
          latencyMs: failed ? 3100 : ttft + Math.round((output / m.tps) * 1000),
          inputTokens: failed ? 0 : input,
          outputTokens: failed ? 0 : output,
          cachedTokens: failed ? 0 : cached,
          costUsd: failed ? 0 : cost,
          simulated: false,
          baselineModel: "anthropic/claude-sonnet-5.5",
          baselineCostUsd: failed ? null : base,
          error: failed ? "all providers failed; last error: Google Gemini returned HTTP 503" : null,
        });
      }
    }
    daily.push({ day: new Date(now.getTime() - d * day).toISOString().slice(0, 10), requests: n, costUsd: dayCost, savingsUsd: daySave });
  }
  recent.sort((a, b) => b.ts.localeCompare(a.ts));
  const sorted = [...ttfts].sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] ?? null;

  const keyRows: GatewayView["keys"] = keys.map((k, i) => ({
    id: `gwk_demo_${i}`,
    name: k.name,
    prefix: created.get(k.name) ?? (k.name === "claude-code" ? "hpk-Qm3x..." : "hpk-7Lw0..."),
    createdAt: new Date(now.getTime() - (20 - i) * day).toISOString(),
    disabledAt: k.disabled ? new Date(now.getTime() - 3600_000).toISOString() : null,
    monthlyLimitUsd: k.monthlyLimitUsd,
    rpmLimit: k.name === "scripts" ? 30 : null,
    lastUsedAt: created.has(k.name) ? null : new Date(now.getTime() - 5 * 60_000).toISOString(),
    monthSpendUsd: created.has(k.name) ? 0 : k.name === "claude-code" ? spend * 0.86 : spend * 0.14,
    monthSimulatedUsd: 0,
    monthRequests: created.has(k.name) ? 0 : k.name === "claude-code" ? Math.round(requests * 0.8) : Math.round(requests * 0.2),
  }));

  return {
    enabled: true,
    url: "http://127.0.0.1:8788",
    simulated: false,
    claudeNames: "pass",
    savingsBaseline: "anthropic/claude-sonnet-5.5",
    monthlyUsd: 50,
    monthSpendUsd: spend,
    modelMapError: null,
    summary: {
      requests,
      ok: requests - errors,
      errors,
      rejected: 3,
      cancelled: 5,
      rescued,
      autoRouted: Math.round(requests * 0.85),
      spendUsd: spend,
      simulatedUsd: 0,
      baselineUsd: baseline,
      savingsUsd: baseline - spend,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      ttftP50Ms: pct(50),
      ttftP95Ms: pct(95),
      latencyP50Ms: pct(50) === null ? null : pct(50)! + 4200,
    },
    byModel: MODELS.map((m) => {
      const g = byModel.get(m.model)!;
      const s = [...g.ttft].sort((a, b) => a - b);
      return { model: m.model, provider: m.provider, requests: g.requests, errors: g.errors, costUsd: g.cost, ttftP50Ms: s[Math.floor(s.length / 2)] ?? null, outputTps: g.tps };
    }).sort((a, b) => b.requests - a.requests),
    byProvider: [
      { provider: "deepseek", attempts: 180, failures: 2, failureRate: 2 / 180, ttftP50Ms: 430, costUsd: spend * 0.12, lastError: null },
      { provider: "anthropic", attempts: 150, failures: 6, failureRate: 6 / 150, ttftP50Ms: 910, costUsd: spend * 0.6, lastError: `rate_limit at ${new Date(now.getTime() - 2 * day).toISOString()}` },
      { provider: "openai", attempts: 70, failures: 1, failureRate: 1 / 70, ttftP50Ms: 600, costUsd: spend * 0.13, lastError: null },
      { provider: "google", attempts: 55, failures: 5, failureRate: 5 / 55, ttftP50Ms: 390, costUsd: spend * 0.1, lastError: `server at ${new Date(now.getTime() - 3600_000 * 5).toISOString()}` },
      { provider: "openrouter", attempts: 14, failures: 0, failureRate: 0, ttftP50Ms: 1500, costUsd: spend * 0.05, lastError: null },
    ],
    daily,
    recent: recent.slice(0, 30),
    keys: keyRows,
    providers: [
      { name: "anthropic", label: "Anthropic", keyLabel: "anthropic:default", secretName: "ANTHROPIC_API_KEY", keyPresent: true, disabled: false, format: "anthropic", modelsServed: 2, docsUrl: "https://platform.claude.com/docs/en/about-claude/models/overview" },
      { name: "openai", label: "OpenAI", keyLabel: "openai:default", secretName: "OPENAI_API_KEY", keyPresent: true, disabled: false, format: "openai", modelsServed: 1, docsUrl: "https://platform.openai.com/docs/models" },
      { name: "google", label: "Google Gemini", keyLabel: "google:default", secretName: "GEMINI_API_KEY", keyPresent: true, disabled: false, format: "openai", modelsServed: 1, docsUrl: "https://ai.google.dev/gemini-api/docs/models" },
      { name: "deepseek", label: "DeepSeek", keyLabel: "deepseek:default", secretName: "DEEPSEEK_API_KEY", keyPresent: true, disabled: false, format: "openai", modelsServed: 1, docsUrl: "https://api-docs.deepseek.com/quick_start/pricing" },
      { name: "openrouter", label: "OpenRouter", keyLabel: "openrouter:default", secretName: "OPENROUTER_API_KEY", keyPresent: true, disabled: false, format: "openai", modelsServed: 6, docsUrl: "https://openrouter.ai/models" },
    ],
    health: [],
  };
}

/** The demo shows what making a key looks like, with a key that is obviously not real. */
export function demoCreatedKey(name: string, monthlyLimitUsd: number | null, now: Date): GatewayKeyCreated {
  const key = `hpk-DEMO${"x".repeat(28)}`;
  return {
    key,
    record: { id: `gwk_demo_${name}`, name, prefix: "hpk-DEMO...", createdAt: now.toISOString(), disabledAt: null, monthlyLimitUsd, rpmLimit: null, lastUsedAt: null },
  };
}
