/** What a job needs a model to be good at. Scores per skill come from Artificial Analysis data. */
export const SKILLS = ['general', 'reasoning', 'coding', 'extraction', 'image'] as const;
export type Skill = (typeof SKILLS)[number];

/** 1 = trivial (classify, reformat) ... 5 = frontier-hard (multi-step reasoning, tricky code). */
export type Difficulty = 1 | 2 | 3 | 4 | 5;

/**
 * Minimum skill score (0-100, where 100 = the best model in the rankings) a model needs for a job
 * of each difficulty. Cheapest model that clears the bar wins.
 */
export const REQUIRED_SCORE: Record<Difficulty, number> = { 1: 0, 2: 35, 3: 55, 4: 75, 5: 90 };

export const SKILL_LABELS: Record<Skill, string> = {
  general: 'Writing and everyday questions',
  reasoning: 'Planning and analysis',
  coding: 'Code',
  extraction: 'Reading and classifying text',
  image: 'Making images',
};

export function isSkill(s: string): s is Skill {
  return (SKILLS as readonly string[]).includes(s);
}

export function clampDifficulty(n: number): Difficulty {
  return Math.min(5, Math.max(1, Math.round(n))) as Difficulty;
}
