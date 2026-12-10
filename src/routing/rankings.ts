import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

/**
 * Model rankings from Artificial Analysis (https://artificialanalysis.ai/), kept in a JSON file in
 * the repo (rankings/artificialanalysis.json) so routing works offline and the data can be read and
 * diffed. `homepilot rankings refresh` replaces the benchmark sections from the official Data API.
 * Attribution to Artificial Analysis is required wherever this data is shown.
 */

const num = z.number().nullable().optional();

const LlmRow = z.object({
  name: z.string(),
  slug: z.string().optional(),
  creator: z.string().optional(),
  contextWindow: num,
  intelligenceIndex: num,
  costPerTaskUsd: num,
  timePerTaskMin: num,
  /** Seconds to the first answer token (after any thinking). */
  firstAnswerTokenS: num,
  /** Seconds to the first token of any kind. */
  ttftS: num,
  outputTps: num,
  inputPerMTok: num,
  outputPerMTok: num,
});

const CodingAgentRow = z.object({
  agent: z.string(),
  model: z.string(),
  effort: z.string().nullable().optional(),
  index: num,
  costPerTaskUsd: num,
  timePerTaskMin: num,
});

const ImageRow = z.object({
  rank: z.number().nullable().optional(),
  name: z.string(),
  creator: z.string().optional(),
  elo: z.number(),
  ci95: num,
  samples: num,
  released: z.string().nullable().optional(),
  pricePer1kImagesUsd: num,
});

const CatalogEntry = z.object({
  /** OpenRouter model id. */
  id: z.string().min(3),
  label: z.string(),
  kind: z.enum(['text', 'image']),
  /** Name of the matching row in `llm`. */
  aa: z.string().optional(),
  /** Model name to look for in `codingAgents` (best row wins). */
  codingAgent: z.string().optional(),
  /** Name of the matching row in `textToImage`. */
  aaImage: z.string().optional(),
  price: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), perImageUsd: z.number().optional() }),
  /** Seen in OpenRouter's catalog when the file was written. Unverified ids may not exist. */
  idVerified: z.boolean().default(false),
  note: z.string().optional(),
});

export const RankingsSchema = z.object({
  schemaVersion: z.literal(1),
  source: z.object({
    name: z.string(),
    url: z.string(),
    attribution: z.string(),
    fetchedAt: z.string(),
    method: z.enum(['seed', 'api']),
    notes: z.array(z.string()).default([]),
  }),
  llm: z.array(LlmRow),
  codingAgents: z.array(CodingAgentRow),
  textToImage: z.array(ImageRow),
  catalog: z.array(CatalogEntry),
  catalogPricesSeenAt: z.string().optional(),
});

export type Rankings = z.infer<typeof RankingsSchema>;
export type LlmRanking = z.infer<typeof LlmRow>;
export type CodingAgentRanking = z.infer<typeof CodingAgentRow>;
export type ImageRanking = z.infer<typeof ImageRow>;
export type CatalogEntry = z.infer<typeof CatalogEntry>;

export const EMPTY_RANKINGS: Rankings = {
  schemaVersion: 1,
  source: {
    name: 'Artificial Analysis',
    url: 'https://artificialanalysis.ai/',
    attribution: 'Benchmark data: Artificial Analysis (https://artificialanalysis.ai/).',
    fetchedAt: '1970-01-01T00:00:00.000Z',
    method: 'seed',
    notes: ['No rankings file was found; models are ranked by their configured tier only.'],
  },
  llm: [],
  codingAgents: [],
  textToImage: [],
  catalog: [],
};

export function loadRankings(path: string): { rankings: Rankings; error?: string } {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { rankings: EMPTY_RANKINGS, error: `rankings file not found at ${path}` };
  }
  try {
    const parsed = RankingsSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return { rankings: EMPTY_RANKINGS, error: `rankings file is invalid: ${parsed.error.issues[0]?.path.join('.')} ${parsed.error.issues[0]?.message}` };
    return { rankings: parsed.data };
  } catch {
    return { rankings: EMPTY_RANKINGS, error: 'rankings file is not valid JSON' };
  }
}

/** Write atomically so a crash mid-write never leaves a half file behind. */
export function saveRankings(path: string, rankings: Rankings): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(rankings, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Lowercase letters and digits only, so "GPT-6.2 Astra Max" matches "gpt 6.2 astra (max)". */
export function normName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Find the ranking row for a catalog entry: exact name first, then the best-scoring row whose name
 * starts with the entry's label (rows are often "<model> <effort>").
 */
export function matchRow<T extends { name: string }>(rows: T[], exact: string | undefined, label: string, score: (r: T) => number): T | undefined {
  if (exact) {
    const n = normName(exact);
    const hit = rows.find((r) => normName(r.name) === n);
    if (hit) return hit;
  }
  const prefix = normName(label);
  const candidates = rows.filter((r) => normName(r.name).startsWith(prefix));
  return candidates.sort((a, b) => score(b) - score(a))[0];
}

// ---------------------------------------------------------------------------------------------
// Refresh from the Artificial Analysis Data API (https://artificialanalysis.ai/data-api/docs).
// ---------------------------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const n = z.number().nullable().optional();
const AaLlmItem = z
  .object({
    name: z.string(),
    slug: z.string().optional(),
    model_creator: z.object({ name: z.string().optional() }).loose().optional(),
    context_window_tokens: n,
    evaluations: z.object({ artificial_analysis_intelligence_index: n }).loose().nullable().optional(),
    pricing: z.object({ price_1m_input_tokens: n, price_1m_output_tokens: n }).loose().nullable().optional(),
    artificial_analysis_intelligence_index_cost: z
      .object({ cost_per_task: z.object({ total_cost: n }).loose().nullable().optional() })
      .loose()
      .nullable()
      .optional(),
    performance: z
      .object({ median_output_tokens_per_second: n, median_time_to_first_token_seconds: n, median_time_to_first_answer_token_seconds: n })
      .loose()
      .nullable()
      .optional(),
    performance_v3: z
      .object({ mean_output_tokens_per_second: n, mean_time_to_first_token_seconds: n, mean_time_to_first_answer_token_seconds: n, time_per_task_seconds: n })
      .loose()
      .nullable()
      .optional(),
  })
  .loose();

const AaCodingItem = z
  .object({
    agent: z.object({ name: z.string() }).loose(),
    model: z.object({ name: z.string(), effort: z.string().nullable().optional() }).loose(),
    coding_agent_index: n,
    cost_per_task: n,
    time_per_task_seconds: n,
  })
  .loose();

const AaImageItem = z
  .object({
    name: z.string(),
    model_creator: z.object({ name: z.string().optional() }).loose().optional(),
    elo: z.number(),
    ci_95: z.union([z.number(), z.string(), z.array(z.number())]).nullable().optional(),
    rank: n,
    samples: n,
    price_per_1k_images: n,
  })
  .loose();

const Page = z.object({ data: z.array(z.unknown()), pagination: z.object({ has_more: z.boolean().optional() }).loose().optional() }).loose();

export class RankingsRefreshError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'RankingsRefreshError';
  }
}

async function getAll<T extends z.ZodType>(
  doFetch: FetchLike,
  base: string,
  path: string,
  apiKey: string,
  item: T,
  maxPages = 20,
): Promise<z.infer<T>[]> {
  const out: z.infer<T>[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await doFetch(`${base}${path}${sep}page=${page}`, { headers: { 'x-api-key': apiKey, Accept: 'application/json' } });
    if (!res.ok) throw new RankingsRefreshError(`Artificial Analysis returned HTTP ${res.status} for ${path}`, res.status);
    const parsed = Page.safeParse(await res.json());
    if (!parsed.success) throw new RankingsRefreshError(`Artificial Analysis response for ${path} did not match the expected shape`);
    // Items that do not fit are skipped one by one rather than failing the whole refresh.
    for (const raw of parsed.data.data) {
      const it = item.safeParse(raw);
      if (it.success) out.push(it.data as z.infer<T>);
    }
    if (!parsed.data.pagination?.has_more) break;
  }
  return out;
}

const ci = (v: unknown): number | null => {
  if (typeof v === 'number') return v;
  if (Array.isArray(v) && v.length === 2) return Math.abs(Number(v[1]) - Number(v[0])) / 2;
  if (typeof v === 'string') {
    const m = /([\d.]+)/.exec(v);
    return m ? Number(m[1]) : null;
  }
  return null;
};

export interface RefreshReport {
  rankings: Rankings;
  llm: number;
  codingAgents: number | 'kept (needs a Pro key)';
  textToImage: number;
}

/**
 * Pull fresh benchmark data. Free tier: LLM list (intelligence index, prices, speed, TTFT) and the
 * text-to-image arena. The coding-agent endpoint needs a Pro key; on 403 the previous coding rows
 * are kept and the report says so. The catalog (which OpenRouter ids we route to) is never changed.
 */
export async function refreshRankings(opts: {
  apiKey: string;
  previous: Rankings;
  nowIso: string;
  fetch?: FetchLike;
  baseUrl?: string;
}): Promise<RefreshReport> {
  const doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
  const base = (opts.baseUrl ?? 'https://artificialanalysis.ai/api/v2').replace(/\/+$/, '');

  const llmItems = await getAll(doFetch, base, '/language/models/free', opts.apiKey, AaLlmItem);
  const llm: LlmRanking[] = llmItems.map((m) => {
    const p3 = m.performance_v3 ?? undefined;
    const p = m.performance ?? undefined;
    const tptS = p3?.time_per_task_seconds;
    return {
      name: m.name,
      ...(m.slug ? { slug: m.slug } : {}),
      ...(m.model_creator?.name ? { creator: m.model_creator.name } : {}),
      contextWindow: m.context_window_tokens ?? null,
      intelligenceIndex: m.evaluations?.artificial_analysis_intelligence_index ?? null,
      costPerTaskUsd: m.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost ?? null,
      timePerTaskMin: tptS != null ? Math.round((tptS / 60) * 10) / 10 : null,
      firstAnswerTokenS: p3?.mean_time_to_first_answer_token_seconds ?? p?.median_time_to_first_answer_token_seconds ?? null,
      ttftS: p3?.mean_time_to_first_token_seconds ?? p?.median_time_to_first_token_seconds ?? null,
      outputTps: p3?.mean_output_tokens_per_second ?? p?.median_output_tokens_per_second ?? null,
      inputPerMTok: m.pricing?.price_1m_input_tokens ?? null,
      outputPerMTok: m.pricing?.price_1m_output_tokens ?? null,
    };
  });

  let codingAgents: CodingAgentRanking[] = opts.previous.codingAgents;
  let codingCount: RefreshReport['codingAgents'] = 'kept (needs a Pro key)';
  try {
    const items = await getAll(doFetch, base, '/language/agents/coding', opts.apiKey, AaCodingItem);
    codingAgents = items
      .filter((c) => c.coding_agent_index != null)
      .map((c) => ({
        agent: c.agent.name,
        model: c.model.name,
        effort: c.model.effort ?? null,
        index: c.coding_agent_index ?? null,
        costPerTaskUsd: c.cost_per_task ?? null,
        timePerTaskMin: c.time_per_task_seconds != null ? Math.round((c.time_per_task_seconds / 60) * 10) / 10 : null,
      }));
    codingCount = codingAgents.length;
  } catch (err) {
    if (!(err instanceof RankingsRefreshError && (err.status === 403 || err.status === 401))) throw err;
  }

  const imgItems = await getAll(doFetch, base, '/media/text-to-image/models/free', opts.apiKey, AaImageItem, 5);
  const oldImg = new Map(opts.previous.textToImage.map((r) => [normName(r.name), r]));
  const textToImage: ImageRanking[] = imgItems
    .map((m) => {
      const prev = oldImg.get(normName(m.name));
      return {
        rank: m.rank ?? null,
        name: m.name,
        ...(m.model_creator?.name ? { creator: m.model_creator.name } : {}),
        elo: m.elo,
        ci95: ci(m.ci_95),
        samples: m.samples ?? null,
        released: prev?.released ?? null,
        // The free tier has no prices: keep the last known one for the same model.
        pricePer1kImagesUsd: m.price_per_1k_images ?? prev?.pricePer1kImagesUsd ?? null,
      };
    })
    .sort((a, b) => b.elo - a.elo)
    .map((r, i) => ({ ...r, rank: r.rank ?? i + 1 }));

  const rankings: Rankings = {
    ...opts.previous,
    source: {
      ...opts.previous.source,
      fetchedAt: opts.nowIso,
      method: 'api',
      notes: [
        `Refreshed from the Artificial Analysis Data API on ${opts.nowIso.slice(0, 10)}.`,
        typeof codingCount === 'number'
          ? 'Coding-agent rows came from the API.'
          : 'Coding-agent rows were kept from the previous file: the coding-agents endpoint needs a Pro key.',
      ],
    },
    llm: llm.length ? llm : opts.previous.llm,
    codingAgents,
    textToImage: textToImage.length ? textToImage : opts.previous.textToImage,
  };
  return { rankings, llm: llm.length, codingAgents: codingCount, textToImage: textToImage.length };
}
