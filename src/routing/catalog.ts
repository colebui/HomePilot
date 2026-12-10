import { matchRow, type Rankings } from './rankings.js';
import { SKILLS, type Skill } from './types.js';

export type ScoreSource = 'aa' | 'aa_coding_agent' | 'estimated' | 'tier_default' | 'none';

export interface CatalogModel {
  id: string;
  label: string;
  kind: 'text' | 'image';
  idVerified: boolean;
  note?: string;
  /** 0-100 per skill, where 100 = the best model in the rankings. null = cannot do this skill. */
  scores: Record<Skill, number | null>;
  scoreSource: Record<Skill, ScoreSource>;
  /** Raw benchmark values, for display. */
  bench: {
    aaName: string | null;
    intelligenceIndex: number | null;
    codingAgentIndex: number | null;
    codingAgent: string | null;
    imageElo: number | null;
    imageRank: number | null;
    ttftS: number | null;
    firstAnswerTokenS: number | null;
    outputTps: number | null;
    costPerTaskUsd: number | null;
    timePerTaskMin: number | null;
    contextWindow: number | null;
  };
  price: { inputPerMTok: number; outputPerMTok: number; perImageUsd: number | null };
  /** (3 x input + output) / 4, USD per million tokens: Artificial Analysis's usual blend. */
  blendedPerMTok: number;
  /** Comes from the configured fast/balanced/premium lists, not the rankings file. */
  fromConfig: boolean;
}

export interface TierLists {
  fast: string[];
  balanced: string[];
  premium: string[];
}

/** When a configured model has no benchmark row, its tier stands in for a score. */
const TIER_DEFAULT_SCORE = { fast: 35, balanced: 60, premium: 85 } as const;

const IMAGE_FLOOR_ELO = 700;

function emptyScores(): Record<Skill, number | null> {
  return Object.fromEntries(SKILLS.map((s) => [s, null])) as Record<Skill, number | null>;
}
function emptySources(): Record<Skill, ScoreSource> {
  return Object.fromEntries(SKILLS.map((s) => [s, 'none'])) as Record<Skill, ScoreSource>;
}

/**
 * Join the catalog (OpenRouter ids we may route to) with the benchmark rows, and add any model from
 * the configured tier lists that the catalog does not know. Prices come from the live price book
 * when it has the model (it is refreshed by `homepilot models sync`), else from the catalog.
 */
export function buildCatalog(
  rankings: Rankings,
  opts: { tiers: TierLists; livePrice?: (id: string) => { inputPerMTok: number; outputPerMTok: number } | undefined },
): CatalogModel[] {
  const maxIi = Math.max(1, ...rankings.llm.map((r) => r.intelligenceIndex ?? 0));
  const maxCoding = Math.max(1, ...rankings.codingAgents.map((r) => r.index ?? 0));
  const maxElo = Math.max(IMAGE_FLOOR_ELO + 1, ...rankings.textToImage.map((r) => r.elo));
  const pct = (v: number, max: number): number => Math.round(Math.max(0, Math.min(100, (v / max) * 100)));

  const out: CatalogModel[] = [];
  for (const entry of rankings.catalog) {
    const scores = emptyScores();
    const sources = emptySources();
    const live = opts.livePrice?.(entry.id);
    const price = {
      inputPerMTok: live?.inputPerMTok ?? entry.price.inputPerMTok,
      outputPerMTok: live?.outputPerMTok ?? entry.price.outputPerMTok,
      perImageUsd: entry.price.perImageUsd ?? null,
    };
    const bench: CatalogModel['bench'] = {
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
      contextWindow: null,
    };

    if (entry.kind === 'text') {
      const row = matchRow(rankings.llm, entry.aa, entry.label, (r) => r.intelligenceIndex ?? 0);
      if (row) {
        Object.assign(bench, {
          aaName: row.name,
          intelligenceIndex: row.intelligenceIndex ?? null,
          ttftS: row.ttftS ?? null,
          firstAnswerTokenS: row.firstAnswerTokenS ?? null,
          outputTps: row.outputTps ?? null,
          costPerTaskUsd: row.costPerTaskUsd ?? null,
          timePerTaskMin: row.timePerTaskMin ?? null,
          contextWindow: row.contextWindow ?? null,
        });
      }
      const ii = bench.intelligenceIndex;
      if (ii != null) {
        const s = pct(ii, maxIi);
        for (const k of ['general', 'reasoning', 'extraction'] as const) {
          scores[k] = s;
          sources[k] = 'aa';
        }
      }
      const name = entry.codingAgent;
      const coding = name
        ? rankings.codingAgents
            .filter((c) => c.index != null && c.model.toLowerCase() === name.toLowerCase())
            .sort((a, b) => (b.index ?? 0) - (a.index ?? 0))[0]
        : undefined;
      if (coding?.index != null) {
        bench.codingAgentIndex = coding.index;
        bench.codingAgent = `${coding.agent}${coding.effort ? ` (${coding.effort})` : ''}`;
        scores.coding = pct(coding.index, maxCoding);
        sources.coding = 'aa_coding_agent';
      } else if (ii != null) {
        // No coding-agent run for this model: its general intelligence is the best guess, discounted.
        scores.coding = Math.round(pct(ii, maxIi) * 0.9);
        sources.coding = 'estimated';
      }
    } else {
      const row = matchRow(rankings.textToImage, entry.aaImage, entry.label, (r) => r.elo);
      if (row) {
        bench.aaName = row.name;
        bench.imageElo = row.elo;
        bench.imageRank = row.rank ?? null;
        scores.image = pct(row.elo - IMAGE_FLOOR_ELO, maxElo - IMAGE_FLOOR_ELO);
        sources.image = 'aa';
        if (price.perImageUsd === null && row.pricePer1kImagesUsd != null) price.perImageUsd = row.pricePer1kImagesUsd / 1000;
      }
    }

    out.push({
      id: entry.id,
      label: entry.label,
      kind: entry.kind,
      idVerified: entry.idVerified,
      ...(entry.note ? { note: entry.note } : {}),
      scores,
      scoreSource: sources,
      bench,
      price,
      blendedPerMTok: (3 * price.inputPerMTok + price.outputPerMTok) / 4,
      fromConfig: false,
    });
  }

  // Configured models the catalog does not list still get routed, ranked by their tier.
  const known = new Set(out.map((m) => m.id));
  for (const tier of ['premium', 'balanced', 'fast'] as const) {
    for (const id of opts.tiers[tier]) {
      if (known.has(id)) {
        const m = out.find((x) => x.id === id)!;
        m.fromConfig = true;
        for (const k of ['general', 'reasoning', 'extraction', 'coding'] as const) {
          if (m.kind === 'text' && m.scores[k] === null) {
            m.scores[k] = TIER_DEFAULT_SCORE[tier];
            m.scoreSource[k] = 'tier_default';
          }
        }
        continue;
      }
      known.add(id);
      const live = opts.livePrice?.(id);
      const scores = emptyScores();
      const sources = emptySources();
      for (const k of ['general', 'reasoning', 'extraction', 'coding'] as const) {
        scores[k] = TIER_DEFAULT_SCORE[tier];
        sources[k] = 'tier_default';
      }
      const price = { inputPerMTok: live?.inputPerMTok ?? 0, outputPerMTok: live?.outputPerMTok ?? 0, perImageUsd: null };
      out.push({
        id,
        label: id,
        kind: 'text',
        idVerified: true,
        note: 'Not in the rankings file: scored by its configured tier.',
        scores,
        scoreSource: sources,
        bench: {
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
          contextWindow: null,
        },
        price,
        blendedPerMTok: (3 * price.inputPerMTok + price.outputPerMTok) / 4,
        fromConfig: true,
      });
    }
  }
  return out;
}
