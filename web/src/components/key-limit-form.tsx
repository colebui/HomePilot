"use client";

import { useActionState } from "react";
import { setKeyLimit, type KeyLimitState } from "@/app/actions";

export function KeyLimitForm({ label, current }: { label: string; current: number | null }) {
  const [state, action, pending] = useActionState<KeyLimitState, FormData>(setKeyLimit, { error: null });
  return (
    <form action={action} className="flex flex-wrap items-center gap-2 text-sm">
      <input type="hidden" name="label" value={label} />
      <label htmlFor={`limit-${label}`} className="text-ink-2">
        Monthly cap $
      </label>
      <input
        id={`limit-${label}`}
        name="limit"
        inputMode="decimal"
        defaultValue={current ?? ""}
        placeholder="none"
        className="w-24 rounded-lg border border-line bg-page px-2 py-1 tabular outline-none focus:border-accent"
      />
      <button type="submit" disabled={pending} className="rounded-lg border border-line px-2.5 py-1 text-xs hover:border-line-strong disabled:opacity-50">
        {pending ? "Saving…" : "Save"}
      </button>
      <span aria-live="polite" className="text-xs">
        {state.error ? <span className="text-critical">{state.error}</span> : state.saved ? <span className="text-good">Saved</span> : null}
      </span>
    </form>
  );
}
