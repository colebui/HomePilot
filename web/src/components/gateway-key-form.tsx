"use client";

import { useActionState, useOptimistic, useState, useTransition } from "react";
import { createGatewayKey, setGatewayKeyDisabled, type GatewayKeyState } from "@/app/actions";

/** Makes a gateway key and shows it once. The page never stores it. */
export function GatewayKeyForm() {
  const [state, action, pending] = useActionState<GatewayKeyState, FormData>(createGatewayKey, { error: null });
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <form action={action} className="flex flex-wrap items-end gap-2 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-ink-2">Name</span>
          <input name="name" required placeholder="claude-code" pattern="[a-z0-9][a-z0-9_.\-]{0,39}" className="w-40 rounded-lg border border-line bg-page px-2 py-1 font-mono outline-none focus:border-accent" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-ink-2">Monthly cap $</span>
          <input name="limit" inputMode="decimal" placeholder="none" className="w-24 rounded-lg border border-line bg-page px-2 py-1 tabular outline-none focus:border-accent" />
        </label>
        <button type="submit" disabled={pending} className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50">
          {pending ? "Making…" : "Make key"}
        </button>
      </form>
      <div aria-live="polite">
        {state.error && <p className="text-xs text-critical">{state.error}</p>}
        {state.key && (
          <div className="rounded-xl border border-warning/40 bg-warning/5 p-3 text-sm">
            <p className="mb-2 text-xs text-ink-2">
              Key for <span className="font-mono">{state.name}</span>. Copy it now: it is not shown again (HomePilot keeps only a hash).
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all rounded bg-surface-2 px-2 py-1 font-mono text-xs" data-testid="new-gateway-key">
                {state.key}
              </code>
              <button
                type="button"
                className="rounded-lg border border-line px-2 py-1 text-xs hover:border-line-strong"
                onClick={() => {
                  void navigator.clipboard?.writeText(state.key!).then(() => setCopied(true));
                }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export function GatewayKeyToggle({ name, disabled }: { name: string; disabled: boolean }) {
  const [optimistic, setOptimistic] = useOptimistic(disabled);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          setError(null);
          start(async () => {
            setOptimistic(!optimistic);
            const r = await setGatewayKeyDisabled(name, !optimistic);
            if (!r.ok) setError(r.error ?? "Could not change it.");
          });
        }}
        className="rounded-lg border border-line px-2 py-0.5 text-xs hover:border-line-strong disabled:opacity-50"
      >
        {optimistic ? "Turn on" : "Turn off"}
      </button>
      {error && <span className="text-xs text-critical">{error}</span>}
    </span>
  );
}
