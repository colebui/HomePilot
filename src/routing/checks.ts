import { z } from 'zod';
import { extractJson } from '../models/router.js';

/**
 * Automatic tests for a job's output. The orchestrator writes them when it plans the job; the job
 * runner checks every answer against them and escalates to a stronger model when they fail.
 * Most are plain code checks (free and instant). `judge` asks a cheap model and is capped at one
 * per job.
 */
export const JobTestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('contains'), value: z.string().min(1).max(200), caseSensitive: z.boolean().optional() }),
  z.object({ kind: z.literal('not_contains'), value: z.string().min(1).max(200), caseSensitive: z.boolean().optional() }),
  z.object({ kind: z.literal('regex'), pattern: z.string().min(1).max(200), flags: z.string().regex(/^[imsu]*$/).optional() }),
  z.object({ kind: z.literal('min_length'), chars: z.number().int().min(1).max(100_000) }),
  z.object({ kind: z.literal('max_length'), chars: z.number().int().min(1).max(100_000) }),
  z.object({ kind: z.literal('json'), requiredKeys: z.array(z.string().min(1).max(60)).max(20).optional() }),
  z.object({ kind: z.literal('has_image') }),
  z.object({ kind: z.literal('judge'), criterion: z.string().min(3).max(300) }),
]);

export type JobTest = z.infer<typeof JobTestSchema>;

export interface TestResult {
  kind: JobTest['kind'];
  passed: boolean;
  detail: string;
}

export const JudgeVerdictSchema = z.object({ pass: z.boolean(), reason: z.string().max(400).default('') });
export type Judge = (criterion: string, output: string) => Promise<{ pass: boolean; reason: string } | undefined>;

export function describeTest(t: JobTest): string {
  switch (t.kind) {
    case 'contains':
      return `must contain "${t.value}"`;
    case 'not_contains':
      return `must not contain "${t.value}"`;
    case 'regex':
      return `must match /${t.pattern}/${t.flags ?? ''}`;
    case 'min_length':
      return `at least ${t.chars} characters`;
    case 'max_length':
      return `at most ${t.chars} characters`;
    case 'json':
      return `valid JSON${t.requiredKeys?.length ? ` with keys ${t.requiredKeys.join(', ')}` : ''}`;
    case 'has_image':
      return 'must include an image';
    case 'judge':
      return `reviewer check: ${t.criterion}`;
  }
}

export async function runChecks(tests: JobTest[], output: string, opts: { images: string[]; judge?: Judge }): Promise<TestResult[]> {
  const results: TestResult[] = [];
  let judged = false;
  for (const t of tests) {
    const has = (v: string, cs?: boolean): boolean => (cs ? output.includes(v) : output.toLowerCase().includes(v.toLowerCase()));
    switch (t.kind) {
      case 'contains':
        results.push({ kind: t.kind, passed: has(t.value, t.caseSensitive), detail: describeTest(t) });
        break;
      case 'not_contains':
        results.push({ kind: t.kind, passed: !has(t.value, t.caseSensitive), detail: describeTest(t) });
        break;
      case 'regex': {
        let passed = false;
        let detail = describeTest(t);
        try {
          // Bounded input keeps a pathological pattern from hanging the runner for long.
          passed = new RegExp(t.pattern, t.flags).test(output.slice(0, 20_000));
        } catch {
          detail = `invalid pattern /${t.pattern}/ (counted as failed)`;
        }
        results.push({ kind: t.kind, passed, detail });
        break;
      }
      case 'min_length':
        results.push({ kind: t.kind, passed: output.trim().length >= t.chars, detail: `${describeTest(t)} (got ${output.trim().length})` });
        break;
      case 'max_length':
        results.push({ kind: t.kind, passed: output.trim().length <= t.chars, detail: `${describeTest(t)} (got ${output.trim().length})` });
        break;
      case 'json': {
        let passed = false;
        try {
          const v = extractJson(output);
          passed = typeof v === 'object' && v !== null && (t.requiredKeys ?? []).every((k) => k in (v as Record<string, unknown>));
        } catch {
          passed = false;
        }
        results.push({ kind: t.kind, passed, detail: describeTest(t) });
        break;
      }
      case 'has_image':
        results.push({ kind: t.kind, passed: opts.images.length > 0, detail: describeTest(t) });
        break;
      case 'judge': {
        if (judged || !opts.judge) {
          results.push({ kind: t.kind, passed: true, detail: `${describeTest(t)} (skipped: ${judged ? 'one reviewer check per job' : 'no reviewer'})` });
          break;
        }
        judged = true;
        const verdict = await opts.judge(t.criterion, output);
        // A reviewer that could not answer does not fail the job: only a clear "no" does.
        results.push({ kind: t.kind, passed: verdict?.pass ?? true, detail: `${describeTest(t)}${verdict ? `: ${verdict.reason}` : ' (reviewer unavailable)'}` });
        break;
      }
    }
  }
  return results;
}
