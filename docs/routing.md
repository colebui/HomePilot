# Auto routing, agents and the harness question

HomePilot can take a request ("plan a cheap weekend trip to Austin and make a poster for it"),
split it into jobs, give each job to its own agent on the cheapest model that is good enough for
that job, check every answer with automatic tests, and move a job to a stronger model when its
answer fails. Which models it may use is a checklist you control. Models are ranked with
benchmark data from [Artificial Analysis](https://artificialanalysis.ai/), and the ranking is
corrected by how each model actually does on your jobs.

Everything here runs offline with simulated models (`HOMEPILOT_MODEL_PROVIDER=mock`, the default),
so it can be tried and tested with no key and no cost.

## Do we need a harness?

A harness is the loop around a model: plan, call the model, check the result, retry, keep state,
and enforce limits. OpenRouter routes one call to one model and can fall back when a provider is
down, but it does not plan, it does not know whether an answer was any good, and it does not keep
your allow-list or cost caps. So for "I ask, it gets it done", **yes, a harness is needed**. The
recommendation is to keep it small and own it, and to borrow one only for coding:

1. **Personal-assistant work (text and images): use HomePilot's own small harness.** It is the
   orchestrator in `src/routing/` (under 2,000 lines including the selector, checks and key tracking). The parts that
   matter for a personal agent are specific to HomePilot: the allow-list, per-run and per-key
   dollar caps, the audit trail, privacy (no prompts stored), and the policy layer that must
   approve anything that acts in the world. A general agent framework would add a large
   dependency and still need all of those written by hand.
2. **Coding work: do not build a coding harness; call an existing one.** Artificial Analysis's
   coding-agent data shows the harness moves results as much as the model does. The same model
   scores 36 to 39 across four harnesses (GLM-5.3-Flash) or 21 to 26 (GPT-6 Luna), and cost per
   task varies three to six times. The next step for code is a "coding worker": a job type that
   runs Claude Code, Codex or OpenCode on the Mac in a throwaway directory, with the project's
   own test suite as the job's tests. That runs a shell, so it waits for your go-ahead. It is not
   built.
3. **Actions in the world** (calendar, shopping, sending messages) stay out of the orchestrator.
   They are tools behind the existing policy engine, with tiers and approvals
   ([security-model.md](security-model.md)). When they are added, a job asks for a tool and the
   policy engine decides, exactly as it does for texts today.
4. **OpenRouter stays the transport.** One key, one bill, every model. `openrouter/auto` is not
   used, because it cannot honour your checklist, your rankings or your test results.

## How a request flows

```
"agent plan a cheap weekend in Austin and make a poster"
   │
   ▼
Orchestrator (planner)  model = cheapest enabled that clears "reasoning, difficulty 3"
   │  returns JSON: jobs, skill + difficulty for each, dependencies, automatic tests
   ▼
┌──────────────── jobs without dependencies run side by side ────────────────┐
│ options  (reasoning 3) → gpt-6.1-terra        poster (image 3) → nano-banana-3 │
└───────────────────────────────────────────────────────────────────────────────┘
   │ results and NOTE: lines are shared with later jobs (the blackboard)
   ▼
draft (general 2, uses options) → hy4-flash ✗ failed "must contain next step"
                                → gpt-6.1-terra ✓   (escalated one step up)
   ▼
final (synthesis) → one answer, plus the image
   ▼
Reply by text or on the dashboard: answer, jobs, escalations, models, cost
```

- **Skills**: general (writing, everyday questions), reasoning (planning, analysis), coding,
  extraction (reading and classifying text), image.
- **Difficulty 1 to 5** sets a minimum skill score: 0, 35, 55, 75, 90 (out of 100, where 100 is
  the best model in the rankings). The selector picks the **cheapest enabled model that clears
  the bar**, and lines up every stronger enabled model behind it as the escalation ladder.
- **Tests** are written by the planner for each job: `contains`, `not_contains`, `regex`,
  `min_length`, `max_length`, `json` (with required keys), `has_image`, and `judge` (a cheap model
  answers pass or fail against one criterion; at most one per job). Every text job also gets
  "not empty", and every image job gets "has an image".
- **Escalation inside a job**: a failed answer is retried on the next stronger model, with the
  failed checks quoted back. The top model gets one more try, then the job is marked failed.
  Jobs that depend on a failed job are skipped; the run is reported as partly done.
- **Escalation over time**: every try is stored (`agent_attempts`). When a model fails 40% or more
  of its last 20 tries at a skill (after at least 5), it loses up to 40 points for that skill, so
  the selector starts with something stronger. When first tries at a skill and difficulty keep
  failing, the bar for that pair goes up by 10 or 20. Both recover as recent tries pass.
  Tune with `HOMEPILOT_ESCALATION_FAILURE_RATE`, `_MIN_SAMPLES` and `_WINDOW`.
- **Limits**: at most `HOMEPILOT_AGENT_MAX_JOBS` jobs (6), `HOMEPILOT_AGENT_MAX_ATTEMPTS` tries
  per job (3), `HOMEPILOT_AGENT_MAX_RUN_USD` per run ($0.50), plus the existing monthly budget and
  an optional monthly cap per API key. A run that hits a cap stops and says so.
- **No side effects**: the orchestrator only produces text and images. The planner is told never
  to plan actions in the world, and it has no tools to take them.

## Rankings

`rankings/artificialanalysis.json` holds:

- `llm`: Intelligence Index, cost and time per task, time to first (answer) token, output speed,
  prices, context window;
- `codingAgents`: Coding Agent Index by model and harness, cost and time per task;
- `textToImage`: arena Elo, confidence interval, price per 1,000 images;
- `catalog`: the OpenRouter model ids HomePilot may route to, each mapped to its benchmark rows.

Scores per skill: Intelligence Index for general, reasoning and extraction; the best Coding Agent
Index run for coding (or 90% of the intelligence score, marked as an estimate); Elo for images.
Models in your tier lists that the file does not know are scored by their tier.

**Where the seed came from.** The build sandbox cannot reach artificialanalysis.ai, so the file
was seeded on 2026-12-10 from the public leaderboard pages through a web reader. The LLM page was
cut off partway, and the coding-agents page draws its numbers in the browser, so coding rows come
from a third-party write-up of Coding Agent Index v2.1 (data of 2026-11-16) and from Artificial
Analysis's harness comparison. Catalog ids marked `idVerified: false` (Claude Opus, Sonnet and
Haiku 5.5) were not visible in OpenRouter's catalog listing and may need correcting.

**Refreshing.** `homepilot rankings refresh` calls the official Data API
(`https://artificialanalysis.ai/api/v2`) with `ARTIFICIAL_ANALYSIS_API_KEY`: the free tier covers
the LLM list and the text-to-image arena (100 requests a day); the coding-agent endpoint needs a
Pro key, and without one the old coding rows are kept. The catalog is never changed by a refresh.
`homepilot models sync` refreshes prices from OpenRouter and lists catalog ids OpenRouter does not
know. **Attribution to Artificial Analysis is required** wherever the data is shown; the
dashboard and CLI show it.

## What is tracked

Every model call (`llm_calls`) now also records **time to first token** (agent jobs stream their
answers), **output tokens per second**, the job's skill and difficulty, which **API key** paid,
OpenRouter's generation id, the upstream provider and the finish reason, on top of tokens, cost,
latency, retries and outcome. Runs, jobs and every try are in `agent_runs`, `agent_jobs` and
`agent_attempts`. The final answer of a run is stored (your own request's result); prompts and
per-job outputs are not. Generated images are kept in memory for the last 20 runs only.

API keys are tracked in `api_keys` without the key itself: where it was found (environment or
Keychain), an 8-character SHA-256 fingerprint, spend and calls this month, an optional monthly
cap (calls stop at it), and the last usage check from OpenRouter's `GET /key`.

## Using it

Text HomePilot `agent <request>`, use the **Agent** page on the dashboard, or run
`homepilot agent "<request>"` for the full trace. Admin tools:

| Where | What |
| --- | --- |
| Dashboard **Models** | The checklist (tick to allow), who gets picked for each skill and difficulty, scores per skill, price, measured calls, TTFT, latency, test pass rate and spend per model, and the three leaderboards |
| Dashboard **Agent** | Ask, recent runs, success and escalation rates, cost; each run shows jobs, every try with its model, TTFT and failed checks, and every model call |
| Dashboard **Keys** | Each key: found or missing, fingerprint, spend, cap (editable), provider's usage |
| `models list / enable / disable / pick <skill> <1-5> / sync` | The same from the terminal; `pick` explains the choice |
| `rankings show / refresh` | Data freshness and refresh |
| `keys`, `keys check`, `keys limit <label> <usd\|off>` | Key status, OpenRouter usage check, caps |

Routing for texts: by default (`HOMEPILOT_ROUTING_MODE=tiers`) texts still use the fixed
fast/balanced/premium lists, so nothing changes on the Mac until you choose. With `auto`, those
lists are rebuilt from the checklist and rankings: reading texts uses the fastest cheap model that
clears "extraction, difficulty 1", and the lists follow the checklist when you change it.

## Code

| File | Role |
| --- | --- |
| `src/routing/rankings.ts` | Rankings file schema, loader, name matching, Data API refresh |
| `src/routing/catalog.ts` | Joins catalog ids, benchmark rows and live prices into per-skill scores |
| `src/routing/allowlist.ts` | The checklist (`routing_models`) |
| `src/routing/selector.ts` | Cheapest good-enough pick and the escalation ladder |
| `src/routing/outcomes.ts` | Try history, model penalties and difficulty bumps |
| `src/routing/checks.ts` | Job test kinds and the checker |
| `src/routing/orchestrator.ts` | Planner, job runner, shared context, escalation, synthesis, run history |
| `src/routing/keys.ts` | Key status, fingerprints, per-key spend and caps |
| `src/routing/demo-provider.ts` | Lets the mock provider play planner, agents and reviewer offline |
| `src/models/router.ts` | `complete()` with an explicit model list (the old tier call uses it too) |
| `src/models/openrouter.ts` | Streaming with TTFT, image output, `GET /key` |
