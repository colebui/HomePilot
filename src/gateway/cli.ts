import { readFileSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { App } from '../app.js';
import type { Config } from '../config.js';
import { anthropicRequestToIR } from './anthropic.js';
import { PROVIDER_ORDER, PROVIDERS, type ProviderDef, type ProviderSet } from './providers.js';

export const GATEWAY_USAGE = `Model gateway (your own OpenRouter: one endpoint for Claude Code, SDKs and scripts)
  gateway serve [--demo]       Start the gateway on HOMEPILOT_GATEWAY_HOST:PORT (default 127.0.0.1:8788).
                               --demo answers with a simulated model: no keys, no cost
  gateway keys                 Gateway keys, spend this month and limits
  gateway keys create <name> [--limit USD] [--rpm N]
                               Make a key for an app (shown once; only a hash is stored)
  gateway keys disable|enable <name>
  gateway keys limit <name> <usd|off>
  gateway models [--check] [--write]
                               Which checked models the gateway can reach, on which providers, under
                               which names. --check asks each provider for its model list;
                               --write records the confirmed names in the model map file
  gateway route "<prompt>" [--model auto] [--tools]
                               Show which model and providers a request would go to (no call made)
  gateway status               This month's requests, spend, savings, TTFT and fallbacks`;

export function listenGateway(server: Server, host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
}

export function claudeCodeSetup(url: string): string {
  return [
    'Point Claude Code at it (in your shell profile, not a project .env):',
    `  export ANTHROPIC_BASE_URL=${url}`,
    '  export ANTHROPIC_AUTH_TOKEN=<a gateway key from "homepilot gateway keys create claude-code">',
    '  export ANTHROPIC_API_KEY=""',
    '  export ANTHROPIC_MODEL=auto            # or a model id such as google/gemini-4-neon',
    'OpenAI-style apps: base URL ' + `${url}/v1` + ', API key = a gateway key, model = "auto" or a model id.',
  ].join('\n');
}

async function providerModelIds(providers: ProviderSet, def: ProviderDef): Promise<string[]> {
  const key = providers.key(def);
  if (!key) throw new Error('no key');
  const base = providers.baseUrl(def);
  const res =
    def.format === 'anthropic'
      ? await providers.fetch(`${base}/models?limit=1000`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, signal: AbortSignal.timeout(15_000) })
      : await providers.fetch(`${base}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { data?: { id?: unknown }[] };
  // Gemini lists ids as "models/gemini-...".
  return (body.data ?? []).map((m) => String(m.id ?? '').replace(/^models\//, '')).filter(Boolean);
}

export async function gatewayCommand(app: App, config: Config, args: string[], helpers: { flag: (a: string[], n: string) => string | undefined; has: (a: string[], n: string) => boolean; fail: (m: string) => never }): Promise<{ keepOpen: boolean }> {
  const { flag, has, fail } = helpers;
  const sub = args.shift() ?? 'status';
  const g = config.gateway;

  if (sub === 'serve') {
    const demo = has(args, 'demo');
    const port = Number(flag(args, 'port') ?? g.port);
    const server = app.gateway().createServer();
    await listenGateway(server, g.host, port);
    const url = `http://${g.host === '0.0.0.0' ? '127.0.0.1' : g.host}:${port}`;
    console.log(`Model gateway on ${url}${demo || app.gatewayProviders().mock ? ' (DEMO: simulated answers, nothing billed)' : ''}.`);
    const available = app.gatewayProviders().available().map((p) => p.label);
    console.log(`Providers with keys: ${available.length ? available.join(', ') : 'none (see "homepilot keys")'}.`);
    if (!app.gatewayKeys.list().some((k) => !k.disabledAt)) console.log('No gateway keys yet. Make one: homepilot gateway keys create claude-code');
    if (g.host !== '127.0.0.1' && g.host !== 'localhost') console.log(`Listening on ${g.host}: every request still needs a gateway key.`);
    console.log(claudeCodeSetup(url));
    const stop = (): void => {
      server.close();
      app.close();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return { keepOpen: true };
  }

  if (sub === 'keys') {
    const action = args.shift();
    if (action === 'create') {
      const name = args.shift() ?? fail('Usage: homepilot gateway keys create <name> [--limit USD] [--rpm N]');
      const limit = flag(args, 'limit');
      const rpm = flag(args, 'rpm');
      const made = app.gatewayKeys.create(name, { monthlyLimitUsd: limit ? Number(limit) : null, rpmLimit: rpm ? Number(rpm) : null });
      console.log(`Key "${made.record.name}" (shown once, copy it now):\n\n  ${made.key}\n`);
      console.log('Only a hash is stored. If you lose it, disable this key and make another.');
    } else if (action === 'disable' || action === 'enable') {
      const name = args.shift() ?? fail(`Usage: homepilot gateway keys ${action} <name>`);
      app.gatewayKeys.setDisabled(name, action === 'disable');
      console.log(`${action === 'disable' ? 'Disabled' : 'Enabled'} ${name}.`);
    } else if (action === 'limit') {
      const name = args[0] ?? fail('Usage: homepilot gateway keys limit <name> <usd|off>');
      const v = args[1] ?? fail('Usage: homepilot gateway keys limit <name> <usd|off>');
      app.gatewayKeys.setLimits(name, { monthlyLimitUsd: v === 'off' ? null : Number(v) });
      console.log(v === 'off' ? `Removed the cap on ${name}.` : `${name} is capped at $${Number(v).toFixed(2)} a month.`);
    } else {
      const keys = app.gatewayKeys.list();
      if (!keys.length) console.log('No gateway keys. Make one: homepilot gateway keys create <name>');
      for (const k of keys) {
        console.log(
          `${k.disabledAt ? '[off]' : '[on] '} ${k.name.padEnd(20)} ${k.prefix}  this month: $${k.monthSpendUsd.toFixed(4)}, ${k.monthRequests} request(s)${k.monthSimulatedUsd ? ` (+$${k.monthSimulatedUsd.toFixed(4)} simulated)` : ''}${k.monthlyLimitUsd != null ? `, cap $${k.monthlyLimitUsd.toFixed(2)}` : ''}${k.rpmLimit ? `, ${k.rpmLimit}/min` : ''}${k.lastUsedAt ? `, last used ${k.lastUsedAt}` : ''}`,
        );
      }
    }
    return { keepOpen: false };
  }

  if (sub === 'models') {
    const check = has(args, 'check');
    const write = has(args, 'write');
    const providers = app.gatewayProviders();
    const enabled = app.catalog().filter((m) => m.kind === 'text' && app.allowlist.isEnabled(m.id));
    const lists = new Map<string, Set<string> | string>();
    if (check) {
      for (const def of providers.available()) {
        try {
          lists.set(def.name, new Set(await providerModelIds(providers, def)));
        } catch (err) {
          lists.set(def.name, err instanceof Error ? err.message : 'failed');
        }
      }
    }
    const confirmed: Record<string, string[]> = {};
    console.log(`Checked text models and where the gateway can send them (provider: its own name for the model)${check ? '; ok = in the provider\'s model list' : ''}:`);
    for (const m of enabled) {
      const eps = providers.endpointsFor(m.id);
      const parts = eps.map((e) => {
        const list = lists.get(e.provider.name);
        let mark = '';
        if (list instanceof Set) {
          const found = list.has(e.nativeModel);
          if (found) (confirmed[e.provider.name] ??= []).push(e.nativeModel);
          mark = found ? ' ok' : ' NOT FOUND';
        } else if (typeof list === 'string') mark = ` (check failed: ${list})`;
        return `${e.provider.name}: ${e.nativeModel}${mark}${!check && !e.verified ? ' (unverified)' : ''}`;
      });
      console.log(`  ${m.id.padEnd(38)} ${parts.length ? parts.join(' | ') : 'no provider key can reach it'}`);
    }
    const unused = PROVIDER_ORDER.filter((n) => !providers.available().some((p) => p.name === n));
    if (unused.length) console.log(`\nNo key for: ${unused.map((n) => PROVIDERS[n].label).join(', ')} (see "homepilot keys").`);
    if (check && write) {
      const raw = JSON.parse(readFileSync(g.modelMapPath, 'utf8')) as { verified?: Record<string, string[]> };
      raw.verified = { ...(raw.verified ?? {}) };
      for (const [p, ids] of Object.entries(confirmed)) raw.verified[p] = [...new Set([...(raw.verified[p] ?? []), ...ids])].sort();
      writeFileSync(g.modelMapPath, `${JSON.stringify(raw, null, 2)}\n`);
      console.log(`\nRecorded confirmed names in ${g.modelMapPath}. Fix any NOT FOUND name under "models" in that file.`);
    } else if (check) console.log('\nAdd --write to record the confirmed names. Fix any NOT FOUND name under "models" in the model map file.');
    return { keepOpen: false };
  }

  if (sub === 'route') {
    const model = flag(args, 'model') ?? 'auto';
    const tools = has(args, 'tools');
    const prompt = args.join(' ').trim();
    if (!prompt) fail('Usage: homepilot gateway route "<prompt>" [--model auto] [--tools]');
    const ir = anthropicRequestToIR({
      messages: [{ role: 'user', content: prompt }],
      ...(tools ? { tools: ['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob'].map((name) => ({ name, input_schema: { type: 'object' } })) } : {}),
      stream: true,
    });
    const routed = app.gatewayRouter().route(ir, { model });
    if (!routed.ok) return fail(`Refused (${routed.status}): ${routed.message}`);
    const p = routed.plan;
    console.log(`Mode: ${p.mode}${p.skill ? `, skill ${p.skill}, difficulty ${p.difficulty}` : ''}`);
    console.log(`Why: ${p.reason}`);
    console.log('Would try, in order:');
    for (const e of p.attempts) console.log(`  ${e.model} on ${e.provider.label} as "${e.nativeModel}"`);
    if (p.baselineModel) console.log(`Savings yardstick: ${p.baselineModel}`);
    return { keepOpen: false };
  }

  if (sub === 'status') {
    const v = app.gatewayView();
    const s = v.summary;
    console.log(`Gateway ${v.enabled ? 'starts with "homepilot run"' : 'is started with "homepilot gateway serve" (HOMEPILOT_GATEWAY_ENABLED=false)'} at ${v.url}.`);
    console.log(`This month: ${s.requests} request(s), ${s.ok} ok, ${s.errors} failed, ${s.rejected} refused, ${s.rescued} rescued by a fallback.`);
    console.log(`Spend $${s.spendUsd.toFixed(4)}${s.simulatedUsd ? ` (+$${s.simulatedUsd.toFixed(4)} simulated)` : ''} of a $${v.monthlyUsd.toFixed(2)} gateway budget; yardstick cost $${s.baselineUsd.toFixed(4)}, saved $${s.savingsUsd.toFixed(4)}.`);
    console.log(`TTFT p50 ${s.ttftP50Ms ?? '-'}ms, p95 ${s.ttftP95Ms ?? '-'}ms. Tokens in ${s.inputTokens} (cached ${s.cachedTokens}), out ${s.outputTokens}.`);
    for (const p of v.byProvider) console.log(`  ${p.provider.padEnd(11)} ${p.attempts} attempt(s), ${Math.round(p.failureRate * 100)}% failed, p50 TTFT ${p.ttftP50Ms ?? '-'}ms, $${p.costUsd.toFixed(4)}`);
    if (v.modelMapError) console.log(`PROBLEM: ${v.modelMapError}`);
    return { keepOpen: false };
  }

  return fail(GATEWAY_USAGE);
}
