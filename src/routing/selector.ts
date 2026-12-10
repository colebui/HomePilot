import type { ModelAllowlist } from './allowlist.js';
import type { CatalogModel } from './catalog.js';
import type { OutcomeStats } from './outcomes.js';
import { REQUIRED_SCORE, type Difficulty, type Skill } from './types.js';

export interface SelectionRequest {
  skill: Skill;
  difficulty: Difficulty;
  /** Prefer quick first tokens over the very cheapest model (for chat-like jobs). */
  latencySensitive?: boolean;
  /** Models to leave out (for example ones that already failed this job). */
  exclude?: string[];
}

export interface Candidate {
  id: string;
  score: number;
  penalty: number;
  effectiveScore: number;
  /** USD per million blended tokens, or per image for image models. Lower is cheaper. */
  unitCost: number;
  eligible: boolean;
}

export interface Selection {
  skill: Skill;
  difficulty: Difficulty;
  primary: string;
  /** primary first, then stronger enabled models to escalate to, weakest first. */
  ladder: string[];
  requiredScore: number;
  bumpPoints: number;
  /** No enabled model reached the bar, so the strongest enabled one was used. */
  belowTarget: boolean;
  reason: string;
  candidates: Candidate[];
}

/**
 * Picks the cheapest enabled model that is good enough for a job, and lines up stronger ones to
 * escalate to if its answer fails the job's tests. Pure ranking: it never calls a model.
 */
export class ModelSelector {
  constructor(
    private readonly catalog: () => CatalogModel[],
    private readonly allowlist: ModelAllowlist,
    private readonly outcomes: OutcomeStats,
  ) {}

  select(req: SelectionRequest): Selection | undefined {
    const enabled = this.allowlist.enabledIds();
    const exclude = new Set(req.exclude ?? []);
    const kind = req.skill === 'image' ? 'image' : 'text';
    const bump = this.outcomes.bump(req.skill, req.difficulty);
    const required = Math.min(100, REQUIRED_SCORE[req.difficulty] + bump.points);

    const pool = this.catalog().filter((m) => m.kind === kind && enabled.has(m.id) && !exclude.has(m.id) && m.scores[req.skill] !== null);
    if (pool.length === 0) return undefined;

    const unitCost = (m: CatalogModel): number => (kind === 'image' ? (m.price.perImageUsd ?? m.blendedPerMTok / 100) : m.blendedPerMTok);
    const speed = (m: CatalogModel): number => m.bench.ttftS ?? m.bench.firstAnswerTokenS ?? 5;
    const rankKey = (m: CatalogModel): number => unitCost(m) * (req.latencySensitive ? 1 + speed(m) / 5 : 1);

    const candidates: Candidate[] = pool.map((m) => {
      const score = m.scores[req.skill]!;
      const penalty = this.outcomes.penalty(m.id, req.skill);
      const effectiveScore = score - penalty;
      return { id: m.id, score, penalty, effectiveScore, unitCost: unitCost(m), eligible: effectiveScore >= required };
    });
    const byId = new Map(pool.map((m) => [m.id, m]));

    const eligible = candidates.filter((c) => c.eligible).sort((a, b) => rankKey(byId.get(a.id)!) - rankKey(byId.get(b.id)!) || b.effectiveScore - a.effectiveScore);
    let primary: Candidate;
    let belowTarget = false;
    if (eligible.length) primary = eligible[0]!;
    else {
      primary = [...candidates].sort((a, b) => b.effectiveScore - a.effectiveScore || a.unitCost - b.unitCost)[0]!;
      belowTarget = true;
    }

    const stronger = candidates
      .filter((c) => c.id !== primary.id && c.effectiveScore > primary.effectiveScore)
      .sort((a, b) => a.effectiveScore - b.effectiveScore || a.unitCost - b.unitCost);
    // A same-strength alternative is kept as a fallback for provider errors when nothing is stronger.
    const peers = stronger.length
      ? []
      : candidates.filter((c) => c.id !== primary.id && c.effectiveScore === primary.effectiveScore).sort((a, b) => a.unitCost - b.unitCost).slice(0, 1);
    const ladder = [primary.id, ...stronger.map((c) => c.id), ...peers.map((c) => c.id)];

    const parts = [
      `${req.skill} difficulty ${req.difficulty} needs a score of ${required}${bump.points ? ` (raised ${bump.points} because ${Math.round((bump.firstTryFailureRate ?? 0) * 100)}% of recent first tries failed)` : ''}`,
      belowTarget
        ? `no enabled model reaches it, so the strongest enabled one (${primary.id}, ${primary.effectiveScore}) was chosen`
        : `${primary.id} is the cheapest enabled model that does (score ${primary.effectiveScore}${primary.penalty ? `, ${primary.penalty} off for failed tests` : ''})`,
    ];
    return {
      skill: req.skill,
      difficulty: req.difficulty,
      primary: primary.id,
      ladder,
      requiredScore: required,
      bumpPoints: bump.points,
      belowTarget,
      reason: parts.join('; '),
      candidates: candidates.sort((a, b) => b.effectiveScore - a.effectiveScore),
    };
  }
}
