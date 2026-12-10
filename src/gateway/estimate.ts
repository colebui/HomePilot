import { clampDifficulty, isSkill, type Difficulty, type Skill } from '../routing/types.js';
import { estimateTokens, requestText, type IRRequest } from './ir.js';

export interface RouteHints {
  /** From the model name, e.g. "auto:coding". */
  skill?: Skill;
  /** From the x-homepilot-difficulty header. */
  difficulty?: Difficulty;
  /** From a Claude model name in "route" mode: haiku 1, sonnet 3, opus 4, fable 5. */
  tierDifficulty?: Difficulty;
  /** Claude Code's x-claude-code-request-class header: main, subagent, compaction, auxiliary... */
  requestClass?: string;
}

export interface Estimate {
  skill: Skill;
  difficulty: Difficulty;
  promptTokens: number;
  /** Why, in a few words each, for the route log. */
  signals: string[];
}

const CODING_TOOLS = /^(bash|shell|terminal|exec|run|edit|multiedit|write|read|grep|glob|ls|apply_patch|str_replace|str_replace_based_edit_tool|notebookedit|todowrite|create_file|view)$/i;
const CODE_TEXT = /```|\b(function|const|class|def|import|return|stack ?trace|traceback|typeerror|exception|compile|npm|pip|git|regex|sql|typescript|python|rust|golang|java|kotlin|swift|bug|refactor|unit tests?)\b/i;
const EXTRACT_TEXT = /\b(extract|parse|classify|categori[sz]e|tag|label|convert to json|fill (in|out) (the )?fields?)\b/i;
const REASON_TEXT = /\b(prove|proof|solve|equation|probability|math|logic puzzle|step[- ]by[- ]step|derive|optimi[sz]e|plan a|trade-?offs?)\b/i;
const HARD_TEXT = /\b(architect(ure)?|design (a|the) system|refactor|migrate|race condition|deadlock|concurren|security|vulnerab|performance|distributed|prove|formal|edge cases|from scratch)\b/i;
const EASY_TEXT = /\b(title|summari[sz]e|translate|rephrase|rewrite|fix (the )?typo|spell|one word|yes or no|hello|hi|thanks?|what is|rename)\b/i;

/**
 * Guesses the skill and difficulty of a request without calling a model, so routing adds no
 * latency or cost. Explicit hints win over guesses. It is deliberately simple: the selector's
 * failure-driven escalation corrects a model that keeps getting picked for work it can't do.
 */
export function estimateRequest(ir: IRRequest, hints: RouteHints = {}): Estimate {
  const signals: string[] = [];
  const text = requestText(ir);
  const promptTokens = estimateTokens(ir);
  // Agent harnesses (Claude Code) wrap reminders around the user's words; judge the words.
  const ask = stripReminders(text.lastUser) || text.all.slice(-4000);
  const harness = ir.tools.filter((t) => CODING_TOOLS.test(t.name)).length >= 2;
  // Conversation size without the fixed system prompt and tool list, which a harness sends every turn.
  const conversationTokens = Math.max(0, promptTokens - Math.ceil((text.system.length + JSON.stringify(ir.tools).length) / 4));

  let skill: Skill;
  if (hints.skill && isSkill(hints.skill)) {
    skill = hints.skill;
    signals.push(`skill ${skill} requested`);
  } else if (harness || ir.tools.some((t) => CODING_TOOLS.test(t.name)) || CODE_TEXT.test(ask)) {
    skill = 'coding';
    signals.push(harness ? 'coding agent' : ir.tools.length ? 'coding tools' : 'code in prompt');
  } else if (ir.json || EXTRACT_TEXT.test(ask)) {
    skill = 'extraction';
    signals.push(ir.json ? 'JSON answer' : 'extraction words');
  } else if (REASON_TEXT.test(ask)) {
    skill = 'reasoning';
    signals.push('reasoning words');
  } else {
    skill = 'general';
  }

  // Side requests (titles, summaries, classifiers) are easy whatever the conversation looks like.
  if (hints.requestClass === 'auxiliary') {
    signals.push('side request');
    return { skill: skill === 'coding' ? 'general' : skill, difficulty: 1, promptTokens, signals };
  }
  if (hints.requestClass === 'compaction') {
    signals.push('compaction');
    return { skill: 'general', difficulty: 2, promptTokens, signals };
  }

  if (hints.difficulty !== undefined) {
    signals.push(`difficulty ${hints.difficulty} requested`);
    return { skill, difficulty: hints.difficulty, promptTokens, signals };
  }

  // A coding agent's main turn needs a capable model even for small asks: it edits real files.
  let d = hints.tierDifficulty ?? (harness ? 3 : 2);
  if (hints.tierDifficulty !== undefined) signals.push(`asked for a level-${hints.tierDifficulty} model`);
  const adjust = (by: number, why: string): void => {
    d += by;
    signals.push(why);
  };
  const short = ask.length < 300;
  if (hints.tierDifficulty === undefined) {
    if (conversationTokens > 100_000) adjust(2, 'very long conversation');
    else if (conversationTokens > 30_000) adjust(1, 'long conversation');
    if (!harness && ir.tools.length > 5) adjust(1, `${ir.tools.length} tools`);
    if (HARD_TEXT.test(ask)) adjust(1, 'hard-task words');
    else if (short && EASY_TEXT.test(ask)) adjust(-1, 'short, simple ask');
    if ((ir.thinking?.budgetTokens ?? 0) >= 24_000) adjust(1, 'large thinking budget');
  } else if (HARD_TEXT.test(ask) && hints.tierDifficulty < 5) {
    adjust(1, 'hard-task words');
  }
  if (hints.requestClass === 'subagent' && d > 1) adjust(-1, 'sub-agent turn');
  return { skill, difficulty: clampDifficulty(d), promptTokens, signals };
}

/** Drops <system-reminder> blocks that agent harnesses add to user turns. */
export function stripReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ').replace(/\s+/g, ' ').trim();
}

/** "haiku" in a Claude model name means level 1, and so on. Undefined for other names. */
export function claudeTier(model: string): Difficulty | undefined {
  const m = model.toLowerCase();
  if (!m.includes('claude')) return undefined;
  if (m.includes('haiku')) return 1;
  if (m.includes('sonnet')) return 3;
  if (m.includes('opus')) return 4;
  if (m.includes('fable')) return 5;
  return undefined;
}
