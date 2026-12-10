import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { AgentBox } from "@/components/agent-box";
import { AutoRefresh } from "@/components/auto-refresh";
import { DemoBanner, ServiceError } from "@/components/status";
import { Badge, Card, Empty, PageHeader, SkeletonPage, Stat } from "@/components/ui";
import { percent, relative, usd } from "@/lib/format";
import { HomePilotError } from "@/lib/homepilot/source";
import { runStats, STATUS_LABEL, STATUS_TONE } from "@/lib/routing";
import { getHomePilot } from "@/lib/server/homepilot";

export const metadata: Metadata = { title: "Agent" };

export default function AgentPage() {
  return (
    <>
      <PageHeader title="Agent" subtitle="Ask for anything that ends in text or an image. It plans the jobs, picks a model for each, and checks the answers." />
      <Suspense fallback={<SkeletonPage />}>
        <Agent />
      </Suspense>
    </>
  );
}

async function Agent() {
  const hp = await getHomePilot();
  let data;
  try {
    const [runs, health] = await Promise.all([hp.agentRuns(), hp.health()]);
    data = { runs, health };
  } catch (err) {
    if (!(err instanceof HomePilotError)) throw err;
    return <ServiceError error={err} />;
  }
  const { runs, health } = data;
  const now = new Date(health.time);
  const s = runStats(runs);
  return (
    <>
      {hp.mode === "demo" && <DemoBanner />}
      <AutoRefresh active={runs.some((r) => r.status === "running")} />
      <Card className="mb-6">
        <AgentBox demo={hp.mode === "demo"} />
      </Card>
      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Stat label="Runs" value={String(s.runs)} hint="Most recent 30" />
        <Stat label="Finished cleanly" value={percent(s.successRate)} hint={`${s.succeeded} passed every check`} tone={s.successRate !== null && s.successRate < 0.7 ? "warning" : undefined} />
        <Stat label="Escalations per job" value={s.escalationRate === null ? "–" : s.escalationRate.toFixed(2)} hint="Retries on a stronger model after failed tests" />
        <Stat label="Average run" value={s.avgCostUsd === null ? "–" : usd(s.avgCostUsd)} hint={`${usd(s.totalCostUsd)} in total`} />
      </div>
      <Card title="Recent runs">
        {runs.length === 0 ? (
          <Empty>No runs yet. Ask above, or text HomePilot &ldquo;agent &hellip;&rdquo;.</Empty>
        ) : (
          <ul className="divide-y divide-line">
            {runs.map((r) => (
              <li key={r.id}>
                <Link href={`/agent/${encodeURIComponent(r.id)}`} className="flex flex-wrap items-center justify-between gap-2 py-3 hover:bg-surface-2/50">
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{r.summary ?? "Planning…"}</span>
                    <span className="text-xs text-ink-3">
                      {relative(r.startedAt, now)} · {r.channel} · {r.jobs} job{r.jobs === 1 ? "" : "s"}
                      {r.escalations > 0 && ` · ${r.escalations} escalation${r.escalations === 1 ? "" : "s"}`}
                      {r.images > 0 && ` · ${r.images} image${r.images === 1 ? "" : "s"}`}
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <span className="tabular text-sm text-ink-2">
                      {usd(r.costUsd)}
                      {r.simulated && " sim"}
                    </span>
                    <Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}
