import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AutoRefresh } from "@/components/auto-refresh";
import { DemoBanner, ServiceError } from "@/components/status";
import { Badge, Card, Empty, PageHeader, SkeletonPage, Stat } from "@/components/ui";
import { modelName, ms, timeOf, usd } from "@/lib/format";
import { HomePilotError } from "@/lib/homepilot/source";
import { SKILL_SHORT, STATUS_LABEL, STATUS_TONE } from "@/lib/routing";
import { getHomePilot } from "@/lib/server/homepilot";

export const metadata: Metadata = { title: "Agent run" };

export default async function RunPage({ params }: { params: Promise<{ id: string }> }) {
  return (
    <>
      <PageHeader title="Agent run" subtitle={<Link href="/agent" className="underline">All runs</Link>} />
      <Suspense fallback={<SkeletonPage />}>
        <Run params={params} />
      </Suspense>
    </>
  );
}

const JOB_TONE = { pending: "neutral", running: "accent", passed: "good", failed: "critical", skipped: "neutral", budget: "warning" } as const;

async function Run({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const hp = await getHomePilot();
  let data;
  try {
    const [detail, health] = await Promise.all([hp.agentRun(id), hp.health()]);
    data = { detail, health };
  } catch (err) {
    if (err instanceof HomePilotError && err.status === 404) return <Empty>That run was not found.</Empty>;
    if (!(err instanceof HomePilotError)) throw err;
    return <ServiceError error={err} />;
  }
  const { detail, health } = data;
  const { run, jobs, attempts, calls, images } = detail;
  const tz = health.timezone;
  const ttfts = calls.map((c) => c.ttft_ms).filter((x): x is number => x !== null);

  return (
    <>
      {hp.mode === "demo" && <DemoBanner />}
      <AutoRefresh active={run.status === "running"} />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Badge tone={STATUS_TONE[run.status]}>{STATUS_LABEL[run.status]}</Badge>
        <span className="text-sm text-ink-2">
          {run.summary ?? "Planning…"} · started {timeOf(run.startedAt, tz)} · planned by {run.orchestratorModel ? modelName(run.orchestratorModel) : "fallback plan"}
        </span>
      </div>
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Jobs" value={String(run.jobs)} hint={`${run.attempts} tries in all`} />
        <Stat label="Escalations" value={String(run.escalations)} hint="Moved to a stronger model" tone={run.escalations > 0 ? "warning" : undefined} />
        <Stat label="Cost" value={usd(run.costUsd)} hint={run.simulated ? "Simulated: offline demo models" : "Provider-reported where available"} />
        <Stat label="First token" value={ttfts.length ? ms(Math.min(...ttfts)) : "–"} hint={ttfts.length ? `fastest of ${ttfts.length} streamed calls` : "Not streamed"} />
      </div>

      {(run.result || images.length > 0) && (
        <Card title="Answer" className="mb-4">
          {run.result && <div className="whitespace-pre-wrap text-sm leading-relaxed">{run.result}</div>}
          {images.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-3">
              {images.map((src, i) => (
                // eslint-disable-next-line @next/next/no-img-element -- data: URLs from the service, validated as images
                <img key={i} src={src} alt={`Generated image ${i + 1}`} className="max-h-64 rounded-xl border border-line" />
              ))}
            </div>
          )}
        </Card>
      )}
      {run.error && <p className="mb-4 rounded-xl bg-critical-soft px-3 py-2 text-sm text-critical">{run.error}</p>}

      <Card title="Jobs" className="mb-4">
        {jobs.length === 0 ? (
          <Empty>The orchestrator is still planning.</Empty>
        ) : (
          <ol className="space-y-3">
            {jobs.map((j) => (
              <li key={j.jobId} className="rounded-xl border border-line p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {j.title} <span className="text-xs text-ink-3">({j.jobId})</span>
                  </span>
                  <Badge tone={JOB_TONE[j.status]}>{j.status}</Badge>
                </div>
                <div className="mt-1 text-xs text-ink-2">
                  {SKILL_SHORT[j.skill]} · difficulty {j.difficulty}
                  {j.dependsOn.length > 0 && ` · uses ${j.dependsOn.join(", ")}`} · tests {j.testsPassed}/{j.testsTotal}
                  {j.model && ` · ${modelName(j.model)}`}
                </div>
                {j.tests.length > 0 && <div className="mt-1 text-xs text-ink-3">Checks: {j.tests.join("; ")}</div>}
                {attempts.some((a) => a.jobId === j.jobId) && (
                  <ol className="mt-2 space-y-1 text-xs">
                    {attempts
                      .filter((a) => a.jobId === j.jobId)
                      .map((a) => (
                        <li key={a.attempt} className="flex flex-wrap gap-x-2">
                          <span className="text-ink-3">try {a.attempt}</span>
                          <span className="font-mono">{modelName(a.model)}</span>
                          <span className={a.outcome === "passed" ? "text-good" : "text-critical"}>{a.outcome === "passed" ? "passed" : a.outcome === "tests_failed" ? "failed checks" : "model error"}</span>
                          {a.ttftMs !== null && <span className="text-ink-3">TTFT {ms(a.ttftMs)}</span>}
                          {a.failedTests.length > 0 && <span className="text-ink-2">{a.failedTests.join("; ")}</span>}
                        </li>
                      ))}
                  </ol>
                )}
              </li>
            ))}
          </ol>
        )}
      </Card>

      <Card title="Model calls">
        {calls.length === 0 ? (
          <Empty>No calls yet.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px] text-sm">
              <caption className="sr-only">Every model call in this run</caption>
              <thead>
                <tr className="text-left text-xs text-ink-2">
                  <th scope="col" className="py-2 pr-3 font-medium">Step</th>
                  <th scope="col" className="py-2 pr-3 font-medium">Model</th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">Tokens in / out</th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">TTFT</th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">Total</th>
                  <th scope="col" className="py-2 pr-3 text-right font-medium">Tokens/s</th>
                  <th scope="col" className="py-2 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody>
                {calls.map((c, i) => (
                  <tr key={i} className="border-t border-line">
                    <td className="py-2 pr-3 text-xs">{c.feature.replace(/^agent\./, "")}</td>
                    <td className="py-2 pr-3 font-mono text-xs">{modelName(c.model)}</td>
                    <td className="py-2 pr-3 text-right tabular">
                      {c.input_tokens} / {c.output_tokens}
                    </td>
                    <td className="py-2 pr-3 text-right tabular">{ms(c.ttft_ms)}</td>
                    <td className="py-2 pr-3 text-right tabular">{ms(c.latency_ms)}</td>
                    <td className="py-2 pr-3 text-right tabular">{c.output_tps === null ? "–" : Math.round(c.output_tps)}</td>
                    <td className="py-2 text-right tabular">
                      {usd(c.cost_usd)}
                      {c.cost_kind === "simulated" && <span className="text-ink-3"> sim</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
