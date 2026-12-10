import type { Db } from '../db/database.js';

export interface GatewaySummary {
  requests: number;
  ok: number;
  errors: number;
  rejected: number;
  cancelled: number;
  /** Requests that succeeded only after another provider or model failed first. */
  rescued: number;
  autoRouted: number;
  spendUsd: number;
  simulatedUsd: number;
  /** What the same answers would have cost on the yardstick model (the one asked for, or the savings baseline). */
  baselineUsd: number;
  savingsUsd: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  ttftP50Ms: number | null;
  ttftP95Ms: number | null;
  latencyP50Ms: number | null;
}

export interface GatewayModelRow {
  model: string;
  provider: string;
  requests: number;
  errors: number;
  costUsd: number;
  ttftP50Ms: number | null;
  outputTps: number | null;
}

export interface GatewayProviderRow {
  provider: string;
  attempts: number;
  failures: number;
  failureRate: number;
  ttftP50Ms: number | null;
  costUsd: number;
  lastError: string | null;
}

export interface GatewayRequestRow {
  id: string;
  ts: string;
  clientKey: string | null;
  format: 'openai' | 'anthropic';
  requestedModel: string;
  mode: 'auto' | 'explicit' | null;
  routedModel: string | null;
  provider: string | null;
  skill: string | null;
  difficulty: number | null;
  reason: string | null;
  stream: boolean;
  passthrough: boolean;
  status: number;
  outcome: 'ok' | 'error' | 'rejected' | 'cancelled';
  attempts: number;
  ttftMs: number | null;
  latencyMs: number | null;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  costUsd: number;
  simulated: boolean;
  baselineModel: string | null;
  baselineCostUsd: number | null;
  error: string | null;
}

export function percentile(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx]!);
}

interface ReqRow {
  id: string;
  ts: string;
  client_key: string | null;
  client_format: 'openai' | 'anthropic';
  requested_model: string;
  mode: 'auto' | 'explicit' | null;
  routed_model: string | null;
  provider: string | null;
  skill: string | null;
  difficulty: number | null;
  route_reason: string | null;
  stream: number;
  passthrough: number;
  status: number;
  outcome: GatewayRequestRow['outcome'];
  attempts: number;
  ttft_ms: number | null;
  latency_ms: number | null;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  cost_usd: number;
  simulated: number;
  baseline_model: string | null;
  baseline_cost_usd: number | null;
  error: string | null;
}

const toRow = (r: ReqRow): GatewayRequestRow => ({
  id: r.id,
  ts: r.ts,
  clientKey: r.client_key,
  format: r.client_format,
  requestedModel: r.requested_model,
  mode: r.mode,
  routedModel: r.routed_model,
  provider: r.provider,
  skill: r.skill,
  difficulty: r.difficulty,
  reason: r.route_reason,
  stream: r.stream === 1,
  passthrough: r.passthrough === 1,
  status: r.status,
  outcome: r.outcome,
  attempts: r.attempts,
  ttftMs: r.ttft_ms,
  latencyMs: r.latency_ms,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  cachedTokens: r.cached_tokens,
  costUsd: r.cost_usd,
  simulated: r.simulated === 1,
  baselineModel: r.baseline_model,
  baselineCostUsd: r.baseline_cost_usd,
  error: r.error,
});

/** Read-only analytics over gateway_requests and the gateway's llm_calls. No prompt text exists to leak. */
export class GatewayStats {
  constructor(private readonly db: Db) {}

  summary(fromIso: string): GatewaySummary {
    const rows = this.db.all<ReqRow>('SELECT * FROM gateway_requests WHERE ts >= ?', fromIso);
    const ok = rows.filter((r) => r.outcome === 'ok');
    const withBaseline = ok.filter((r) => r.baseline_cost_usd !== null);
    const baselineUsd = withBaseline.reduce((s, r) => s + (r.baseline_cost_usd ?? 0), 0);
    const baselineSpend = withBaseline.reduce((s, r) => s + r.cost_usd, 0);
    return {
      requests: rows.length,
      ok: ok.length,
      errors: rows.filter((r) => r.outcome === 'error').length,
      rejected: rows.filter((r) => r.outcome === 'rejected').length,
      cancelled: rows.filter((r) => r.outcome === 'cancelled').length,
      rescued: ok.filter((r) => r.attempts > 1).length,
      autoRouted: rows.filter((r) => r.mode === 'auto').length,
      spendUsd: rows.filter((r) => !r.simulated).reduce((s, r) => s + r.cost_usd, 0),
      simulatedUsd: rows.filter((r) => r.simulated).reduce((s, r) => s + r.cost_usd, 0),
      baselineUsd,
      savingsUsd: baselineUsd - baselineSpend,
      inputTokens: ok.reduce((s, r) => s + r.input_tokens, 0),
      outputTokens: ok.reduce((s, r) => s + r.output_tokens, 0),
      cachedTokens: ok.reduce((s, r) => s + r.cached_tokens, 0),
      ttftP50Ms: percentile(ok.filter((r) => r.ttft_ms !== null).map((r) => r.ttft_ms!), 50),
      ttftP95Ms: percentile(ok.filter((r) => r.ttft_ms !== null).map((r) => r.ttft_ms!), 95),
      latencyP50Ms: percentile(ok.filter((r) => r.latency_ms !== null).map((r) => r.latency_ms!), 50),
    };
  }

  byModel(fromIso: string): GatewayModelRow[] {
    const calls = this.db.all<{ model: string; provider: string; outcome: string; cost_usd: number; ttft_ms: number | null; output_tps: number | null }>(
      "SELECT model, provider, outcome, cost_usd, ttft_ms, output_tps FROM llm_calls WHERE workflow = 'gateway' AND ts >= ?",
      fromIso,
    );
    const groups = new Map<string, typeof calls>();
    for (const c of calls) {
      const k = `${c.model}|${c.provider}`;
      groups.set(k, [...(groups.get(k) ?? []), c]);
    }
    return [...groups.entries()]
      .map(([k, list]) => {
        const [model, provider] = k.split('|') as [string, string];
        const ok = list.filter((c) => c.outcome === 'ok');
        const tps = ok.filter((c) => c.output_tps !== null).map((c) => c.output_tps!);
        return {
          model,
          provider,
          requests: list.length,
          errors: list.length - ok.length,
          costUsd: list.reduce((s, c) => s + c.cost_usd, 0),
          ttftP50Ms: percentile(ok.filter((c) => c.ttft_ms !== null).map((c) => c.ttft_ms!), 50),
          outputTps: tps.length ? Math.round(tps.reduce((s, v) => s + v, 0) / tps.length) : null,
        };
      })
      .sort((a, b) => b.requests - a.requests);
  }

  byProvider(fromIso: string): GatewayProviderRow[] {
    const calls = this.db.all<{ provider: string; outcome: string; error_category: string | null; cost_usd: number; ttft_ms: number | null; ts: string }>(
      "SELECT provider, outcome, error_category, cost_usd, ttft_ms, ts FROM llm_calls WHERE workflow = 'gateway' AND ts >= ? ORDER BY ts",
      fromIso,
    );
    const groups = new Map<string, typeof calls>();
    for (const c of calls) groups.set(c.provider, [...(groups.get(c.provider) ?? []), c]);
    return [...groups.entries()]
      .map(([provider, list]) => {
        const failures = list.filter((c) => c.outcome !== 'ok');
        const lastFail = failures[failures.length - 1];
        return {
          provider,
          attempts: list.length,
          failures: failures.length,
          failureRate: list.length ? failures.length / list.length : 0,
          ttftP50Ms: percentile(list.filter((c) => c.outcome === 'ok' && c.ttft_ms !== null).map((c) => c.ttft_ms!), 50),
          costUsd: list.reduce((s, c) => s + c.cost_usd, 0),
          lastError: lastFail ? `${lastFail.error_category ?? 'error'} at ${lastFail.ts}` : null,
        };
      })
      .sort((a, b) => b.attempts - a.attempts);
  }

  daily(fromIso: string): { day: string; requests: number; costUsd: number; savingsUsd: number }[] {
    return this.db
      .all<{ day: string; n: number; cost: number; base: number | null; base_cost: number }>(
        `SELECT substr(ts, 1, 10) AS day, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS cost,
                SUM(CASE WHEN outcome = 'ok' THEN baseline_cost_usd END) AS base,
                COALESCE(SUM(CASE WHEN outcome = 'ok' AND baseline_cost_usd IS NOT NULL THEN cost_usd END), 0) AS base_cost
         FROM gateway_requests WHERE ts >= ? GROUP BY day ORDER BY day`,
        fromIso,
      )
      .map((r) => ({ day: r.day, requests: r.n, costUsd: r.cost, savingsUsd: (r.base ?? 0) - r.base_cost }));
  }

  recent(limit = 40): GatewayRequestRow[] {
    return this.db.all<ReqRow>('SELECT * FROM gateway_requests ORDER BY ts DESC, rowid DESC LIMIT ?', limit).map(toRow);
  }
}
