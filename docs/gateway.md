# Model gateway

HomePilot includes a small self-hosted model gateway. It works like OpenRouter but runs on your
own machine and uses your own provider keys. Any app that speaks the OpenAI or the Anthropic API
can point at it, including Claude Code, the OpenAI and Anthropic SDKs, and plain `curl`. For each
request the gateway:

1. checks the app's gateway key, its rate limit and its monthly cap;
2. picks a model: the one the app named, or, for `model: "auto"`, the cheapest model on your
   checklist that is good enough for the request (the same selector as [routing.md](routing.md));
3. sends the request straight to the provider with your key (Anthropic, OpenAI, Google Gemini or
   DeepSeek), with OpenRouter as the last resort;
4. falls back to the next provider or model if one fails before any of the answer has been sent;
5. records the request: tokens, cost, time to first token, which attempts failed, and what the
   same request would have cost on a baseline model.

Nothing is stored about prompts or answers. Only counts, models and timings are kept.

```
app (Claude Code, SDK, script)
   │  OpenAI /v1/chat/completions  or  Anthropic /v1/messages
   ▼
gateway ── key check, limits ── router (auto, aliases, checklist, sticky sessions, provider health)
   │
   ├── same format as the provider?  forward the body as is (only the model changes)
   └── different format?             translate through one internal format
   ▼
Anthropic · OpenAI · Google Gemini (OpenAI-compatible endpoint) · DeepSeek · OpenRouter (last)
```

## Start it

```bash
homepilot gateway keys create claude-code --limit 40     # prints a key once; only a hash is kept
homepilot gateway serve                                   # 127.0.0.1:8788
homepilot gateway serve --demo                            # simulated answers, no keys, no cost
```

`homepilot run` also starts it when `HOMEPILOT_GATEWAY_ENABLED=true`. It listens on loopback
only. Put it behind something like Tailscale before you reach it from another machine.

Provider keys are read like the others: from the environment, then from the Keychain (service
`homepilot`). Each one is optional, and a model is only served by providers that have a key.

| Key | Provider |
| --- | --- |
| `OPENROUTER_API_KEY` | OpenRouter: reaches every model, used last |
| `ANTHROPIC_API_KEY` | Claude models, direct |
| `OPENAI_API_KEY` | OpenAI models, direct |
| `GEMINI_API_KEY` | Gemini models, direct (Google AI Studio key) |
| `DEEPSEEK_API_KEY` | DeepSeek models, direct |

## Claude Code

Put these in your shell profile, not in a project's `.env` (Claude Code may read a project's
`.env` into the session):

```bash
export ANTHROPIC_BASE_URL=http://127.0.0.1:8788
export ANTHROPIC_AUTH_TOKEN=hpk-...        # the gateway key
export ANTHROPIC_API_KEY=""                # so Claude Code does not use your Anthropic login
export ANTHROPIC_MODEL=auto                # or a model id such as google/gemini-4-neon
export CLAUDE_CODE_GATEWAY_HINT_HEADERS=1  # lets the gateway tell side requests from the main turn
```

How Claude Code's requests are handled:

- **Claude model names** (`claude-sonnet-5-5` and so on) go to that Claude model by default
  (`HOMEPILOT_GATEWAY_CLAUDE_NAMES=pass`). Set it to `route` to let the router replace them with
  a cheaper model of similar strength (Haiku-class names count as easy, Opus as hard).
- **Claude to Anthropic is passed through.** The body is forwarded unchanged apart from the model,
  and the stream is relayed byte for byte. Prompt caching, extended thinking signatures and
  every `anthropic-beta` header keep working.
- **Claude Code to another provider is translated.** Messages, tool calls, tool results, images
  and streaming are converted to the OpenAI format and back. Thinking from non-Anthropic models
  is not shown to Claude Code, because Claude Code expects signed thinking blocks.
- **Side requests** (titles, summaries, compaction) are marked by Claude Code's hint headers and
  routed as easy jobs. Subagents are routed one step easier than the main turn.
- **Sticky sessions.** Once a session gets a model, it keeps it for an hour
  (`HOMEPILOT_GATEWAY_STICKY_MINUTES`) unless a later turn is clearly harder. Switching models
  mid-conversation throws away the provider's prompt cache, so the gateway avoids it.
- The model list (`/v1/models`) has `auto` and every checked model a key can reach. Claude Code's
  picker only lists the Claude ones, but `/model <id>` accepts any of them.

This was tried with the real Claude Code CLI against `gateway serve --demo`: a one-shot prompt
completed, the title request was routed as an easy side request, and the main turn went to the
cheapest model on the checklist.

## OpenAI SDKs and other apps

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8788/v1", api_key="hpk-...")
client.chat.completions.create(model="auto", messages=[{"role": "user", "content": "Hi"}])
```

The same OpenRouter-style extras work: `model: "auto"`, `auto:coding` (or `auto:reasoning`,
`auto:extraction`, `auto:general`) to fix the skill, `models: [...]` for your own fallback list,
`x-homepilot-difficulty: 1-5` to set the difficulty, and aliases from
`HOMEPILOT_GATEWAY_ALIASES` (for example `{"fast": "deepseek/deepseek-v4.1-flash-1017"}`).
Every answer carries `x-homepilot-model`, `x-homepilot-provider`, `x-homepilot-route` and
`x-homepilot-request-id` headers.

## How "auto" picks

The request is sized up with plain rules, not a model call, so routing adds no cost or delay:

- **Skill.** Coding if the request carries coding tools (file edits, shell) or code; extraction if
  it asks for JSON; reasoning on words like "prove" or "analyze"; general otherwise.
- **Difficulty 1 to 5.** It starts at 2 (3 for a coding agent with several tools), goes up for long
  conversations (more than 30k and 100k tokens, not counting the system prompt and tool list),
  for many tools, for "refactor/migrate/architecture"-style asks and for a large thinking
  budget, and goes down for short, simple asks and for subagents.
- The selector then takes the cheapest checked model whose Artificial Analysis score for that
  skill is high enough, and adds up to two stronger models as fallbacks
  (`HOMEPILOT_GATEWAY_MAX_MODELS`). Models too small for the conversation are skipped.

`homepilot gateway route "<prompt>" [--tools]` shows the decision without calling anything.

## Fallbacks and provider health

- Each model is tried on its providers in order: direct first, OpenRouter last. Then the next model.
- The gateway holds back the answer until the first content arrives. If a provider fails before
  that (rate limit, overload, 5xx, timeout, empty answer), the client never sees the failure and
  the next provider is tried. After content has been sent, a failure ends the stream with an
  error event in the client's format, as OpenRouter does.
- A bad request (a 400 such as a malformed tool schema) is not retried. The provider's own error
  is returned so the app can show it.
- Three failures in a row put a provider on a 60-second rest, so a provider that is down does
  not cost every request a timeout.
- Claude Code's retry signals (`retry-after`, `x-should-retry`, rate-limit headers) are passed back.

## Keys, limits and money

- Gateway keys are separate from provider keys: one per app, so spend is split by app. They look
  like `hpk-...`, are shown once, and only their SHA-256 hash is stored.
- Each key can have a monthly cap and a requests-per-minute limit. The gateway has its own
  monthly budget (`HOMEPILOT_GATEWAY_MONTHLY_USD`, default $50), separate from HomePilot's own
  model budget, so heavy Claude Code use cannot stop your reminders.
- The provider keys' own caps (`homepilot keys limit`) still apply to gateway traffic.
- **Savings** compare the actual cost with the same tokens on the model the app asked for, or,
  for `auto`, on `HOMEPILOT_GATEWAY_SAVINGS_BASELINE` (default Claude Sonnet 5.5).
- Costs come from the provider when it reports them (OpenRouter does), otherwise from the price
  book. Cache writes are priced as normal input tokens, so Anthropic cache-heavy sessions are
  slightly underestimated.

The dashboard's Gateway page shows requests, spend, savings, TTFT, fallbacks, each provider's
health, each model's speed, the keys (with a form to make one) and the last 30 requests.
`homepilot gateway status` prints the same numbers.

## Before using it for real

- The checked models' OpenRouter names were confirmed on the Mac on 2026-12-10. The direct
  names for OpenAI, Gemini and DeepSeek are guesses from the catalog ids, because no direct keys
  were set then. After adding a direct key, run `homepilot gateway models --check --write`. It
  asks each provider for its model list and records the names that exist. Until then, a wrong
  name fails over to OpenRouter, which costs time but not correctness.
- On OpenRouter a reasoning model's thinking counts against `max_tokens`. When an app asks for
  fewer than 1024 tokens and no reasoning, the gateway sends 1024 so the answer is not used up by
  thinking. A first run with a 20-token limit came back empty before this. The app may get a
  slightly longer answer than it asked for, and only tokens actually produced are billed.
- Image generation is not offered through the gateway (HomePilot's agent still makes images
  through OpenRouter).
- First real run on the Mac mini, 2026-12-10, through OpenRouter only: OpenAI-style, Anthropic-style
  and a real Claude Code turn all answered. Claude Code's main turn went to GPT-6.1 Terra and its
  side request to Hunyuan Flash. Five requests cost $0.013, against $0.040 on Sonnet 5.5.

## Compared with OpenRouter

| | OpenRouter | HomePilot gateway |
| --- | --- | --- |
| Where it runs | Hosted | Your machine, loopback only |
| Keys | One OpenRouter key, or your own keys (BYOK) | Your own provider keys, OpenRouter as a fallback |
| Price | Provider prices, a fee when buying credits | Provider prices, nothing on top |
| Auto routing | Auto Router (NotDiamond) | Plain rules plus Artificial Analysis scores and your checklist |
| Fallbacks | Across providers and `models` | Same idea: providers, then models, before the first token |
| Models | Hundreds | The models on your checklist |
| Formats | OpenAI, Anthropic | OpenAI, Anthropic |
| Usage data | Activity page, per key | Dashboard page, per key, with savings against a baseline |

The point is not to replace OpenRouter, which is still the last fallback here, but to own the
routing, see every decision, and pay providers directly when that is cheaper.
