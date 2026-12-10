"use client";

import { useActionState, useRef } from "react";
import { startAgent, type AgentState } from "@/app/actions";

const EXAMPLES = [
  "plan a cheap weekend trip to Austin and make a poster image for it",
  "write a python script that renames my photos by the date they were taken",
  "compare three budget laptops for coding and recommend one",
];

/** Ask the agent for anything that produces text or images. It plans, routes, tests and escalates. */
export function AgentBox({ demo }: { demo: boolean }) {
  const [state, action, pending] = useActionState<AgentState, FormData>(startAgent, { error: null });
  const input = useRef<HTMLTextAreaElement>(null);
  return (
    <div>
      <form action={action} className="space-y-2">
        <label htmlFor="agent-text" className="sr-only">
          What should the agent do?
        </label>
        <textarea
          ref={input}
          id="agent-text"
          name="text"
          rows={3}
          maxLength={4000}
          placeholder="What should the agent do?"
          className="w-full resize-y rounded-xl border border-line bg-page px-3 py-2.5 text-sm outline-none placeholder:text-ink-3 focus:border-accent focus:ring-2 focus:ring-accent/20"
        />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap gap-1.5">
            {EXAMPLES.map((ex) => (
              <button
                key={ex}
                type="button"
                onClick={() => {
                  if (input.current) {
                    input.current.value = ex;
                    input.current.focus();
                  }
                }}
                className="rounded-full border border-line px-2.5 py-1 text-xs text-ink-2 hover:border-line-strong hover:text-ink"
              >
                {ex.length > 44 ? `${ex.slice(0, 42)}…` : ex}
              </button>
            ))}
          </div>
          <button type="submit" disabled={pending} className="rounded-xl bg-ink px-4 py-2.5 text-sm font-medium text-page hover:opacity-90 disabled:opacity-50">
            {pending ? "Starting…" : "Run"}
          </button>
        </div>
      </form>
      <p className="mt-2 text-xs text-ink-3">
        Text and images only: the agent never sends, buys or books anything. Each run is capped in dollars.{demo && " Demo: runs are made up."}
      </p>
      <div aria-live="polite" className="empty:hidden">
        {state.error && <p className="mt-2 rounded-xl bg-critical-soft px-3 py-2 text-sm text-critical">{state.error}</p>}
      </div>
    </div>
  );
}
