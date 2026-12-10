import type { AgentRun, RoutingModel, Skill } from "./homepilot/schemas";

/** Pure helpers for the Models and Agent pages. */

export const SKILL_SHORT: Record<Skill, string> = { general: "Writing", reasoning: "Reasoning", coding: "Code", extraction: "Reading", image: "Images" };

export const STATUS_TONE = { running: "accent", succeeded: "good", partial: "warning", failed: "critical", budget: "warning" } as const;
export const STATUS_LABEL = { running: "Running", succeeded: "Done", partial: "Partly done", failed: "Failed", budget: "Hit the cost cap" } as const;

/** Unit price as shown: per image for image models, blended per million tokens otherwise. */
export function unitPrice(m: RoutingModel): { value: number; unit: string } {
  if (m.kind === "image" && m.price.perImageUsd !== null) return { value: m.price.perImageUsd, unit: "/image" };
  return { value: m.blendedPerMTok, unit: "/M tokens" };
}

/** The headline score for a model: its best skill. */
export function bestScore(m: RoutingModel): number {
  return Math.max(...Object.values(m.scores).map((v) => v ?? -1));
}

/** Enabled first, then strongest first. */
export function sortModels(models: RoutingModel[]): RoutingModel[] {
  return [...models].sort((a, b) => Number(b.enabled) - Number(a.enabled) || bestScore(b) - bestScore(a) || a.id.localeCompare(b.id));
}

/**
 * Which enabled model the router would choose for a skill and difficulty, mirroring the service's
 * selector (cheapest enabled model whose score, minus any test-failure penalty, clears the bar).
 * Shown as a preview only; the service makes the real choice and also raises the bar when first
 * tries keep failing.
 */
export function previewPick(models: RoutingModel[], skill: Skill, required: number): { id: string; belowTarget: boolean } | null {
  const kind = skill === "image" ? "image" : "text";
  const pool = models
    .filter((m) => m.enabled && m.kind === kind && m.scores[skill] !== null)
    .map((m) => ({ m, eff: (m.scores[skill] ?? 0) - m.penalties[skill], cost: unitPrice(m).value }));
  if (!pool.length) return null;
  const ok = pool.filter((p) => p.eff >= required).sort((a, b) => a.cost - b.cost || b.eff - a.eff);
  if (ok.length) return { id: ok[0]!.m.id, belowTarget: false };
  const best = pool.sort((a, b) => b.eff - a.eff || a.cost - b.cost)[0]!;
  return { id: best.m.id, belowTarget: true };
}

export interface RunStats {
  runs: number;
  succeeded: number;
  successRate: number | null;
  escalationRate: number | null;
  avgCostUsd: number | null;
  totalCostUsd: number;
}

export function runStats(runs: AgentRun[]): RunStats {
  const done = runs.filter((r) => r.status !== "running");
  const succeeded = done.filter((r) => r.status === "succeeded").length;
  const jobs = done.reduce((s, r) => s + r.jobs, 0);
  const total = done.reduce((s, r) => s + r.costUsd, 0);
  return {
    runs: runs.length,
    succeeded,
    successRate: done.length ? succeeded / done.length : null,
    escalationRate: jobs ? done.reduce((s, r) => s + r.escalations, 0) / jobs : null,
    avgCostUsd: done.length ? total / done.length : null,
    totalCostUsd: total,
  };
}
