import type { Clock } from '../clock.js';
import type { ModelAllowlist } from '../routing/allowlist.js';
import type { CatalogModel } from '../routing/catalog.js';
import type { ModelSelector } from '../routing/selector.js';
import { isSkill, type Difficulty, type Skill } from '../routing/types.js';
import { claudeTier, estimateRequest, type RouteHints } from './estimate.js';
import type { IRRequest } from './ir.js';
import type { Endpoint, ProviderSet } from './providers.js';

export interface GatewayRoutingConfig {
  /** "pass": a Claude model name means that Claude model. "route": it is a difficulty hint for auto routing. */
  claudeNames: 'pass' | 'route';
  /** Price yardstick for savings when the client asked for "auto". */
  savingsBaseline: string;
  /** Most models to try for one request (each may have several providers). */
  maxModels: number;
  /** Extra model names, e.g. {"fast": "auto:general"}. */
  aliases: Record<string, string>;
  /** Minutes a conversation keeps the model it started with (keeps the provider's prompt cache warm). */
  stickyMinutes: number;
}

export interface RoutePlan {
  /** What the client asked for. */
  requested: string;
  mode: 'auto' | 'explicit';
  skill?: Skill;
  difficulty?: Difficulty;
  reason: string;
  /** Endpoints to try, in order. */
  attempts: Endpoint[];
  /** Catalog id whose price is the "what it would have cost" yardstick. */
  baselineModel?: string;
  sessionKey?: string;
}

export type RouteResult = { ok: true; plan: RoutePlan } | { ok: false; status: number; message: string };

const AUTO_NAMES = new Set(['auto', 'homepilot/auto', 'openrouter/auto']);

interface StickyEntry {
  model: string;
  difficulty: Difficulty;
  at: number;
}

interface Health {
  fails: number;
  openUntil: number;
}

/**
 * Decides which models and providers serve a request.
 *
 * - "auto" (or "auto:<skill>"): guess skill and difficulty, then let the shared ModelSelector pick
 *   the cheapest checked model that is good enough, with stronger ones lined up behind it.
 * - A model name: that model, if it is ticked in the checklist, on every provider that serves it.
 * - Each model is tried on its direct provider first and OpenRouter after.
 * - A conversation sticks to its model while it stays no harder (cache hits are most of the
 *   saving in long agent sessions), and a provider that keeps failing is rested for a minute.
 */
export class GatewayRouter {
  private readonly sticky = new Map<string, StickyEntry>();
  private readonly health = new Map<string, Health>();

  constructor(
    private readonly deps: {
      providers: ProviderSet;
      catalog: () => CatalogModel[];
      allowlist: ModelAllowlist;
      selector: ModelSelector;
      clock: Clock;
      config: GatewayRoutingConfig;
    },
  ) {}

  private now(): number {
    return this.deps.clock.now().getTime();
  }

  private healthy(ep: Endpoint): boolean {
    const h = this.health.get(`${ep.provider.name}|${ep.model}`);
    return !h || h.openUntil <= this.now();
  }

  /** Provider health for the dashboard. */
  healthReport(): { provider: string; model: string; consecutiveFailures: number; restingUntil: string | null }[] {
    return [...this.health.entries()].map(([k, h]) => {
      const [provider, model] = k.split('|') as [string, string];
      return { provider, model, consecutiveFailures: h.fails, restingUntil: h.openUntil > this.now() ? new Date(h.openUntil).toISOString() : null };
    });
  }

  report(ep: Endpoint, ok: boolean): void {
    const key = `${ep.provider.name}|${ep.model}`;
    if (ok) {
      this.health.delete(key);
      return;
    }
    const h = this.health.get(key) ?? { fails: 0, openUntil: 0 };
    h.fails++;
    if (h.fails >= 3) h.openUntil = this.now() + 60_000;
    this.health.set(key, h);
  }

  /** Remember what a conversation ended up on (call after a success). */
  commit(plan: RoutePlan, model: string): void {
    if (!plan.sessionKey || plan.mode !== 'auto' || !plan.difficulty) return;
    const prev = this.sticky.get(plan.sessionKey);
    if (!prev || plan.difficulty >= prev.difficulty) this.sticky.set(plan.sessionKey, { model, difficulty: Math.max(plan.difficulty, prev?.difficulty ?? 1) as Difficulty, at: this.now() });
    else prev.at = this.now();
    if (this.sticky.size > 1000) {
      const cutoff = this.now() - this.deps.config.stickyMinutes * 60_000;
      for (const [k, v] of this.sticky) if (v.at < cutoff) this.sticky.delete(k);
    }
  }

  private order(eps: Endpoint[]): Endpoint[] {
    const good = eps.filter((e) => this.healthy(e));
    // If every provider is resting, try them anyway: a request that fails is no worse than one refused.
    return good.length ? [...good, ...eps.filter((e) => !good.includes(e))] : eps;
  }

  private catalogIds(): string[] {
    return this.deps.catalog().map((m) => m.id);
  }

  /** Resolve a client's model name (catalog id, provider-native name, alias or "auto"). */
  route(ir: IRRequest, req: { model: string; hints?: RouteHints; sessionKey?: string; fallbackModels?: string[] }): RouteResult {
    const { providers, allowlist, config } = this.deps;
    const raw = req.model.trim();
    const name = config.aliases[raw] ?? raw;

    if (!providers.available().length) {
      return { ok: false, status: 503, message: 'no provider API keys are set up on the gateway (see `homepilot keys`)' };
    }

    const lower = name.toLowerCase();
    const autoSkill = lower.startsWith('auto:') ? lower.slice(5) : undefined;
    if (AUTO_NAMES.has(lower) || autoSkill !== undefined) {
      if (autoSkill !== undefined && !isSkill(autoSkill)) return { ok: false, status: 400, message: `unknown skill in "${raw}"; use auto, auto:general, auto:coding, auto:reasoning or auto:extraction` };
      return this.auto(ir, { ...req, hints: { ...req.hints, ...(autoSkill ? { skill: autoSkill as Skill } : {}) } }, raw);
    }

    const tier = claudeTier(name);
    if (tier !== undefined && config.claudeNames === 'route') {
      const baseline = providers.canonicalFor(name, this.catalogIds());
      return this.auto(ir, { ...req, hints: { ...req.hints, tierDifficulty: tier } }, raw, baseline);
    }

    const canonical = providers.canonicalFor(name, this.catalogIds());
    if (!canonical) return { ok: false, status: 404, message: `model "${raw}" is not in the gateway's catalog; GET /v1/models lists what is available, or use "auto"` };
    if (!allowlist.isEnabled(canonical)) return { ok: false, status: 403, message: `model "${canonical}" is switched off in the model checklist` };

    const attempts = this.order(providers.endpointsFor(canonical));
    for (const extra of req.fallbackModels ?? []) {
      const id = providers.canonicalFor(extra, this.catalogIds());
      if (id && id !== canonical && allowlist.isEnabled(id)) attempts.push(...this.order(providers.endpointsFor(id)));
    }
    if (!attempts.length) return { ok: false, status: 503, message: `no provider with a key serves "${canonical}"` };
    return {
      ok: true,
      plan: { requested: raw, mode: 'explicit', reason: `asked for ${canonical}`, attempts, baselineModel: canonical, ...(req.sessionKey ? { sessionKey: req.sessionKey } : {}) },
    };
  }

  private auto(ir: IRRequest, req: { hints?: RouteHints; sessionKey?: string }, requested: string, baseline?: string): RouteResult {
    const { providers, selector, allowlist, config } = this.deps;
    const est = estimateRequest(ir, req.hints);
    const catalog = this.deps.catalog().filter((m) => m.kind === 'text');
    const need = est.promptTokens + (ir.maxTokens ?? 4096);
    const exclude = catalog.filter((m) => !providers.endpointsFor(m.id).length || (m.bench.contextWindow !== null && m.bench.contextWindow < need * 1.1)).map((m) => m.id);

    const sel = selector.select({ skill: est.skill, difficulty: est.difficulty, latencySensitive: ir.stream && est.skill !== 'coding', exclude });
    if (!sel) {
      return { ok: false, status: 503, message: `no checked model with a working provider can do ${est.skill} work; tick more models or add a provider key` };
    }

    let models = sel.ladder;
    let reason = `${sel.reason}${est.signals.length ? ` [${est.signals.join(', ')}]` : ''}`;
    const stick = req.sessionKey ? this.sticky.get(req.sessionKey) : undefined;
    if (
      stick &&
      this.now() - stick.at < config.stickyMinutes * 60_000 &&
      est.difficulty <= stick.difficulty &&
      allowlist.isEnabled(stick.model) &&
      !exclude.includes(stick.model) &&
      req.hints?.requestClass !== 'auxiliary'
    ) {
      models = [stick.model, ...sel.ladder.filter((m) => m !== stick.model)];
      reason = `kept ${stick.model} for this conversation (cache stays warm); ${reason}`;
    }
    models = models.slice(0, Math.max(1, config.maxModels));

    const attempts = models.flatMap((m) => this.order(providers.endpointsFor(m)));
    return {
      ok: true,
      plan: {
        requested,
        mode: 'auto',
        skill: est.skill,
        difficulty: est.difficulty,
        reason,
        attempts,
        baselineModel: baseline ?? config.savingsBaseline,
        ...(req.sessionKey ? { sessionKey: req.sessionKey } : {}),
      },
    };
  }
}
