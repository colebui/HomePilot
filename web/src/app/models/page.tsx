import type { Metadata } from "next";
import { Suspense } from "react";
import { ModelToggle } from "@/components/model-toggle";
import { DemoBanner, ServiceError } from "@/components/status";
import { Badge, Card, Empty, PageHeader, SkeletonPage, Stat } from "@/components/ui";
import { compactNumber, modelName, ms, percent, usd } from "@/lib/format";
import { SKILLS, type RoutingModel, type Skill } from "@/lib/homepilot/schemas";
import { HomePilotError } from "@/lib/homepilot/source";
import { previewPick, SKILL_SHORT, sortModels, unitPrice } from "@/lib/routing";
import { getHomePilot } from "@/lib/server/homepilot";

export const metadata: Metadata = { title: "Models" };

export default function ModelsPage() {
  return (
    <>
      <PageHeader title="Models" subtitle="Which models HomePilot may use, how they rank, and how they have actually done." />
      <Suspense fallback={<SkeletonPage />}>
        <Models />
      </Suspense>
    </>
  );
}

function ScoreCell({ m, skill }: { m: RoutingModel; skill: Skill }) {
  const v = m.scores[skill];
  if (v === null) return <td className="px-2 py-2 text-center text-ink-3">–</td>;
  const pen = m.penalties[skill];
  const src = m.scoreSource[skill];
  const title = `${SKILL_SHORT[skill]}: ${v}/100 (${src === "aa" ? "Artificial Analysis" : src === "aa_coding_agent" ? "Coding Agent Index" : src === "estimated" ? "estimated from intelligence" : "from its tier"})${pen ? `, ${pen} off for failed tests` : ""}`;
  return (
    <td className="px-2 py-2" title={title}>
      <div className="flex items-center gap-1.5">
        <div className="h-1.5 w-12 rounded-full bg-surface-2" aria-hidden>
          <div className={`h-full rounded-full ${src === "estimated" || src === "tier_default" ? "bg-ink-3" : "bg-series-1"}`} style={{ width: `${v}%` }} />
        </div>
        <span className="tabular text-xs">
          {v}
          {pen > 0 && <span className="text-critical">−{pen}</span>}
        </span>
      </div>
    </td>
  );
}

async function Models() {
  const hp = await getHomePilot();
  let view;
  try {
    view = await hp.routing();
  } catch (err) {
    if (!(err instanceof HomePilotError)) throw err;
    return <ServiceError error={err} />;
  }
  const models = sortModels(view.models);
  const enabled = models.filter((m) => m.enabled);
  const measuredCalls = models.reduce((s, m) => s + (m.measured?.calls ?? 0), 0);
  const asOf = new Date(view.rankings.fetchedAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  const difficulties = [1, 2, 3, 4, 5] as const;

  return (
    <>
      {hp.mode === "demo" && <DemoBanner />}
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Allowed" value={`${enabled.length} of ${models.length}`} hint="Ticked models the router may pick" />
        <Stat label="Routing" value={view.mode === "auto" ? "Automatic" : "Fixed tiers"} hint={view.mode === "auto" ? "Texts use the ranked pick too" : "Agent jobs are ranked; texts use the tier lists"} />
        <Stat label="Rankings as of" value={asOf} hint={view.rankings.method === "api" ? "From the Artificial Analysis API" : "Seeded from public pages"} tone={view.rankings.error ? "critical" : undefined} />
        <Stat label="Calls measured" value={compactNumber(measuredCalls)} hint="Last 30 days, all models" />
      </div>
      {view.rankings.error && <p className="mb-4 rounded-xl bg-critical-soft px-3 py-2 text-sm text-critical">{view.rankings.error}</p>}

      <Card title="Who gets picked" className="mb-4" action={<span className="text-xs">Cheapest allowed model that clears the bar</span>}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-sm">
            <caption className="sr-only">Preview of the router&rsquo;s pick for each skill and difficulty</caption>
            <thead>
              <tr className="text-left text-xs text-ink-2">
                <th scope="col" className="py-2 pr-3 font-medium">Skill</th>
                {difficulties.map((d) => (
                  <th key={d} scope="col" className="px-2 py-2 font-medium">
                    Difficulty {d} <span className="text-ink-3">(≥{view.requiredScores[String(d)]})</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {SKILLS.map((skill) => (
                <tr key={skill} className="border-t border-line">
                  <th scope="row" className="py-2 pr-3 text-left font-medium">
                    {SKILL_SHORT[skill]}
                  </th>
                  {difficulties.map((d) => {
                    const p = previewPick(view.models, skill, view.requiredScores[String(d)] ?? 0);
                    return (
                      <td key={d} className="px-2 py-2 text-xs">
                        {p ? (
                          <span className={p.belowTarget ? "text-warning" : undefined} title={p.belowTarget ? "No allowed model reaches the bar; the strongest one is used" : undefined}>
                            {modelName(p.id)}
                            {p.belowTarget && " ⚠"}
                          </span>
                        ) : (
                          <span className="text-ink-3">none allowed</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-2 text-xs text-ink-3">
          If a job&rsquo;s tests fail, it is retried on the next stronger allowed model. A model that fails {percent(view.escalation.failureRate)} or more of its last{" "}
          {view.escalation.window} tries at a skill (after {view.escalation.minSamples}) loses points for that skill, and the bar rises for skills whose first tries keep failing.
        </p>
      </Card>

      <Card title="Model checklist" className="mb-4">
        {models.length === 0 ? (
          <Empty>No models known. Check the rankings file.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-sm">
              <caption className="sr-only">Every model the router knows, with its scores, price and measured performance</caption>
              <thead>
                <tr className="text-left text-xs text-ink-2">
                  <th scope="col" className="py-2 pr-2 font-medium">Allow</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Model</th>
                  {SKILLS.filter((s) => s !== "extraction").map((s) => (
                    <th key={s} scope="col" className="px-2 py-2 font-medium">
                      {SKILL_SHORT[s]}
                    </th>
                  ))}
                  <th scope="col" className="px-2 py-2 text-right font-medium">Price</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Calls</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">TTFT p50</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Latency p50</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Tests passed</th>
                  <th scope="col" className="px-2 py-2 text-right font-medium">Spend</th>
                </tr>
              </thead>
              <tbody>
                {models.map((m) => {
                  const price = unitPrice(m);
                  return (
                    <tr key={m.id} className={`border-t border-line ${m.enabled ? "" : "text-ink-2"}`}>
                      <td className="py-2 pr-2">
                        <ModelToggle id={m.id} label={m.label} enabled={m.enabled} />
                      </td>
                      <td className="py-2 pr-3">
                        <div className="font-medium">{m.label}</div>
                        <div className="flex flex-wrap items-center gap-1 text-xs text-ink-3">
                          <span className="font-mono">{m.id}</span>
                          {m.kind === "image" && <Badge tone="accent">image</Badge>}
                          {!m.idVerified && <Badge tone="warning">id not verified</Badge>}
                        </div>
                      </td>
                      {SKILLS.filter((s) => s !== "extraction").map((s) => (
                        <ScoreCell key={s} m={m} skill={s} />
                      ))}
                      <td className="px-2 py-2 text-right tabular text-xs">
                        {usd(price.value)}
                        <span className="text-ink-3">{price.unit}</span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular">{m.measured ? compactNumber(m.measured.calls) : "–"}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular">{ms(m.measured?.p50TtftMs ?? null)}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular">{ms(m.measured?.p50LatencyMs ?? null)}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular">{m.measured?.testPassRate != null ? percent(m.measured.testPassRate) : "–"}</td>
                      <td className="whitespace-nowrap px-2 py-2 text-right tabular">{m.measured ? usd(m.measured.costUsd + m.measured.simulatedCostUsd) : "–"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <p className="mt-2 text-xs text-ink-3">
          Scores are 0–100 against the best model in the rankings: Artificial Analysis Intelligence Index for writing and reasoning, the Coding Agent Index for code where a run exists
          (grey bars are estimates), and text-to-image arena Elo for images. Price is blended (3 input : 1 output) per million tokens.
        </p>
      </Card>

      <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="Intelligence Index">
          <ol className="space-y-1.5 text-sm">
            {view.leaderboards.llm.slice(0, 10).map((r, i) => (
              <li key={r.name} className="flex justify-between gap-2">
                <span className="truncate">
                  <span className="text-ink-3 tabular">{i + 1}.</span> {r.name}
                </span>
                <span className="tabular text-ink-2">{r.intelligenceIndex ?? "–"}</span>
              </li>
            ))}
          </ol>
        </Card>
        <Card title="Coding agents">
          <ol className="space-y-1.5 text-sm">
            {view.leaderboards.codingAgents.slice(0, 10).map((r) => (
              <li key={`${r.agent}-${r.model}-${r.effort}`} className="flex justify-between gap-2">
                <span className="truncate">
                  {r.model} <span className="text-ink-3">in {r.agent}</span>
                </span>
                <span className="tabular text-ink-2">{r.index ?? "–"}</span>
              </li>
            ))}
          </ol>
        </Card>
        <Card title="Text to image (Elo)">
          <ol className="space-y-1.5 text-sm">
            {view.leaderboards.textToImage.slice(0, 10).map((r) => (
              <li key={r.name} className="flex justify-between gap-2">
                <span className="truncate">
                  <span className="text-ink-3 tabular">{r.rank ?? "–"}.</span> {r.name}
                </span>
                <span className="tabular text-ink-2">{r.elo}</span>
              </li>
            ))}
          </ol>
        </Card>
      </div>

      <p className="text-xs text-ink-3">
        {view.rankings.attribution}{" "}
        <a href={view.rankings.url} className="underline" rel="noreferrer" target="_blank">
          artificialanalysis.ai
        </a>
        {view.rankings.notes.length > 0 && <span> · {view.rankings.notes[0]}</span>}
      </p>
    </>
  );
}
