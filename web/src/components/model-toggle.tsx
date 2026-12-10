"use client";

import { useOptimistic, useState, useTransition } from "react";
import { setModelEnabled } from "@/app/actions";

/** One checkbox on the router's checklist. Optimistic, with the error shown if the service says no. */
export function ModelToggle({ id, label, enabled }: { id: string; label: string; enabled: boolean }) {
  const [optimistic, setOptimistic] = useOptimistic(enabled);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <span className="inline-flex items-center gap-2">
      <input
        type="checkbox"
        aria-label={`Allow ${label}`}
        checked={optimistic}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.checked;
          setError(null);
          start(async () => {
            setOptimistic(next);
            const r = await setModelEnabled(id, next);
            if (!r.ok) setError(r.error ?? "Could not change it.");
          });
        }}
        className="size-4 accent-[var(--accent)]"
      />
      {error && <span className="text-xs text-critical">{error}</span>}
    </span>
  );
}
