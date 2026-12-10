import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import type { Difficulty, Skill } from './types.js';

export interface AttemptRecord {
  runId: string;
  jobId: string;
  attempt: number;
  model: string;
  skill: Skill;
  difficulty: Difficulty;
  outcome: 'passed' | 'tests_failed' | 'model_failed';
  testsTotal: number;
  testsPassed: number;
  failedTests: string[];
  ttftMs?: number;
  latencyMs: number;
  simulated: boolean;
}

export interface EscalationSettings {
  /** Failure share at or above which a model is demoted for a skill, and a difficulty is bumped. */
  failureRate: number;
  /** Fewer attempts than this prove nothing either way. */
  minSamples: number;
  /** Only the most recent attempts count, so a model can recover after an upgrade. */
  window: number;
}

export interface ModelSkillStats {
  attempts: number;
  failures: number;
  failureRate: number | null;
}

/**
 * Remembers how every job attempt went and turns that into two signals for the selector:
 * - model penalty: a model that keeps failing tests for a skill scores lower for that skill;
 * - difficulty bump: when first tries at a skill and difficulty keep failing, the bar is raised so a
 *   stronger model is chosen from the start.
 */
export class OutcomeStats {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    readonly settings: EscalationSettings,
  ) {}

  record(a: AttemptRecord): void {
    this.db.run(
      `INSERT INTO agent_attempts (run_id, job_id, attempt, ts, model, skill, difficulty, outcome, tests_total, tests_passed,
         failed_tests, ttft_ms, latency_ms, simulated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      a.runId,
      a.jobId,
      a.attempt,
      this.clock.now().toISOString(),
      a.model,
      a.skill,
      a.difficulty,
      a.outcome,
      a.testsTotal,
      a.testsPassed,
      JSON.stringify(a.failedTests),
      a.ttftMs !== undefined ? Math.round(a.ttftMs) : null,
      Math.round(a.latencyMs),
      a.simulated,
    );
  }

  modelSkill(model: string, skill: Skill): ModelSkillStats {
    const rows = this.db.all<{ outcome: string }>(
      'SELECT outcome FROM agent_attempts WHERE model = ? AND skill = ? ORDER BY id DESC LIMIT ?',
      model,
      skill,
      this.settings.window,
    );
    const failures = rows.filter((r) => r.outcome !== 'passed').length;
    return { attempts: rows.length, failures, failureRate: rows.length ? failures / rows.length : null };
  }

  /** Score points to take off a model for a skill. 0 until there are enough samples. */
  penalty(model: string, skill: Skill): number {
    const s = this.modelSkill(model, skill);
    if (s.attempts < this.settings.minSamples || s.failureRate === null || s.failureRate < this.settings.failureRate) return 0;
    return Math.round(s.failureRate * 40);
  }

  /** Extra required score for a skill and difficulty, from how often FIRST tries failed. */
  bump(skill: Skill, difficulty: Difficulty): { points: number; firstTryFailureRate: number | null; samples: number } {
    const rows = this.db.all<{ outcome: string }>(
      'SELECT outcome FROM agent_attempts WHERE skill = ? AND difficulty = ? AND attempt = 1 ORDER BY id DESC LIMIT ?',
      skill,
      difficulty,
      this.settings.window,
    );
    if (rows.length < this.settings.minSamples) return { points: 0, firstTryFailureRate: rows.length ? rows.filter((r) => r.outcome !== 'passed').length / rows.length : null, samples: rows.length };
    const rate = rows.filter((r) => r.outcome !== 'passed').length / rows.length;
    const points = rate >= Math.min(0.95, this.settings.failureRate + 0.2) ? 20 : rate >= this.settings.failureRate ? 10 : 0;
    return { points, firstTryFailureRate: rate, samples: rows.length };
  }
}
