import type { Metadata } from "next";
import { Suspense } from "react";
import { KeyLimitForm } from "@/components/key-limit-form";
import { DemoBanner, ServiceError } from "@/components/status";
import { Badge, Card, Meter, PageHeader, SkeletonPage } from "@/components/ui";
import { usd } from "@/lib/format";
import { HomePilotError } from "@/lib/homepilot/source";
import { getHomePilot } from "@/lib/server/homepilot";

export const metadata: Metadata = { title: "API keys" };

export default function KeysPage() {
  return (
    <>
      <PageHeader title="API keys" subtitle="Which keys HomePilot can find, what each has spent this month, and its cap. Keys themselves never leave the Mac." />
      <Suspense fallback={<SkeletonPage />}>
        <Keys />
      </Suspense>
    </>
  );
}

async function Keys() {
  const hp = await getHomePilot();
  let keys;
  try {
    keys = await hp.keys();
  } catch (err) {
    if (!(err instanceof HomePilotError)) throw err;
    return <ServiceError error={err} />;
  }
  return (
    <>
      {hp.mode === "demo" && <DemoBanner />}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {keys.map((k) => (
          <Card
            key={k.label}
            title={<span className="font-mono">{k.label}</span>}
            action={k.present ? <Badge tone="good">Found in {k.source === "keychain" ? "Keychain" : ".env"}</Badge> : <Badge tone="warning">Missing</Badge>}
          >
            <p className="mb-3 text-sm text-ink-2">{k.purpose}</p>
            <dl className="mb-3 grid grid-cols-2 gap-2 text-sm">
              <dt className="text-ink-2">Name</dt>
              <dd className="font-mono text-xs">{k.secretName}</dd>
              <dt className="text-ink-2">Fingerprint</dt>
              <dd className="font-mono text-xs">{k.fingerprint ?? "–"}</dd>
              <dt className="text-ink-2">This month</dt>
              <dd className="tabular">
                {usd(k.monthSpendUsd)} over {k.monthCalls} call{k.monthCalls === 1 ? "" : "s"}
                {k.monthSimulatedUsd > 0 && <span className="text-ink-3"> (+{usd(k.monthSimulatedUsd)} simulated)</span>}
              </dd>
              {k.lastCheck && (
                <>
                  <dt className="text-ink-2">Provider says</dt>
                  <dd className="tabular">
                    {k.lastCheck.usageUsd !== null ? `${usd(k.lastCheck.usageUsd)} used in total` : "usage unknown"}
                    {k.lastCheck.limitUsd !== null && `, limit ${usd(k.lastCheck.limitUsd)}`}
                    {k.lastCheck.isFreeTier && " (free tier)"}
                  </dd>
                </>
              )}
            </dl>
            {k.monthlyLimitUsd !== null && k.monthlyLimitUsd > 0 && (
              <div className="mb-3">
                <div className="mb-1 flex justify-between text-xs text-ink-2">
                  <span>
                    {usd(k.monthSpendUsd)} of {usd(k.monthlyLimitUsd)} cap
                  </span>
                  <span>Calls stop at the cap</span>
                </div>
                <Meter fraction={k.monthSpendUsd / k.monthlyLimitUsd} label={`${k.label} spend against its monthly cap`} />
              </div>
            )}
            {k.provider === "openrouter" && <KeyLimitForm label={k.label} current={k.monthlyLimitUsd} />}
            {!k.present && (
              <p className="mt-3 text-xs text-ink-2">
                Needed for {k.requiredWhen}. Get one at{" "}
                <a className="underline" href={k.getUrl} target="_blank" rel="noreferrer">
                  {k.getUrl.replace(/^https:\/\//, "")}
                </a>{" "}
                and store it in the Keychain (<span className="font-mono">security add-generic-password -U -s homepilot -a {k.secretName} -w</span>).
              </p>
            )}
          </Card>
        ))}
      </div>
    </>
  );
}
