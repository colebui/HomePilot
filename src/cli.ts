#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createApiServer, listen } from './api/server.js';
import { App } from './app.js';
import { ConfigError, loadConfig, loadDotEnv } from './config.js';
import { runDemo } from './demo.js';
import { fetchOpenRouterKeyInfo, fetchOpenRouterPrices } from './models/openrouter.js';
import { refreshRankings, saveRankings } from './routing/rankings.js';
import { isSkill, SKILLS } from './routing/types.js';
import { resolveSecret } from './secrets.js';
import { ImessageChannel } from './integrations/imessage/channel.js';
import { maskHandle } from './integrations/imessage/handles.js';
import { ImessageListener } from './integrations/imessage/listener.js';
import { ImsgRpc } from './integrations/imessage/rpc.js';
import type { Channel } from './notify/notifier.js';
import { exportLlmCalls, formatUsageReport } from './telemetry/report.js';
import { formatLocal, parseWhen } from './time.js';
import { GATEWAY_USAGE, gatewayCommand, listenGateway } from './gateway/cli.js';

const USAGE = `HomePilot: tasks and reminders you can text

Usage: homepilot <command> [args]

Talk to it
  say "<text>"                 Send a message exactly as a text would arrive
                               e.g. say "remind me to call the dentist tomorrow at 10am"
  say --stdin [--channel NAME] Read the message from standard input (used by the OpenClaw skill)

Tasks
  task add "<title>" [--due "<when>"] [--remind "<when>"] [--priority 1-4] [--minutes N]
  task list [--all]
  task done <id> | task dismiss <id> | task snooze <id> "<when>"

Scheduler
  init                         Create or upgrade the database
  tick                         Run everything that is due now, once
  run [--interval SECONDS]     Run continuously (this is what launchd starts). Also serves the
                               dashboard when HOMEPILOT_API_TOKEN is set; --no-dashboard turns that off
  jobs                         Show the job queue
  nudges                       Show what the nudge engine would do right now (sends nothing)
  outbox [--limit N]           Show notifications (in dry-run they are recorded, not sent)

Safety
  pause | resume               Kill switch for notifications and actions
  approvals                    List approval requests
  permissions                  List tools and whether their permission scope is granted
  permissions grant|revoke <scope>
  events [--limit N]           Audit trail

Reporting
  health [--json]
  usage [--json]
  usage export --format csv|json [--out FILE]
  models sync                  Refresh model prices from OpenRouter's public catalog (and flag
                               model ids in the rankings file that OpenRouter does not list)

Auto routing and agents
  agent "<request>"            Plan jobs, run them on the cheapest good-enough enabled models,
                               test every answer and escalate on failure. Prints the trace.
  models list                  The model checklist: enabled, scores per skill, price, metrics
  models enable|disable <id>   Allow or forbid a model for the router
  models pick <skill> <1-5>    Which model the router would choose, and why
  rankings show                Where the rankings came from and how fresh they are
  rankings refresh             Pull new rankings from Artificial Analysis
                               (needs ARTIFICIAL_ANALYSIS_API_KEY; attribution required)
  keys                         API keys: found where, fingerprint, spend this month, cap
  keys check                   Ask OpenRouter for the key's usage and limit
  keys limit <label> <usd|off> Monthly cap for one key (calls stop once it is reached)
  prefs | prefs set <key> <json> | prefs delete <key>

iMessage (macOS only)
  imessage status              Check imsg, Messages permissions and who may text commands
  imessage send-test           Text one test message to HOMEPILOT_NOTIFY_HANDLE
                               (texts are read and answered while "run" is running)

${GATEWAY_USAGE}

Other
  serve                        Local dashboard on 127.0.0.1 (needs HOMEPILOT_API_TOKEN)
  backup [DIR]                 Write a consistent copy of the database
  demo                         Run the end-to-end dry-run demonstration on a temporary database
`;

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, v === undefined ? 1 : 2);
  return v;
}

function has(args: string[], name: string): boolean {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    console.log(USAGE);
    return;
  }
  if (command === 'demo') return runDemo();

  loadDotEnv();
  // The demo gateway answers with a simulated model, so it needs no provider key.
  if (command === 'gateway' && args[0] === 'serve' && args.includes('--demo')) process.env.HOMEPILOT_MODEL_PROVIDER = 'mock';
  const config = loadConfig();
  // iMessage is only wired up for the long-running scheduler. Every other command stays offline.
  const imsg = command === 'run' && config.imessage.enabled ? new ImsgRpc({ cliPath: config.imessage.cliPath, onStderr: (l) => console.error(`[imsg] ${l}`) }) : undefined;
  let channel: Channel | undefined;
  if (imsg && !config.dryRun && config.imessage.notifyHandle) channel = new ImessageChannel(imsg, config.imessage.notifyHandle);
  const app = App.open({ config, ...(channel ? { channel } : {}) });
  const tz = config.timezone;
  const when = (text: string): Date => {
    const w = parseWhen(text, app.clock.now(), tz);
    if (!w) fail(`Could not understand the time "${text}". Try "tomorrow 9am", "friday 14:00", "in 2 hours" or "2026-12-01 09:00".`);
    return w.at;
  };

  let keepOpen = false;
  try {
    switch (command) {
      case 'init':
        console.log(`Database ready at ${resolve(config.dbPath)} (schema v${app.health().schemaVersion}).`);
        break;

      case 'say': {
        const channel = flag(args, 'channel') ?? 'cli';
        // --stdin lets a caller pass the message without putting it through shell quoting.
        const text = (has(args, 'stdin') ? readFileSync(0, 'utf8') : args.join(' ')).trim();
        if (!text) fail('Usage: homepilot say "<text>"   or   echo "<text>" | homepilot say --stdin [--channel NAME]');
        const r = await app.handleMessage({ sender: 'local-cli', channel, text });
        console.log(r.reply ?? '(no reply)');
        break;
      }

      case 'task': {
        const sub = args.shift();
        if (sub === 'add') {
          const due = flag(args, 'due');
          const remind = flag(args, 'remind');
          const priority = flag(args, 'priority');
          const minutes = flag(args, 'minutes');
          const title = args.join(' ').trim();
          if (!title) fail('Usage: homepilot task add "<title>" [--due "<when>"] [--remind "<when>"]');
          const { task, reminder } = app.addTask(
            {
              title,
              source: 'cli',
              ...(due ? { dueAt: when(due) } : {}),
              ...(priority ? { priority: Number(priority) } : {}),
              ...(minutes ? { estimatedMinutes: Number(minutes) } : {}),
            },
            { remindAt: remind ? when(remind) : undefined, actor: 'local-cli' },
          );
          console.log(`Created ${task.id}: ${task.title}${reminder ? ` (reminder ${formatLocal(reminder.fireAt, tz)})` : ''}`);
        } else if (sub === 'list') {
          const all = has(args, 'all');
          const list = app.tasks.list({ states: all ? ['open', 'snoozed', 'done', 'dismissed'] : ['open', 'snoozed'] });
          if (list.length === 0) console.log('No tasks.');
          for (const t of list) {
            const due = t.dueAt ? ` due ${formatLocal(t.dueAt, tz)}` : t.windowEnd ? ` by ${formatLocal(t.windowEnd, tz)}` : '';
            console.log(`${t.id}  [${t.state}] p${t.priority}  ${t.title}${due}${t.doNotRemind ? '  (reminders off)' : ''}`);
          }
        } else if (sub === 'done' && args[0]) {
          console.log(`Done: ${app.completeTask(args[0], 'local-cli').title}`);
        } else if (sub === 'dismiss' && args[0]) {
          console.log(`Dismissed: ${app.dismissTask(args[0], false, 'local-cli').title}`);
        } else if (sub === 'snooze' && args[0] && args[1]) {
          const until = when(args.slice(1).join(' '));
          console.log(`Snoozed "${app.snoozeTask(args[0], until, 'local-cli').task.title}" until ${formatLocal(until, tz)}`);
        } else {
          fail('Usage: homepilot task add|list|done|dismiss|snooze ...');
        }
        break;
      }

      case 'tick': {
        app.ensureNudgeLoop();
        console.log(JSON.stringify(await app.tick()));
        break;
      }

      case 'run': {
        const seconds = Number(flag(args, 'interval') ?? '15');
        if (!Number.isFinite(seconds) || seconds < 1) fail('--interval must be a number of seconds >= 1');
        app.ensureNudgeLoop();
        keepOpen = true;
        const h = app.health();
        console.log(`HomePilot running. Tick every ${seconds}s. Mode: ${h.dryRun ? 'dry-run' : 'LIVE'}. Model: ${h.modelProvider.name}. Ctrl+C to stop.`);
        let listener: ImessageListener | undefined;
        if (imsg) {
          imsg.onExit((reason) => {
            // Exit so launchd (KeepAlive) restarts us with a fresh imsg process.
            console.error(`[imessage] ${reason}. Stopping so the service can restart cleanly.`);
            app.close();
            process.exit(1);
          });
          listener = new ImessageListener(app, imsg, { dryRun: config.dryRun, maxPerHour: config.imessage.maxPerHour, log: (l) => console.log(l) });
          try {
            await listener.start();
          } catch (err) {
            fail(`iMessage could not start: ${err instanceof Error ? err.message : String(err)}`);
          }
          console.log(
            `iMessage: listening. Replies ${config.dryRun ? 'are logged here, NOT sent (HOMEPILOT_DRY_RUN=true)' : 'are sent'}. ` +
              `Reminders go to ${channel ? maskHandle(config.imessage.notifyHandle!) : 'the local outbox only'}.`,
          );
        }
        // The dashboard runs in the same process when a token is set in .env or the environment,
        // so the one launchd service gives you both. The Keychain is not consulted here: a
        // background service may be unable to answer a Keychain prompt.
        let dashboard: ReturnType<typeof createApiServer> | undefined;
        if (config.api.token && !has(args, 'no-dashboard')) {
          const server = createApiServer(app, { token: config.api.token, port: config.api.port });
          try {
            await listen(server, config.api.port);
            dashboard = server;
            console.log(`Dashboard: http://127.0.0.1:${config.api.port}/?token=<your HOMEPILOT_API_TOKEN> (this Mac only)`);
          } catch (err) {
            // Never let the dashboard stop reminders: log and carry on without it.
            console.error(`[dashboard] not started: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // The model gateway runs in the same process when HOMEPILOT_GATEWAY_ENABLED=true.
        let gatewayServer: ReturnType<ReturnType<App['gateway']>['createServer']> | undefined;
        if (config.gateway.enabled) {
          const server = app.gateway().createServer();
          try {
            await listenGateway(server, config.gateway.host, config.gateway.port);
            gatewayServer = server;
            console.log(`Model gateway: http://${config.gateway.host}:${config.gateway.port} (needs a gateway key; see "homepilot gateway keys")`);
          } catch (err) {
            console.error(`[gateway] not started: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        app.scheduler.start(
          seconds * 1000,
          (err) => console.error(`[scheduler] ${err instanceof Error ? err.message : String(err)}`),
          async () => {
            const sent = await app.notifier.dispatchPending();
            app.system.set('last_tick', app.clock.now().toISOString());
            if (sent.sent > 0) {
              for (const n of app.notifier.list({ limit: sent.sent })) console.log(`[${n.dryRun ? 'dry-run ' : ''}${n.kind}] ${n.body}`);
            }
          },
        );
        const stop = (): void => {
          console.log('\nStopping. Pending jobs stay in the database and resume on next start.');
          listener?.stop();
          dashboard?.close();
          gatewayServer?.close();
          app.close();
          process.exit(0);
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        break;
      }

      case 'jobs': {
        console.log(JSON.stringify(app.scheduler.stats()));
        for (const j of app.scheduler.list({ states: ['pending', 'running', 'dead'], limit: 50 })) {
          console.log(`${j.id}  [${j.state}] ${j.type}  run ${formatLocal(j.runAt, tz)}  attempts ${j.attempts}/${j.maxAttempts}${j.lastError ? `  last error: ${j.lastError}` : ''}`);
        }
        break;
      }

      case 'nudges': {
        const d = await app.evaluateNudgesNow();
        console.log(`Decision: ${d.decision}${d.suppressed ? ` (${d.suppressed})` : ''}. ${d.calendarNote}.`);
        for (const c of d.candidates) console.log(`  score ${String(c.score).padStart(3)}  ${c.title}: ${c.reasons.join('; ')}`);
        for (const e of d.excluded) console.log(`  skipped   ${app.tasks.get(e.taskId)?.title ?? e.taskId}: ${e.why}`);
        break;
      }

      case 'outbox': {
        const limit = Number(flag(args, 'limit') ?? '20');
        const list = app.notifier.list({ limit });
        if (list.length === 0) console.log('No notifications yet.');
        for (const n of list) {
          console.log(`${formatLocal(n.createdAt, tz)}  [${n.kind}/${n.state}${n.dryRun ? '/dry-run' : ''}] ${n.body}${n.ackAction ? `  (you: ${n.ackAction})` : ''}`);
        }
        break;
      }

      case 'pause':
      case 'resume': {
        const r = await app.handleMessage({ sender: 'local-cli', channel: 'cli', text: command });
        console.log(r.reply);
        break;
      }

      case 'approvals': {
        const list = app.approvals.list();
        if (list.length === 0) console.log('No approval requests.');
        for (const a of list) {
          console.log(`${a.code}  [${a.state}] tier ${a.tier}  ${a.action}${a.target ? ` (${a.target})` : ''}${a.priceUsd !== null ? `  $${a.priceUsd.toFixed(2)}` : ''}  expires ${formatLocal(a.expiresAt, tz)}`);
        }
        break;
      }

      case 'permissions': {
        const sub = args.shift();
        if ((sub === 'grant' || sub === 'revoke') && args[0]) {
          if (sub === 'grant') app.policy.grant(args[0]);
          else app.policy.revoke(args[0]);
          app.events.record({ kind: `permission.${sub === 'grant' ? 'granted' : 'revoked'}`, actor: 'local-cli', data: { scope: args[0] } });
          console.log(`${sub === 'grant' ? 'Granted' : 'Revoked'} ${args[0]}.`);
        } else {
          console.log(`Tier B mode: ${config.policy.tierBMode}. Dry-run: ${config.dryRun}.`);
          for (const t of app.registry.list()) {
            const live = t.execute ? (t.external ? 'live integration' : 'internal') : 'MOCK (dry-run only)';
            console.log(`${t.name.padEnd(26)} tier ${t.tier}  scope ${t.scope.padEnd(20)} ${app.policy.isGranted(t.scope) ? 'granted' : 'NOT granted'}  ${live}`);
          }
        }
        break;
      }

      case 'events': {
        const limit = Number(flag(args, 'limit') ?? '30');
        for (const e of app.events.list({ limit }).reverse()) {
          console.log(`${e.ts}  ${e.kind.padEnd(22)} ${e.actor.padEnd(18)} ${e.subjectId ?? ''}  ${JSON.stringify(e.data)}`);
        }
        break;
      }

      case 'health': {
        const h = app.health();
        if (has(args, 'json')) console.log(JSON.stringify(h, null, 2));
        else {
          console.log(`${h.ok ? 'OK' : 'DEGRADED'}${h.paused ? ' (PAUSED)' : ''}  ${h.time}  mode: ${h.dryRun ? 'dry-run' : 'LIVE'}  schema v${h.schemaVersion}`);
          console.log(`tasks open: ${h.openTasks}  jobs: ${JSON.stringify(h.jobs)}  notifications queued: ${h.notificationsQueued}  approvals pending: ${h.pendingApprovals}`);
          console.log(`model provider: ${h.modelProvider.name} (${h.modelProvider.live ? 'live' : 'mock'})  channel: ${h.channel.name} (${h.channel.live ? 'live' : 'dry-run'})  calendar: ${h.calendar.connected ? h.calendar.name : 'not connected'}`);
          console.log(`last tick: ${h.lastTickAt ?? 'never'}  quiet hours now: ${app.inQuietHours()}`);
          for (const p of h.problems) console.log(`PROBLEM: ${p}`);
        }
        if (!h.ok) process.exitCode = 1;
        break;
      }

      case 'usage': {
        if (args[0] === 'export') {
          args.shift();
          const format = flag(args, 'format') === 'json' ? 'json' : 'csv';
          const out = flag(args, 'out');
          const data = exportLlmCalls(app.db, format);
          if (out) {
            mkdirSync(dirname(resolve(out)), { recursive: true });
            writeFileSync(out, data);
            console.log(`Wrote ${out}`);
          } else console.log(data);
        } else if (has(args, 'json')) console.log(JSON.stringify(app.usageReport(), null, 2));
        else console.log(formatUsageReport(app.usageReport()));
        break;
      }

      case 'models': {
        const sub = args.shift() ?? 'list';
        if (sub === 'sync') {
          const wanted = [...new Set([...config.models.fast, ...config.models.balanced, ...config.models.premium, ...app.catalog().map((m) => m.id)])];
          const prices = await fetchOpenRouterPrices({ baseUrl: config.models.openrouterBaseUrl, nowIso: app.clock.now().toISOString(), only: wanted });
          for (const p of prices) app.prices.upsert(p);
          app.invalidateCatalog();
          console.log(`Updated ${prices.length} of ${wanted.length} model price(s).`);
          const missing = wanted.filter((m) => !prices.some((p) => p.model === m));
          if (missing.length) console.log(`Not found in OpenRouter's catalog (fix the id in .env or rankings/artificialanalysis.json): ${missing.join(', ')}`);
        } else if (sub === 'list') {
          const view = app.routingView();
          console.log(`Routing mode: ${view.mode}. Rankings: ${view.rankings.name}, ${view.rankings.method} of ${view.rankings.fetchedAt.slice(0, 10)}.`);
          console.log('on  model                                   kind   gen  reas code img  $/M blended  calls  p50 TTFT  pass rate');
          for (const m of [...view.models].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (b.scores.reasoning ?? b.scores.image ?? 0) - (a.scores.reasoning ?? a.scores.image ?? 0))) {
            const sc = (v: number | null): string => (v === null ? '  - ' : String(v).padStart(4));
            const mm = m.measured;
            console.log(
              `${m.enabled ? '[x]' : '[ ]'} ${m.id.padEnd(39)} ${m.kind.padEnd(6)} ${sc(m.scores.general)} ${sc(m.scores.reasoning)} ${sc(m.scores.coding)} ${sc(m.scores.image)}  ${(m.kind === 'image' && m.price.perImageUsd !== null ? `$${m.price.perImageUsd.toFixed(3)}/img` : `$${m.blendedPerMTok.toFixed(3)}`).padStart(11)}  ${String(mm?.calls ?? 0).padStart(5)}  ${mm?.p50TtftMs != null ? `${mm.p50TtftMs}ms`.padStart(8) : '       -'}  ${mm?.testPassRate != null ? `${Math.round(mm.testPassRate * 100)}%` : '-'}${m.idVerified ? '' : '  (id not verified)'}`,
            );
          }
          console.log(`\n${view.rankings.attribution}`);
        } else if (sub === 'enable' || sub === 'disable') {
          const id = args[0];
          if (!id) fail(`Usage: homepilot models ${sub} <model id>`);
          if (!app.catalog().some((m) => m.id === id)) fail(`"${id}" is not in the catalog. Add it to rankings/artificialanalysis.json or a tier list in .env first.`);
          app.setModelEnabled(id, sub === 'enable', 'cli');
          console.log(`${sub === 'enable' ? 'Enabled' : 'Disabled'} ${id}.`);
        } else if (sub === 'pick') {
          const [skill, d] = args;
          const difficulty = Number(d);
          if (!skill || !isSkill(skill) || !Number.isInteger(difficulty) || difficulty < 1 || difficulty > 5) fail(`Usage: homepilot models pick <${SKILLS.join('|')}> <1-5>`);
          const sel = app.selector.select({ skill, difficulty: difficulty as 1 | 2 | 3 | 4 | 5 });
          if (!sel) fail(`No enabled model can do "${skill}". Enable one with: homepilot models enable <id>`);
          console.log(`Pick: ${sel.primary}\nEscalation ladder: ${sel.ladder.join(' -> ')}\nWhy: ${sel.reason}`);
        } else fail('Usage: homepilot models list|sync|enable <id>|disable <id>|pick <skill> <1-5>');
        break;
      }

      case 'rankings': {
        const sub = args.shift() ?? 'show';
        if (sub === 'show') {
          const r = app.rankings;
          console.log(`${r.source.name} (${r.source.url})\nAs of ${r.source.fetchedAt} via ${r.source.method}. File: ${config.routing.rankingsPath}`);
          console.log(`${r.llm.length} LLM rows, ${r.codingAgents.length} coding-agent rows, ${r.textToImage.length} text-to-image rows, ${r.catalog.length} routable models.`);
          for (const n of r.source.notes) console.log(`- ${n}`);
          if (app.rankingsError) console.log(`PROBLEM: ${app.rankingsError}`);
        } else if (sub === 'refresh') {
          const apiKey = config.routing.artificialAnalysisApiKey ?? resolveSecret('ARTIFICIAL_ANALYSIS_API_KEY');
          if (!apiKey) fail('Set ARTIFICIAL_ANALYSIS_API_KEY in .env or the Keychain (free key: https://artificialanalysis.ai/data-api).');
          const report = await refreshRankings({ apiKey, previous: app.rankings, nowIso: app.clock.now().toISOString() });
          saveRankings(config.routing.rankingsPath, report.rankings);
          app.reloadRankings();
          console.log(`Saved ${config.routing.rankingsPath}: ${report.llm} LLMs, ${report.textToImage} image models, coding agents: ${report.codingAgents}.`);
        } else fail('Usage: homepilot rankings show|refresh');
        break;
      }

      case 'agent': {
        const text = args.join(' ').trim();
        if (!text) fail('Usage: homepilot agent "<what you want done>"');
        const r = await app.runAgent(text, 'local-cli');
        const d = app.orchestrator.detail(r.id)!;
        console.log(`Run ${r.id}: ${r.status}. ${r.summary ?? ''}`);
        console.log(`Planner: ${r.orchestratorModel ?? 'fallback plan'}  jobs: ${r.jobs}  attempts: ${r.attempts}  escalations: ${r.escalations}  cost: $${r.costUsd.toFixed(4)}${r.simulated ? ' (simulated)' : ''}`);
        for (const j of d.jobs) {
          console.log(`  [${j.status}] ${j.jobId} (${j.skill}, difficulty ${j.difficulty}) on ${j.model ?? '-'}: tests ${j.testsPassed}/${j.testsTotal}${j.escalations ? `, escalated ${j.escalations}x` : ''}`);
          for (const a of d.attempts.filter((x) => x.jobId === j.jobId)) {
            console.log(`      try ${a.attempt}: ${a.model} ${a.outcome}${a.ttftMs !== null ? `, TTFT ${a.ttftMs}ms` : ''}${a.failedTests.length ? ` (failed: ${a.failedTests.join('; ')})` : ''}`);
          }
        }
        console.log(`\n${r.result ?? '(no answer)'}`);
        if (r.images) console.log(`\n${r.images} image(s) were made (shown on the dashboard while the service runs).`);
        if (r.status !== 'succeeded') process.exitCode = 1;
        break;
      }

      case 'keys': {
        const sub = args.shift();
        if (sub === 'check') {
          const key = app.keys.secret('openrouter:default');
          if (!key) fail('No OpenRouter key found (OPENROUTER_API_KEY in .env or the Keychain).');
          const info = await fetchOpenRouterKeyInfo({ apiKey: key, baseUrl: config.models.openrouterBaseUrl });
          app.keys.recordCheck('openrouter:default', info);
          console.log(`OpenRouter key: used $${info.usageUsd?.toFixed(2) ?? '?'}${info.limitUsd != null ? ` of a $${info.limitUsd.toFixed(2)} limit` : ', no limit set at OpenRouter'}${info.isFreeTier ? ' (free tier)' : ''}.`);
        } else if (sub === 'limit') {
          const [label, v] = args;
          if (!label || !v) fail('Usage: homepilot keys limit <label> <usd|off>');
          app.keys.setLimit(label, v === 'off' ? null : Number(v));
          console.log(v === 'off' ? `Removed the cap on ${label}.` : `${label} is capped at $${Number(v).toFixed(2)} a month.`);
        } else {
          for (const k of app.keys.status()) {
            console.log(`${k.label}  ${k.present ? `found in ${k.source}, fingerprint ${k.fingerprint}` : 'MISSING'}`);
            console.log(`    ${k.purpose}`);
            console.log(`    this month: $${k.monthSpendUsd.toFixed(4)} over ${k.monthCalls} call(s)${k.monthSimulatedUsd ? ` (+$${k.monthSimulatedUsd.toFixed(4)} simulated)` : ''}${k.monthlyLimitUsd != null ? `, cap $${k.monthlyLimitUsd.toFixed(2)}` : ''}`);
            if (!k.present) console.log(`    get one: ${k.getUrl} (needed for ${k.requiredWhen})`);
          }
        }
        break;
      }

      case 'gateway': {
        const r = await gatewayCommand(app, config, args, { flag, has, fail });
        keepOpen = r.keepOpen;
        break;
      }

      case 'prefs': {
        const sub = args.shift();
        if (sub === 'set' && args[0] && args[1] !== undefined) {
          let value: unknown = args.slice(1).join(' ');
          try {
            value = JSON.parse(String(value));
          } catch {
            // keep as plain string
          }
          app.prefs.set(args[0], value, 'user');
          console.log(`Saved ${args[0]}.`);
        } else if (sub === 'delete' && args[0]) {
          console.log(app.prefs.delete(args[0]) ? `Deleted ${args[0]}.` : 'No such preference.');
        } else {
          for (const p of app.prefs.list()) console.log(`${p.key}  [${p.source}]  ${JSON.stringify(p.value)}`);
        }
        break;
      }

      case 'backup': {
        if (config.dbPath === ':memory:') fail('Nothing to back up for an in-memory database.');
        const dir = resolve(args[0] ?? join(dirname(resolve(config.dbPath)), 'backups'));
        mkdirSync(dir, { recursive: true });
        const file = join(dir, `homepilot-${app.clock.now().toISOString().replace(/[:.]/g, '-')}.db`);
        app.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
        console.log(`Backup written to ${file}`);
        break;
      }

      case 'imessage': {
        const sub = args[0];
        if (sub !== 'status' && sub !== 'send-test') fail('Usage: homepilot imessage status | homepilot imessage send-test');
        const rpc = new ImsgRpc({ cliPath: config.imessage.cliPath, timeoutMs: 15_000 });
        try {
          await rpc.request('initialize', { protocol_version: 1 });
          const st = await rpc.request<{ version?: string; database?: { ready?: boolean } }>('status');
          console.log(`imsg ${st?.version ?? '(version unknown)'} at ${config.imessage.cliPath}`);
          console.log(`Messages database readable: ${st?.database?.ready ? 'yes' : 'NO (grant Full Disk Access to this terminal app, then reopen it)'}`);
          console.log(`HomePilot iMessage: ${config.imessage.enabled ? 'enabled' : 'disabled (HOMEPILOT_IMESSAGE_ENABLED=false)'}; dry-run: ${config.dryRun}`);
          const allowed = config.allowedSenders.filter((a) => a !== 'local-cli');
          console.log(`Allowed to text commands: ${allowed.length ? allowed.map(maskHandle).join(', ') : 'nobody yet (add your handle to HOMEPILOT_ALLOWED_SENDERS)'}`);
          console.log(`Reminders texted to: ${config.imessage.notifyHandle ? maskHandle(config.imessage.notifyHandle) : 'nobody (HOMEPILOT_NOTIFY_HANDLE not set)'}`);
          if (sub === 'send-test') {
            if (!config.imessage.notifyHandle) fail('Set HOMEPILOT_NOTIFY_HANDLE first.');
            await rpc.request('send', { to: config.imessage.notifyHandle, text: 'HomePilot test: if you can read this, texts from your Mac mini work.', service: 'imessage' });
            console.log(`Sent one test text to ${maskHandle(config.imessage.notifyHandle)}. (The first send may make macOS ask to let this app control Messages: allow it.)`);
          }
        } catch (err) {
          fail(`imsg check failed: ${err instanceof Error ? err.message : String(err)}\nIs imsg installed? (brew install steipete/tap/imsg)`);
        } finally {
          rpc.close();
        }
        break;
      }

      case 'serve': {
        // .env / environment first (validated by config), then the macOS Keychain.
        const token = config.api.token ?? resolveSecret('HOMEPILOT_API_TOKEN');
        if (!token || token.length < 16) {
          fail('Set HOMEPILOT_API_TOKEN (16+ characters) in .env or the Keychain before starting the dashboard.\nGenerate one with: openssl rand -hex 32');
        }
        keepOpen = true;
        const server = createApiServer(app, { token, port: config.api.port });
        await listen(server, config.api.port);
        console.log(`Dashboard: http://127.0.0.1:${config.api.port}/?token=<your HOMEPILOT_API_TOKEN>`);
        console.log('Loopback only. This process does not run the scheduler; use "homepilot run" for that.');
        const stop = (): void => {
          server.close();
          app.close();
          process.exit(0);
        };
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        break;
      }

      default:
        console.error(`Unknown command: ${command}\n`);
        console.log(USAGE);
        process.exitCode = 2;
    }
  } finally {
    if (!keepOpen) app.close();
  }
}

main().catch((err) => {
  if (err instanceof ConfigError) console.error(err.message);
  else console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
