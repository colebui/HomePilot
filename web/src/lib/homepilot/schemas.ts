import { z } from "zod";

/**
 * Schemas for the HomePilot service's local JSON API. Every response is parsed with these before
 * it reaches a component, so a change on the service side fails loudly here instead of rendering
 * wrong numbers. `tests/contract.test.ts` checks them against real responses from the service.
 *
 * Unknown keys are stripped (zod's default), so the service can add fields without breaking the UI.
 */

const isoDate = z.iso.datetime({ offset: true });

export const HealthSchema = z.object({
  ok: z.boolean(),
  time: isoDate,
  timezone: z.string(),
  paused: z.boolean(),
  dryRun: z.boolean(),
  jobs: z.record(z.string(), z.number()),
  notificationsQueued: z.number(),
  pendingApprovals: z.number(),
  openTasks: z.number(),
  lastTickAt: isoDate.nullable(),
  modelProvider: z.object({ name: z.string(), live: z.boolean() }),
  channel: z.object({ name: z.string(), live: z.boolean() }),
  calendar: z.object({ name: z.string(), connected: z.boolean() }),
  problems: z.array(z.string()),
});

const SpendSplitSchema = z.object({
  providerReportedUsd: z.number(),
  estimatedUsd: z.number(),
  simulatedUsd: z.number(),
});

const GroupRowSchema = z.object({
  key: z.string(),
  calls: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedTokens: z.number(),
  realCostUsd: z.number(),
  simulatedCostUsd: z.number(),
});

export const UsageReportSchema = z.object({
  generatedAt: isoDate,
  timezone: z.string(),
  containsSimulatedData: z.boolean(),
  spend: z.object({ today: SpendSplitSchema, last7Days: SpendSplitSchema, thisMonth: SpendSplitSchema }),
  byModel: z.array(GroupRowSchema),
  byFeature: z.array(GroupRowSchema),
  calls: z.object({
    total: z.number(),
    ok: z.number(),
    invalidOutput: z.number(),
    errors: z.number(),
    blockedByBudget: z.number(),
    timeouts: z.number(),
    retries: z.number(),
    fallbacks: z.number(),
    avgLatencyMs: z.number().nullable(),
  }),
  workflows: z.object({
    total: z.number(),
    succeeded: z.number(),
    failed: z.number(),
    unfinished: z.number(),
    failureRate: z.number().nullable(),
    deterministic: z.number(),
    usedModel: z.number(),
    costPerSuccessfulWorkflowUsd: z.number().nullable(),
  }),
  baseline: z.object({
    model: z.string(),
    priceDate: z.string(),
    hypotheticalClaudeOnlyUsd: z.number(),
    actualUsd: z.number(),
    differenceUsd: z.number(),
    differencePct: z.number().nullable(),
    basis: z.string(),
    caveats: z.array(z.string()),
  }),
  budget: z.object({
    monthlyUsd: z.number(),
    usedUsd: z.number(),
    usedFraction: z.number().nullable(),
    thresholds: z.array(z.object({ at: z.number(), crossed: z.boolean() })),
  }),
});

export const AgendaSchema = z.array(
  z.object({
    label: z.string(),
    items: z.array(z.object({ id: z.string(), title: z.string(), time: z.string(), note: z.string().optional() })),
  }),
);

export const TaskSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z.string().nullable(),
  state: z.enum(["open", "snoozed", "done", "dismissed"]),
  priority: z.number().int().min(1).max(4),
  dueAt: isoDate.nullable(),
  windowStart: isoDate.nullable(),
  windowEnd: isoDate.nullable(),
  snoozeUntil: isoDate.nullable(),
  location: z.string().nullable(),
  doNotRemind: z.boolean(),
  createdAt: isoDate,
});
export const TasksSchema = z.array(TaskSchema);

export const ApprovalSchema = z.object({
  id: z.string(),
  code: z.string(),
  tool: z.string(),
  tier: z.enum(["B", "C"]),
  action: z.string(),
  target: z.string().nullable(),
  priceUsd: z.number().nullable(),
  state: z.enum(["pending", "approved", "denied", "expired", "consumed"]),
  requestedAt: isoDate,
  expiresAt: isoDate,
});
export const ApprovalsSchema = z.array(ApprovalSchema);

export const InsightsSchema = z.object({
  generatedAt: isoDate,
  timezone: z.string(),
  today: z.object({
    tasksAdded: z.number(),
    tasksCompleted: z.number(),
    remindersSent: z.number(),
    textsHandled: z.number(),
  }),
  dailySpend: z.array(
    z.object({
      date: z.iso.date(),
      realUsd: z.number(),
      simulatedUsd: z.number(),
      calls: z.number(),
    }),
  ),
  projectedMonthUsd: z.number().nullable(),
  latency: z.object({
    overall: z.object({
      calls: z.number(),
      p50Ms: z.number().nullable(),
      p95Ms: z.number().nullable(),
      failureRate: z.number().nullable(),
    }),
    byModel: z.array(
      z.object({
        model: z.string(),
        calls: z.number(),
        p50Ms: z.number().nullable(),
        p95Ms: z.number().nullable(),
        failureRate: z.number().nullable(),
      }),
    ),
  }),
  texts: z.object({
    handled: z.number(),
    deterministic: z.number(),
    usedModel: z.number(),
    notUnderstood: z.number(),
  }),
});

export const ActivityKindSchema = z.enum([
  "task_added",
  "task_completed",
  "task_snoozed",
  "task_dismissed",
  "reminder_sent",
  "nudge_sent",
  "text_handled",
  "text_not_understood",
  "paused",
  "resumed",
  "budget_alert",
  "expense_logged",
  "approval",
  "problem",
]);

export const ActivitySchema = z.array(
  z.object({
    id: z.string(),
    ts: isoDate,
    kind: ActivityKindSchema,
    title: z.string(),
    detail: z.string().nullable(),
  }),
);

export const RemindersSchema = z.array(
  z.object({ id: z.string(), taskId: z.string(), title: z.string(), fireAt: isoDate }),
);

export const SayResultSchema = z.object({
  authorized: z.boolean(),
  reply: z.string().nullable(),
  understoodBy: z.enum(["deterministic", "model", "not_understood", "rejected"]),
  model: z.string().optional(),
  command: z.string().optional(),
});

export type Health = z.infer<typeof HealthSchema>;
export type UsageReport = z.infer<typeof UsageReportSchema>;
export type Agenda = z.infer<typeof AgendaSchema>;
export type Task = z.infer<typeof TaskSchema>;
export type Approval = z.infer<typeof ApprovalSchema>;
export type Insights = z.infer<typeof InsightsSchema>;
export type ActivityKind = z.infer<typeof ActivityKindSchema>;
export type ActivityItem = z.infer<typeof ActivitySchema>[number];
export type UpcomingReminder = z.infer<typeof RemindersSchema>[number];
export type SayResult = z.infer<typeof SayResultSchema>;

export const CATEGORIES = ["groceries", "dining", "transport", "shopping", "bills", "health", "entertainment", "other"] as const;
export const CategorySchema = z.enum(CATEGORIES);

export const ExpenseSchema = z.object({
  id: z.string(),
  spentAt: isoDate,
  amountUsd: z.number().positive(),
  merchant: z.string().nullable(),
  category: CategorySchema,
  note: z.string().nullable(),
});

export const SpendingSchema = z.object({
  budgetUsd: z.number().min(0),
  summary: z.object({
    monthStart: isoDate,
    totalUsd: z.number(),
    count: z.number(),
    byCategory: z.array(z.object({ category: CategorySchema, totalUsd: z.number(), count: z.number() })),
    topMerchants: z.array(z.object({ merchant: z.string(), totalUsd: z.number(), count: z.number() })),
    lastMonthSameDaysUsd: z.number(),
    daily: z.array(z.object({ date: z.iso.date(), totalUsd: z.number(), billsUsd: z.number() })),
  }),
  recent: z.array(ExpenseSchema),
});

export type Category = z.infer<typeof CategorySchema>;
export type Expense = z.infer<typeof ExpenseSchema>;
export type Spending = z.infer<typeof SpendingSchema>;

// ---------------------------------------------------------------------------------------------
// Auto routing, agents and API keys
// ---------------------------------------------------------------------------------------------

export const SKILLS = ["general", "reasoning", "coding", "extraction", "image"] as const;
export const SkillSchema = z.enum(SKILLS);
const n = z.number().nullable();
const skillRecord = <T extends z.ZodType>(v: T) => z.object({ general: v, reasoning: v, coding: v, extraction: v, image: v });

export const RoutingModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["text", "image"]),
  idVerified: z.boolean(),
  note: z.string().optional(),
  enabled: z.boolean(),
  scores: skillRecord(n),
  scoreSource: skillRecord(z.enum(["aa", "aa_coding_agent", "estimated", "tier_default", "none"])),
  penalties: skillRecord(z.number()),
  bench: z.object({
    aaName: z.string().nullable(),
    intelligenceIndex: n,
    codingAgentIndex: n,
    codingAgent: z.string().nullable(),
    imageElo: n,
    imageRank: n,
    ttftS: n,
    firstAnswerTokenS: n,
    outputTps: n,
    costPerTaskUsd: n,
    timePerTaskMin: n,
    contextWindow: n,
  }),
  price: z.object({ inputPerMTok: z.number(), outputPerMTok: z.number(), perImageUsd: n }),
  blendedPerMTok: z.number(),
  measured: z
    .object({
      calls: z.number(),
      okRate: n,
      p50LatencyMs: n,
      p95LatencyMs: n,
      p50TtftMs: n,
      avgOutputTps: n,
      costUsd: z.number(),
      simulatedCostUsd: z.number(),
      testPassRate: n,
      jobAttempts: z.number(),
    })
    .nullable(),
});

const optNum = z.number().nullable().optional();
export const RoutingViewSchema = z.object({
  mode: z.enum(["tiers", "auto"]),
  rankings: z.object({
    name: z.string(),
    url: z.string(),
    attribution: z.string(),
    fetchedAt: z.string(),
    method: z.enum(["seed", "api"]),
    notes: z.array(z.string()),
    error: z.string().nullable(),
  }),
  escalation: z.object({ failureRate: z.number(), minSamples: z.number(), window: z.number() }),
  skills: z.array(z.object({ id: SkillSchema, label: z.string() })),
  requiredScores: z.record(z.string(), z.number()),
  models: z.array(RoutingModelSchema),
  leaderboards: z.object({
    llm: z.array(z.object({ name: z.string(), creator: z.string().optional(), intelligenceIndex: optNum, costPerTaskUsd: optNum, ttftS: optNum, firstAnswerTokenS: optNum, outputTps: optNum })),
    codingAgents: z.array(z.object({ agent: z.string(), model: z.string(), effort: z.string().nullable().optional(), index: optNum, costPerTaskUsd: optNum, timePerTaskMin: optNum })),
    textToImage: z.array(z.object({ rank: optNum, name: z.string(), elo: z.number(), ci95: optNum, pricePer1kImagesUsd: optNum })),
  }),
});

export const RunStatusSchema = z.enum(["running", "succeeded", "partial", "failed", "budget"]);
export const AgentRunSchema = z.object({
  id: z.string(),
  correlationId: z.string(),
  channel: z.string(),
  startedAt: isoDate,
  finishedAt: isoDate.nullable(),
  status: RunStatusSchema,
  summary: z.string().nullable(),
  orchestratorModel: z.string().nullable(),
  plannedBy: z.enum(["model", "fallback"]),
  jobs: z.number(),
  attempts: z.number(),
  escalations: z.number(),
  costUsd: z.number(),
  simulated: z.boolean(),
  images: z.number(),
  error: z.string().nullable(),
});
export const AgentRunsSchema = z.array(AgentRunSchema);

export const AgentRunDetailSchema = z.object({
  run: AgentRunSchema.extend({ result: z.string().nullable() }),
  jobs: z.array(
    z.object({
      jobId: z.string(),
      seq: z.number(),
      title: z.string(),
      skill: SkillSchema,
      difficulty: z.number(),
      dependsOn: z.array(z.string()),
      tests: z.array(z.string()),
      status: z.enum(["pending", "running", "passed", "failed", "skipped", "budget"]),
      model: z.string().nullable(),
      attempts: z.number(),
      escalations: z.number(),
      testsTotal: z.number(),
      testsPassed: z.number(),
    }),
  ),
  attempts: z.array(
    z.object({
      jobId: z.string(),
      attempt: z.number(),
      ts: isoDate,
      model: z.string(),
      outcome: z.enum(["passed", "tests_failed", "model_failed"]),
      testsTotal: z.number(),
      testsPassed: z.number(),
      failedTests: z.array(z.string()),
      ttftMs: n,
      latencyMs: z.number(),
    }),
  ),
  calls: z.array(
    z.object({
      ts: isoDate,
      feature: z.string(),
      model: z.string(),
      skill: z.string().nullable(),
      difficulty: n,
      input_tokens: z.number(),
      output_tokens: z.number(),
      cost_usd: z.number(),
      cost_kind: z.string(),
      latency_ms: z.number(),
      ttft_ms: n,
      output_tps: n,
      outcome: z.string(),
    }),
  ),
  /** data: URLs; only image formats are accepted so nothing else can be rendered. */
  images: z.array(z.string().regex(/^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/)),
});

export const ApiKeysSchema = z.array(
  z.object({
    label: z.string(),
    secretName: z.string(),
    provider: z.string(),
    purpose: z.string(),
    getUrl: z.string(),
    requiredWhen: z.string(),
    present: z.boolean(),
    source: z.enum(["env", "keychain", "missing"]),
    fingerprint: z.string().nullable(),
    monthSpendUsd: z.number(),
    monthSimulatedUsd: z.number(),
    monthCalls: z.number(),
    monthlyLimitUsd: n,
    lastCheckedAt: isoDate.nullable(),
    lastCheck: z
      .object({ usageUsd: n, limitUsd: n, limitRemainingUsd: n, isFreeTier: z.boolean().nullable() })
      .nullable(),
  }),
);

export const AgentStartSchema = z.object({ id: z.string(), status: z.literal("running") });

export type Skill = z.infer<typeof SkillSchema>;
export type RoutingModel = z.infer<typeof RoutingModelSchema>;
export type RoutingView = z.infer<typeof RoutingViewSchema>;
export type AgentRun = z.infer<typeof AgentRunSchema>;
export type AgentRunDetail = z.infer<typeof AgentRunDetailSchema>;
export type ApiKey = z.infer<typeof ApiKeysSchema>[number];

const GatewayKeySchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  createdAt: isoDate,
  disabledAt: isoDate.nullable(),
  monthlyLimitUsd: z.number().nullable(),
  rpmLimit: z.number().nullable(),
  lastUsedAt: isoDate.nullable(),
});

export const GatewayViewSchema = z.object({
  enabled: z.boolean(),
  url: z.string(),
  simulated: z.boolean(),
  claudeNames: z.enum(["pass", "route"]),
  savingsBaseline: z.string(),
  monthlyUsd: z.number(),
  monthSpendUsd: z.number(),
  modelMapError: z.string().nullable(),
  summary: z.object({
    requests: z.number(),
    ok: z.number(),
    errors: z.number(),
    rejected: z.number(),
    cancelled: z.number(),
    rescued: z.number(),
    autoRouted: z.number(),
    spendUsd: z.number(),
    simulatedUsd: z.number(),
    baselineUsd: z.number(),
    savingsUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cachedTokens: z.number(),
    ttftP50Ms: z.number().nullable(),
    ttftP95Ms: z.number().nullable(),
    latencyP50Ms: z.number().nullable(),
  }),
  byModel: z.array(
    z.object({
      model: z.string(),
      provider: z.string(),
      requests: z.number(),
      errors: z.number(),
      costUsd: z.number(),
      ttftP50Ms: z.number().nullable(),
      outputTps: z.number().nullable(),
    }),
  ),
  byProvider: z.array(
    z.object({
      provider: z.string(),
      attempts: z.number(),
      failures: z.number(),
      failureRate: z.number(),
      ttftP50Ms: z.number().nullable(),
      costUsd: z.number(),
      lastError: z.string().nullable(),
    }),
  ),
  daily: z.array(z.object({ day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), requests: z.number(), costUsd: z.number(), savingsUsd: z.number() })),
  recent: z.array(
    z.object({
      id: z.string(),
      ts: isoDate,
      clientKey: z.string().nullable(),
      format: z.enum(["openai", "anthropic"]),
      requestedModel: z.string(),
      mode: z.enum(["auto", "explicit"]).nullable(),
      routedModel: z.string().nullable(),
      provider: z.string().nullable(),
      skill: z.string().nullable(),
      difficulty: z.number().nullable(),
      reason: z.string().nullable(),
      stream: z.boolean(),
      passthrough: z.boolean(),
      status: z.number(),
      outcome: z.enum(["ok", "error", "rejected", "cancelled"]),
      attempts: z.number(),
      ttftMs: z.number().nullable(),
      latencyMs: z.number().nullable(),
      inputTokens: z.number(),
      outputTokens: z.number(),
      cachedTokens: z.number(),
      costUsd: z.number(),
      simulated: z.boolean(),
      baselineModel: z.string().nullable(),
      baselineCostUsd: z.number().nullable(),
      error: z.string().nullable(),
    }),
  ),
  keys: z.array(GatewayKeySchema.extend({ monthSpendUsd: z.number(), monthSimulatedUsd: z.number(), monthRequests: z.number() })),
  providers: z.array(
    z.object({
      name: z.string(),
      label: z.string(),
      keyLabel: z.string(),
      secretName: z.string(),
      keyPresent: z.boolean(),
      disabled: z.boolean(),
      format: z.enum(["openai", "anthropic"]),
      modelsServed: z.number(),
      docsUrl: z.string(),
    }),
  ),
  health: z.array(z.object({ provider: z.string(), model: z.string(), consecutiveFailures: z.number(), restingUntil: isoDate.nullable() })),
});

/** The only response that carries a gateway key in clear: shown once, never stored by the dashboard. */
export const GatewayKeyCreatedSchema = z.object({ key: z.string().regex(/^hpk-[A-Za-z0-9_-]{16,}$/), record: GatewayKeySchema });

export type GatewayView = z.infer<typeof GatewayViewSchema>;
export type GatewayKeyCreated = z.infer<typeof GatewayKeyCreatedSchema>;
