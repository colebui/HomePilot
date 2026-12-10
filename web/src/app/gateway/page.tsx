import type { Metadata } from "next";
import { Suspense } from "react";
import { BarChart } from "@/components/bar-chart";
import { GatewayKeyForm, GatewayKeyToggle } from "@/components/gateway-key-form";
import { DemoBanner, ServiceError } from "@/components/status";
import { Badge, Card, Empty, PageHeader, SkeletonPage, Stat } from "@/components/ui";
import { compactNumber, dayOf, modelName, ms, percent, timeOf, usd } from "@/lib/format";
import type { GatewayView } from "@/lib/homepilot/schemas";
import { HomePilotError } from "@/lib/homepilot/source";
import { getHomePilot } from "@/lib/server/homepilot";

export const metadata: Metadata = { title: "Gateway" };

export default function GatewayPage() {
  return (
    <>
      <PageHeader
        title="Model gateway"
        subtitle="Your own OpenRouter: one endpoint for Claude Code, SDKs and scripts. It picks the model, calls the provider with your keys, falls back when one fails, and books every request."
      />
      <Suspense fallback={<SkeletonPage />}>
        <Gateway />
      </Suspense>
    </>
  );
}

const OUTCOME_TONE = { ok: "good", error: "critical", rejected: "warning", cancelled: "neutral" } as const;

function shortDay(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function Setup({ view }: { view: GatewayView }) {
  return (
    <Card title="Connect an app">
      <p className="mb-2 text-sm text-ink-2">
        Claude Code: put these in your shell profile (not a project <span className="font-mono">.env</span>), with a key made below.
      </p>
      <pre className="overflow-x-auto rounded-xl bg-surface-2 p-3 font-mono text-xs leading-relaxed">
        {[`export ANTHROPIC_BASE_URL=${view.url}`, "export ANTHROPIC_AUTH_TOKEN=hpk-...", 'export ANTHROPIC_API_KEY=""', "export ANTHROPIC_MODEL=auto"].join("\n")}
      </pre>
      <p className="mt-3 mb-2 text-sm text-ink-2">OpenAI SDKs and anything OpenRouter-compatible:</p>
      <pre className="overflow-x-auto rounded-xl bg-surface-2 p-3 font-mono text-xs leading-relaxed">{`base_url = "${view.url}/v1"\napi_key  = "hpk-..."\nmodel    = "auto"   # or a model id from the Models page`}</pre>
      <p className="mt-3 text-xs text-ink-3">
        {view.enabled ? "Starts with the HomePilot service." : "Start it with homepilot gateway serve, or set HOMEPILOT_GATEWAY_ENABLED=true."} Claude names{" "}
        {view.claudeNames === "pass" ? "go to that Claude model" : "are treated as a difficulty hint for auto routing"}.
      </p>
    </Card>
  );
}

async function Gateway() {
  const hp = await getHomePilot();
  let view: GatewayView;
  let tz: string;
  let today: string;
  try {
    const [g, health] = await Promise.all([hp.gateway(), hp.health()]);
    view = g;
    tz = health.timezone;
    today = dayOf(health.time, tz);
  } catch (err) {
    if (!(err instanceof HomePilotError)) throw err;
    return <ServiceError error={err} />;
  }
  const s = view.summary;
  const okRate = s.requests ? s.ok / s.requests : null;
  return (
    <>
      {hp.mode === "demo" && <DemoBanner />}
      {view.simulated && (
        <p className="mb-4 rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm">Demo upstream: answers are simulated and nothing is billed.</p>
      )}
      {view.modelMapError && <p className="mb-4 rounded-xl border border-critical/40 bg-critical/5 p-3 text-sm text-critical">{view.modelMapError}</p>}

      <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Stat label="Requests this month" value={compactNumber(s.requests)} hint={`${percent(okRate)} answered, ${s.autoRouted} auto-routed`} />
        <Stat label="Spend" value={usd(s.spendUsd)} hint={`of ${usd(view.monthlyUsd)} gateway budget`} tone={view.monthlyUsd > 0 && s.spendUsd > view.monthlyUsd * 0.8 ? "warning" : undefined} />
        <Stat label="Saved by routing" value={usd(s.savingsUsd)} hint={`vs ${usd(s.baselineUsd)} on the model asked for or ${modelName(view.savingsBaseline)}`} tone={s.savingsUsd > 0 ? "good" : undefined} />
        <Stat label="Time to first token" value={ms(s.ttftP50Ms)} hint={`p95 ${ms(s.ttftP95Ms)}`} />
        <Stat label="Rescued by fallback" value={String(s.rescued)} hint={`${s.errors} failed, ${s.rejected} refused`} tone={s.errors ? "warning" : undefined} />
      </div>

      <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Card title="Spend per day, last 14 days" className="lg:col-span-2">
          {view.daily.length === 0 ? (
            <Empty>No requests yet. Connect an app with a gateway key.</Empty>
          ) : (
            <BarChart
              label="Gateway spend per day, last 14 days"
              format="usd"
              points={view.daily.map((d) => ({
                key: d.day,
                label: shortDay(d.day),
                value: d.costUsd,
                detail: `${shortDay(d.day)}: ${usd(d.costUsd)} over ${d.requests} request${d.requests === 1 ? "" : "s"}, saved ${usd(d.savingsUsd)}`,
              }))}
            />
          )}
        </Card>
        <Setup view={view} />
      </div>

      <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card title="Providers" action={<span className="text-xs">direct first, OpenRouter last</span>}>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-ink-2">
                <tr>
                  <th className="py-1 pr-2 font-medium">Provider</th>
                  <th className="px-2 py-1 font-medium">Key</th>
                  <th className="px-2 py-1 text-right font-medium">Models</th>
                  <th className="px-2 py-1 text-right font-medium">Attempts</th>
                  <th className="px-2 py-1 text-right font-medium">Failed</th>
                  <th className="px-2 py-1 text-right font-medium">p50 TTFT</th>
                  <th className="py-1 pl-2 text-right font-medium">Cost</th>
                </tr>
              </thead>
              <tbody>
                {view.providers.map((p) => {
                  const st = view.byProvider.find((b) => b.provider === p.name);
                  return (
                    <tr key={p.name} className="border-t border-line">
                      <td className="py-2 pr-2">
                        {p.label}
                        <div className="text-xs text-ink-3">{p.format === "anthropic" ? "Anthropic format" : "OpenAI format"}</div>
                      </td>
                      <td className="px-2 py-2">
                        {p.disabled ? <Badge tone="neutral">Off</Badge> : p.keyPresent ? <Badge tone="good">Found</Badge> : <Badge tone="warning">No key</Badge>}
                        {!p.keyPresent && <div className="font-mono text-[11px] text-ink-3">{p.secretName}</div>}
                      </td>
                      <td className="tabular px-2 py-2 text-right">{p.modelsServed}</td>
                      <td className="tabular px-2 py-2 text-right">{st?.attempts ?? 0}</td>
                      <td className="tabular px-2 py-2 text-right" title={st?.lastError ?? undefined}>
                        {st ? percent(st.failureRate) : "–"}
                      </td>
                      <td className="tabular px-2 py-2 text-right">{ms(st?.ttftP50Ms ?? null)}</td>
                      <td className="tabular py-2 pl-2 text-right">{usd(st?.costUsd ?? 0)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {view.health.some((h) => h.restingUntil) && (
            <p className="mt-2 text-xs text-warning">
              Resting after repeated failures: {view.health.filter((h) => h.restingUntil).map((h) => `${h.provider} for ${modelName(h.model)}`).join(", ")}.
            </p>
          )}
        </Card>

        <Card title="Models served">
          {view.byModel.length === 0 ? (
            <Empty>Nothing served yet.</Empty>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-ink-2">
                  <tr>
                    <th className="py-1 pr-2 font-medium">Model</th>
                    <th className="px-2 py-1 font-medium">Via</th>
                    <th className="px-2 py-1 text-right font-medium">Calls</th>
                    <th className="px-2 py-1 text-right font-medium">p50 TTFT</th>
                    <th className="px-2 py-1 text-right font-medium">tok/s</th>
                    <th className="py-1 pl-2 text-right font-medium">Cost</th>
                  </tr>
                </thead>
                <tbody>
                  {view.byModel.map((m) => (
                    <tr key={`${m.model}|${m.provider}`} className="border-t border-line">
                      <td className="py-2 pr-2 font-mono text-xs">{modelName(m.model)}</td>
                      <td className="px-2 py-2 text-xs text-ink-2">{m.provider}</td>
                      <td className="tabular px-2 py-2 text-right">
                        {m.requests}
                        {m.errors > 0 && <span className="text-critical"> ({m.errors} failed)</span>}
                      </td>
                      <td className="tabular px-2 py-2 text-right">{ms(m.ttftP50Ms)}</td>
                      <td className="tabular px-2 py-2 text-right">{m.outputTps ?? "–"}</td>
                      <td className="tabular py-2 pl-2 text-right">{usd(m.costUsd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      <Card title="Gateway keys" className="mb-4" action={<span className="text-xs">one per app, so spend is split by app</span>}>
        {view.keys.length === 0 ? (
          <p className="mb-3 text-sm text-ink-2">No keys yet. Make one for each app that will call the gateway.</p>
        ) : (
          <div className="mb-4 overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-ink-2">
                <tr>
                  <th className="py-1 pr-2 font-medium">Name</th>
                  <th className="px-2 py-1 font-medium">Key</th>
                  <th className="px-2 py-1 text-right font-medium">Requests</th>
                  <th className="px-2 py-1 text-right font-medium">This month</th>
                  <th className="px-2 py-1 text-right font-medium">Cap</th>
                  <th className="py-1 pl-2 font-medium" />
                </tr>
              </thead>
              <tbody>
                {view.keys.map((k) => (
                  <tr key={k.id} className="border-t border-line">
                    <td className="py-2 pr-2 font-mono text-xs">
                      {k.name} {k.disabledAt && <Badge tone="neutral">Off</Badge>}
                    </td>
                    <td className="px-2 py-2 font-mono text-xs text-ink-2">{k.prefix}</td>
                    <td className="tabular px-2 py-2 text-right">{k.monthRequests}</td>
                    <td className="tabular px-2 py-2 text-right">{usd(k.monthSpendUsd)}</td>
                    <td className="tabular px-2 py-2 text-right">{k.monthlyLimitUsd === null ? "none" : usd(k.monthlyLimitUsd)}</td>
                    <td className="py-2 pl-2 text-right">
                      <GatewayKeyToggle name={k.name} disabled={k.disabledAt !== null} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <GatewayKeyForm />
      </Card>

      <Card title="Recent requests" action={<span className="text-xs">no prompts or answers are stored</span>}>
        {view.recent.length === 0 ? (
          <Empty>No requests yet.</Empty>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-ink-2">
                <tr>
                  <th className="py-1 pr-2 font-medium">Time</th>
                  <th className="px-2 py-1 font-medium">App</th>
                  <th className="px-2 py-1 font-medium">Asked for → served by</th>
                  <th className="px-2 py-1 font-medium">Job</th>
                  <th className="px-2 py-1 text-right font-medium">TTFT</th>
                  <th className="px-2 py-1 text-right font-medium">Tokens in/out</th>
                  <th className="px-2 py-1 text-right font-medium">Cost</th>
                  <th className="py-1 pl-2 font-medium">Result</th>
                </tr>
              </thead>
              <tbody>
                {view.recent.map((r) => (
                  <tr key={r.id} className="border-t border-line align-top" title={r.reason ?? undefined}>
                    <td className="tabular whitespace-nowrap py-2 pr-2 text-xs text-ink-2">{dayOf(r.ts, tz) === today ? timeOf(r.ts, tz) : `${dayOf(r.ts, tz)}, ${timeOf(r.ts, tz)}`}</td>
                    <td className="px-2 py-2 text-xs">
                      <span className="font-mono">{r.clientKey ?? "–"}</span>
                      <div className="text-ink-3">{r.format === "anthropic" ? "Anthropic" : "OpenAI"} format</div>
                    </td>
                    <td className="px-2 py-2 text-xs">
                      <span className="font-mono">{r.requestedModel === "auto" ? "auto" : modelName(r.requestedModel)}</span> →{" "}
                      <span className="font-mono">{r.routedModel ? modelName(r.routedModel) : "–"}</span>
                      <div className="text-ink-3">
                        via {r.provider ?? "–"}
                        {r.passthrough ? ", passed through" : r.routedModel ? ", translated" : ""}
                        {r.attempts > 1 ? `, ${r.attempts} tries` : ""}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2 text-xs">{r.skill ? `${r.skill} · ${r.difficulty}` : "named model"}</td>
                    <td className="tabular px-2 py-2 text-right text-xs">{ms(r.ttftMs)}</td>
                    <td className="tabular whitespace-nowrap px-2 py-2 text-right text-xs">
                      {compactNumber(r.inputTokens)}/{compactNumber(r.outputTokens)}
                      {r.cachedTokens > 0 && <div className="text-ink-3">{percent(r.cachedTokens / Math.max(1, r.inputTokens))} cached</div>}
                    </td>
                    <td className="tabular whitespace-nowrap px-2 py-2 text-right text-xs">
                      {usd(r.costUsd)}
                      {r.baselineCostUsd !== null && r.baselineCostUsd > r.costUsd && <div className="text-good">−{usd(r.baselineCostUsd - r.costUsd)}</div>}
                    </td>
                    <td className="py-2 pl-2 text-xs">
                      <Badge tone={OUTCOME_TONE[r.outcome]}>{r.outcome === "ok" ? "OK" : `${r.outcome} ${r.status}`}</Badge>
                      {r.error && <div className="mt-1 max-w-56 text-ink-3">{r.error}</div>}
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
