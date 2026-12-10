import type { MockProvider, MockReply } from '../models/mock.js';
import type { ModelRequest } from '../models/types.js';
import type { CatalogModel } from './catalog.js';
import type { JobTest } from './checks.js';
import { JOB_MARKER, JUDGE_MARKER, PLANNER_MARKER } from './orchestrator.js';
import { isSkill, REQUIRED_SCORE, clampDifficulty } from './types.js';

/**
 * Teaches the offline mock provider to play the orchestrator, the agents and the reviewer, so the
 * whole routing system can be run and demoed with no API key and no cost. Weaker models fail their
 * tests more often (deterministically), so escalation shows up the way it would for real.
 * Everything it returns is simulated and recorded as such.
 */

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

const IMAGE_SVG =
  'data:image/svg+xml;base64,' +
  Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="12" fill="#4f46e5"/><circle cx="32" cy="32" r="14" fill="#fff"/></svg>').toString('base64');

function demoPlan(request: string): object {
  const r = request.toLowerCase();
  const jobs: object[] = [];
  if (/\b(image|picture|logo|icon|poster|draw|illustration)\b/.test(r)) {
    jobs.push({ id: 'image', title: 'Make the image', skill: 'image', difficulty: 3, instructions: `Create an image for: ${request}`, dependsOn: [], tests: [{ kind: 'has_image' }] });
  }
  if (/\b(code|script|function|regex|sql|python|typescript|bug)\b/.test(r)) {
    jobs.push({
      id: 'code',
      title: 'Write the code',
      skill: 'coding',
      difficulty: 4,
      instructions: `Write working code for: ${request}. Include a short usage example.`,
      dependsOn: [],
      tests: [{ kind: 'contains', value: '```' }, { kind: 'min_length', chars: 120 }],
    });
  }
  if (/\b(plan|trip|itinerary|compare|research|budget|schedule|week)\b/.test(r) || jobs.length === 0) {
    jobs.push({
      id: 'research',
      title: 'Work out the options',
      skill: 'reasoning',
      difficulty: 3,
      instructions: `List the realistic options and trade-offs for: ${request}`,
      dependsOn: [],
      tests: [{ kind: 'min_length', chars: 200 }, { kind: 'contains', value: 'option' }],
    });
    jobs.push({
      id: 'draft',
      title: 'Write the recommendation',
      skill: 'general',
      difficulty: 2,
      instructions: 'Using the options, write a short recommendation with next steps.',
      dependsOn: ['research'],
      tests: [{ kind: 'min_length', chars: 120 }, { kind: 'contains', value: 'next step' }, { kind: 'judge', criterion: 'Gives one clear recommendation' }],
    });
  }
  return { summary: `Handle: ${request.slice(0, 120)}`, final: jobs.length > 1 ? 'synthesize' : 'last', jobs };
}

function between(prompt: string, start: string, end?: string): string {
  const i = prompt.indexOf(start);
  if (i < 0) return '';
  const rest = prompt.slice(i + start.length);
  const j = end ? rest.indexOf(end) : -1;
  return (j >= 0 ? rest.slice(0, j) : rest).trim();
}

/** Produce text that passes the listed tests (or, when the model "fails", text that does not). */
function answerFor(tests: JobTest[], title: string, pass: boolean): string {
  if (!pass) return 'Sorry, I could not finish this.';
  const json = tests.find((t) => t.kind === 'json');
  if (json && json.kind === 'json') {
    return JSON.stringify(Object.fromEntries((json.requiredKeys ?? ['result']).map((k) => [k, `demo ${k}`])));
  }
  const lines = [`${title} (simulated answer from the offline demo model).`];
  for (const t of tests) if (t.kind === 'contains') lines.push(`This covers ${t.caseSensitive ? t.value : t.value.toLowerCase()} as asked.`);
  if (tests.some((t) => t.kind === 'contains' && t.value === '```')) lines.push('```ts\nexport const add = (a: number, b: number): number => a + b;\n```');
  const min = Math.max(0, ...tests.map((t) => (t.kind === 'min_length' ? t.chars : 0)));
  const filler = 'Each option was weighed on cost, time and effort, and the next step is listed at the end.';
  while (lines.join('\n').length < min + 10) lines.push(filler);
  lines.push('NOTE: demo agents share notes like this one with later jobs.');
  return lines.join('\n');
}

export function installDemoAgent(provider: MockProvider, catalog: () => CatalogModel[]): MockProvider {
  const timing = (model: string, outTokens: number): { ttftMs: number; totalMs: number } => {
    const m = catalog().find((c) => c.id === model);
    const ttft = Math.round(Math.min(4000, (m?.bench.ttftS ?? (m?.bench.firstAnswerTokenS ?? 20) / 20) * 1000) || 600);
    const tps = m?.bench.outputTps ?? 90;
    return { ttftMs: ttft, totalMs: ttft + Math.round((outTokens / tps) * 1000) };
  };
  const reply = (req: ModelRequest, text: string, extra: Partial<Extract<MockReply, { text: string }>> = {}): MockReply => {
    const out = Math.max(1, Math.ceil(text.length / 4));
    return { text, ...timing(req.model, out), ...extra };
  };

  return provider.wrapDefault((req, next) => {
    const system = req.system ?? '';
    if (system.startsWith(PLANNER_MARKER)) return reply(req, JSON.stringify(demoPlan(between(req.prompt, 'REQUEST:', '\n\nLimits:'))));
    if (system.startsWith(JUDGE_MARKER)) return reply(req, JSON.stringify({ pass: true, reason: 'meets the criterion (simulated review)' }));
    if (system.startsWith(JOB_MARKER)) {
      const skillRaw = /^SKILL: (\w+)$/m.exec(req.prompt)?.[1] ?? 'general';
      const skill = isSkill(skillRaw) ? skillRaw : 'general';
      const difficulty = clampDifficulty(Number(/^DIFFICULTY: (\d)$/m.exec(req.prompt)?.[1] ?? 3));
      let tests: JobTest[] = [];
      try {
        tests = JSON.parse(between(req.prompt, 'ACCEPTANCE TESTS (your answer is checked automatically):\n```json', '\n```')) as JobTest[];
      } catch {
        tests = [];
      }
      const title = /^YOUR JOB \([^)]*\): (.+)$/m.exec(req.prompt)?.[1] ?? 'Job';
      const score = catalog().find((c) => c.id === req.model)?.scores[skill] ?? 50;
      // Comfortably above the bar: usually passes. Below it: usually fails. Deterministic per prompt.
      const p = Math.max(0.05, Math.min(0.97, 0.55 + (score - REQUIRED_SCORE[difficulty]) / 40));
      const pass = hash(`${req.model}|${req.prompt}`) < p;
      if (skill === 'image') return reply(req, pass ? 'Here is the image.' : 'I could not make that image.', pass ? { images: [IMAGE_SVG] } : {});
      return reply(req, answerFor(tests, title, pass));
    }
    return next(req);
  });
}
