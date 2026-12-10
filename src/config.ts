import { existsSync } from 'node:fs';
import { IANAZone } from 'luxon';
import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return def;
      const s = v.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(s)) return true;
      if (['0', 'false', 'no', 'off'].includes(s)) return false;
      ctx.addIssue({ code: 'custom', message: `expected true/false, got "${v}"` });
      return z.NEVER;
    });

const int = (def: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return def;
      const n = Number(v);
      if (!Number.isInteger(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `expected integer ${min}..${max}, got "${v}"` });
        return z.NEVER;
      }
      return n;
    });

const num = (def: number, min: number, max: number) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v === '') return def;
      const n = Number(v);
      if (!Number.isFinite(n) || n < min || n > max) {
        ctx.addIssue({ code: 'custom', message: `expected number ${min}..${max}, got "${v}"` });
        return z.NEVER;
      }
      return n;
    });

const hhmm = (def: string) =>
  z
    .string()
    .optional()
    .transform((v, ctx) => {
      const s = v === undefined || v === '' ? def : v.trim();
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) {
        ctx.addIssue({ code: 'custom', message: `expected HH:MM (24h), got "${s}"` });
        return z.NEVER;
      }
      return s;
    });

const csv = (def: string[]) =>
  z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined || v.trim() === '') return def;
      return v
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    });

const EnvSchema = z.object({
  HOMEPILOT_DB_PATH: z.string().optional().default('./data/homepilot.db'),
  HOMEPILOT_TIMEZONE: z
    .string()
    .optional()
    .default('America/Chicago')
    .refine((tz) => IANAZone.isValidZone(tz), { message: 'not a valid IANA time zone' }),
  HOMEPILOT_DRY_RUN: bool(true),
  HOMEPILOT_ALLOWED_SENDERS: csv(['local-cli']),
  HOMEPILOT_AGENT_CHANNELS: csv(['openclaw']),
  HOMEPILOT_REPLY_SHOWS_MODEL: bool(true),

  HOMEPILOT_IMESSAGE_ENABLED: bool(false),
  HOMEPILOT_IMSG_PATH: z.string().optional().default('imsg'),
  HOMEPILOT_NOTIFY_HANDLE: z.string().optional(),
  HOMEPILOT_IMESSAGE_MAX_PER_HOUR: int(30, 1, 1000),

  HOMEPILOT_QUIET_HOURS_START: hhmm('22:00'),
  HOMEPILOT_QUIET_HOURS_END: hhmm('08:00'),
  HOMEPILOT_MAX_NUDGES_PER_DAY: int(3, 0, 50),
  HOMEPILOT_NUDGE_COOLDOWN_MINUTES: int(240, 1, 10_080),
  HOMEPILOT_NUDGE_INTERVAL_MINUTES: int(30, 1, 1440),

  HOMEPILOT_MODEL_PROVIDER: z.enum(['mock', 'openrouter']).optional().default('mock'),
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_BASE_URL: z.url().optional().default('https://openrouter.ai/api/v1'),
  HOMEPILOT_MODEL_FAST: csv(['deepseek/deepseek-v4.1-flash-1017', 'tencent/hy4-flash']),
  HOMEPILOT_MODEL_BALANCED: csv(['openai/gpt-6.1-terra', 'google/gemini-4-hydrogen']),
  HOMEPILOT_MODEL_PREMIUM: csv(['anthropic/claude-fable-5.2']),
  HOMEPILOT_LLM_TIMEOUT_MS: int(20_000, 100, 600_000),
  HOMEPILOT_LLM_MAX_RETRIES: int(1, 0, 5),
  HOMEPILOT_LLM_MAX_CONCURRENCY: int(2, 1, 16),
  HOMEPILOT_LLM_MAX_OUTPUT_TOKENS: int(1024, 16, 32_000),

  HOMEPILOT_LLM_STREAM: bool(true),

  /** tiers = use the fixed fast/balanced/premium lists; auto = rank enabled models per job. */
  HOMEPILOT_ROUTING_MODE: z.enum(['tiers', 'auto']).optional().default('tiers'),
  HOMEPILOT_RANKINGS_PATH: z.string().optional().default('./rankings/artificialanalysis.json'),
  /** Models enabled on first run, besides the tier lists. Later changes live in the database. */
  HOMEPILOT_ROUTING_EXTRA_ENABLED: csv(['google/gemini-nano-banana-3']),
  HOMEPILOT_ESCALATION_FAILURE_RATE: num(0.4, 0.05, 1),
  HOMEPILOT_ESCALATION_MIN_SAMPLES: int(5, 1, 1000),
  HOMEPILOT_ESCALATION_WINDOW: int(20, 2, 10_000),

  HOMEPILOT_AGENT_ENABLED: bool(true),
  HOMEPILOT_AGENT_MAX_JOBS: int(6, 1, 16),
  HOMEPILOT_AGENT_MAX_ATTEMPTS: int(3, 1, 6),
  HOMEPILOT_AGENT_MAX_RUN_USD: num(0.5, 0, 1000),
  HOMEPILOT_AGENT_CONCURRENCY: int(3, 1, 8),
  HOMEPILOT_AGENT_PLANNER_DIFFICULTY: int(3, 1, 5),
  HOMEPILOT_AGENT_TIMEOUT_MS: int(120_000, 1000, 900_000),
  HOMEPILOT_AGENT_MAX_OUTPUT_TOKENS: int(4096, 64, 64_000),
  ARTIFICIAL_ANALYSIS_API_KEY: z.string().optional(),

  /** The model gateway: an OpenAI- and Anthropic-compatible endpoint for other apps (Claude Code, SDKs). */
  HOMEPILOT_GATEWAY_ENABLED: bool(false),
  HOMEPILOT_GATEWAY_HOST: z.string().optional().default('127.0.0.1'),
  HOMEPILOT_GATEWAY_PORT: int(8788, 1, 65_535),
  /** Gateway-wide monthly cap in USD, separate from HOMEPILOT_MONTHLY_BUDGET_USD. 0 = none. */
  HOMEPILOT_GATEWAY_MONTHLY_USD: num(50, 0, 1_000_000),
  /** pass = a Claude model name means that model; route = it is a difficulty hint for auto routing. */
  HOMEPILOT_GATEWAY_CLAUDE_NAMES: z.enum(['pass', 'route']).optional().default('pass'),
  HOMEPILOT_GATEWAY_SAVINGS_BASELINE: z.string().optional().default('anthropic/claude-sonnet-5.5'),
  HOMEPILOT_GATEWAY_MAX_MODELS: int(3, 1, 10),
  HOMEPILOT_GATEWAY_MAX_ATTEMPTS: int(6, 1, 20),
  HOMEPILOT_GATEWAY_STICKY_MINUTES: int(60, 0, 24 * 60),
  HOMEPILOT_GATEWAY_FIRST_BYTE_TIMEOUT_MS: int(60_000, 1000, 600_000),
  HOMEPILOT_GATEWAY_IDLE_TIMEOUT_MS: int(120_000, 1000, 900_000),
  HOMEPILOT_GATEWAY_MAX_BODY_MB: int(32, 1, 256),
  HOMEPILOT_GATEWAY_MODEL_MAP: z.string().optional().default('./config/gateway-models.json'),
  /** JSON object of extra model names, e.g. {"cheap":"auto:general"}. */
  HOMEPILOT_GATEWAY_ALIASES: z
    .string()
    .optional()
    .transform((v, ctx) => {
      if (v === undefined || v.trim() === '') return {} as Record<string, string>;
      try {
        const o: unknown = JSON.parse(v);
        if (typeof o !== 'object' || o === null || Array.isArray(o) || Object.values(o).some((x) => typeof x !== 'string')) throw new Error('shape');
        return o as Record<string, string>;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'expected a JSON object of name -> model, e.g. {"cheap":"auto:general"}' });
        return z.NEVER;
      }
    }),
  /** Providers the gateway must not use even when their key is present. */
  HOMEPILOT_GATEWAY_DISABLED_PROVIDERS: csv([]).transform((list, ctx) => {
    const known = ['anthropic', 'openai', 'google', 'deepseek', 'openrouter'];
    const bad = list.filter((p) => !known.includes(p));
    if (bad.length) {
      ctx.addIssue({ code: 'custom', message: `unknown provider(s) ${bad.join(', ')}; use ${known.join(', ')}` });
      return z.NEVER;
    }
    return list as ('anthropic' | 'openai' | 'google' | 'deepseek' | 'openrouter')[];
  }),

  HOMEPILOT_MONTHLY_BUDGET_USD: num(20, 0, 100_000),
  /** Optional monthly budget for personal expenses texted to HomePilot. 0 = none. */
  HOMEPILOT_SPENDING_BUDGET_USD: num(0, 0, 10_000_000),
  HOMEPILOT_BUDGET_ALERT_THRESHOLDS: csv(['0.5', '0.8', '1.0']).transform((list, ctx) => {
    const out = list.map(Number);
    if (out.some((n) => !Number.isFinite(n) || n <= 0 || n > 10)) {
      ctx.addIssue({ code: 'custom', message: 'thresholds must be fractions like 0.5,0.8,1.0' });
      return z.NEVER;
    }
    return [...out].sort((a, b) => a - b);
  }),
  HOMEPILOT_BASELINE_MODEL: z.string().optional().default('claude-opus-5-5'),

  HOMEPILOT_TIER_B_MODE: z.enum(['approve', 'auto']).optional().default('approve'),
  HOMEPILOT_APPROVAL_TTL_MINUTES: int(15, 1, 1440),

  HOMEPILOT_API_PORT: int(8787, 1024, 65_535),
  HOMEPILOT_API_TOKEN: z.string().min(16, 'must be at least 16 characters').optional(),
});

export interface Config {
  dbPath: string;
  timezone: string;
  dryRun: boolean;
  allowedSenders: string[];
  /**
   * Channels where an AI agent relays the user's words (for example the OpenClaw skill).
   * Approvals and "resume" are refused on these: a model must never be able to say yes for you.
   */
  agentChannels: string[];
  /** Add "(read by <model>)" to a reply when a model, not plain code, understood the message. */
  replyShowsModel: boolean;
  imessage: {
    /** Read texts and reply through Messages on this Mac (via the imsg tool). */
    enabled: boolean;
    cliPath: string;
    /** Where reminders and nudges are texted. Undefined = they stay in the local outbox. */
    notifyHandle: string | undefined;
    maxPerHour: number;
  };
  nudges: {
    quietStart: string;
    quietEnd: string;
    maxPerDay: number;
    cooldownMinutes: number;
    intervalMinutes: number;
  };
  models: {
    provider: 'mock' | 'openrouter';
    openrouterApiKey: string | undefined;
    openrouterBaseUrl: string;
    fast: string[];
    balanced: string[];
    premium: string[];
    timeoutMs: number;
    maxRetries: number;
    maxConcurrency: number;
    maxOutputTokens: number;
    stream: boolean;
  };
  routing: {
    mode: 'tiers' | 'auto';
    rankingsPath: string;
    extraEnabled: string[];
    escalation: { failureRate: number; minSamples: number; window: number };
    artificialAnalysisApiKey: string | undefined;
  };
  agent: {
    enabled: boolean;
    maxJobs: number;
    maxAttemptsPerJob: number;
    maxRunUsd: number;
    concurrency: number;
    plannerDifficulty: 1 | 2 | 3 | 4 | 5;
    timeoutMs: number;
    maxOutputTokens: number;
  };
  gateway: {
    enabled: boolean;
    host: string;
    port: number;
    monthlyUsd: number;
    claudeNames: 'pass' | 'route';
    savingsBaseline: string;
    maxModels: number;
    maxAttempts: number;
    stickyMinutes: number;
    firstByteTimeoutMs: number;
    idleTimeoutMs: number;
    maxBodyBytes: number;
    modelMapPath: string;
    aliases: Record<string, string>;
    disabledProviders: ('anthropic' | 'openai' | 'google' | 'deepseek' | 'openrouter')[];
  };
  budget: {
    monthlyUsd: number;
    alertThresholds: number[];
    baselineModel: string;
  };
  spending: {
    monthlyBudgetUsd: number;
  };
  policy: {
    tierBMode: 'approve' | 'auto';
    approvalTtlMinutes: number;
  };
  api: {
    port: number;
    token: string | undefined;
  };
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid HomePilot configuration:\n${issues.map((i) => `  - ${i}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** Validate configuration from an env-like object. Never logs values (they may be secrets). */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`));
  }
  const e = parsed.data;
  return {
    dbPath: e.HOMEPILOT_DB_PATH,
    timezone: e.HOMEPILOT_TIMEZONE,
    dryRun: e.HOMEPILOT_DRY_RUN,
    allowedSenders: e.HOMEPILOT_ALLOWED_SENDERS,
    agentChannels: e.HOMEPILOT_AGENT_CHANNELS,
    replyShowsModel: e.HOMEPILOT_REPLY_SHOWS_MODEL,
    imessage: {
      enabled: e.HOMEPILOT_IMESSAGE_ENABLED,
      cliPath: e.HOMEPILOT_IMSG_PATH,
      notifyHandle: e.HOMEPILOT_NOTIFY_HANDLE?.trim() || undefined,
      maxPerHour: e.HOMEPILOT_IMESSAGE_MAX_PER_HOUR,
    },
    nudges: {
      quietStart: e.HOMEPILOT_QUIET_HOURS_START,
      quietEnd: e.HOMEPILOT_QUIET_HOURS_END,
      maxPerDay: e.HOMEPILOT_MAX_NUDGES_PER_DAY,
      cooldownMinutes: e.HOMEPILOT_NUDGE_COOLDOWN_MINUTES,
      intervalMinutes: e.HOMEPILOT_NUDGE_INTERVAL_MINUTES,
    },
    models: {
      provider: e.HOMEPILOT_MODEL_PROVIDER,
      openrouterApiKey: e.OPENROUTER_API_KEY || undefined,
      openrouterBaseUrl: e.OPENROUTER_BASE_URL,
      fast: e.HOMEPILOT_MODEL_FAST,
      balanced: e.HOMEPILOT_MODEL_BALANCED,
      premium: e.HOMEPILOT_MODEL_PREMIUM,
      timeoutMs: e.HOMEPILOT_LLM_TIMEOUT_MS,
      maxRetries: e.HOMEPILOT_LLM_MAX_RETRIES,
      maxConcurrency: e.HOMEPILOT_LLM_MAX_CONCURRENCY,
      maxOutputTokens: e.HOMEPILOT_LLM_MAX_OUTPUT_TOKENS,
      stream: e.HOMEPILOT_LLM_STREAM,
    },
    routing: {
      mode: e.HOMEPILOT_ROUTING_MODE,
      rankingsPath: e.HOMEPILOT_RANKINGS_PATH,
      extraEnabled: e.HOMEPILOT_ROUTING_EXTRA_ENABLED,
      escalation: {
        failureRate: e.HOMEPILOT_ESCALATION_FAILURE_RATE,
        minSamples: e.HOMEPILOT_ESCALATION_MIN_SAMPLES,
        window: e.HOMEPILOT_ESCALATION_WINDOW,
      },
      artificialAnalysisApiKey: e.ARTIFICIAL_ANALYSIS_API_KEY || undefined,
    },
    agent: {
      enabled: e.HOMEPILOT_AGENT_ENABLED,
      maxJobs: e.HOMEPILOT_AGENT_MAX_JOBS,
      maxAttemptsPerJob: e.HOMEPILOT_AGENT_MAX_ATTEMPTS,
      maxRunUsd: e.HOMEPILOT_AGENT_MAX_RUN_USD,
      concurrency: e.HOMEPILOT_AGENT_CONCURRENCY,
      plannerDifficulty: e.HOMEPILOT_AGENT_PLANNER_DIFFICULTY as 1 | 2 | 3 | 4 | 5,
      timeoutMs: e.HOMEPILOT_AGENT_TIMEOUT_MS,
      maxOutputTokens: e.HOMEPILOT_AGENT_MAX_OUTPUT_TOKENS,
    },
    gateway: {
      enabled: e.HOMEPILOT_GATEWAY_ENABLED,
      host: e.HOMEPILOT_GATEWAY_HOST,
      port: e.HOMEPILOT_GATEWAY_PORT,
      monthlyUsd: e.HOMEPILOT_GATEWAY_MONTHLY_USD,
      claudeNames: e.HOMEPILOT_GATEWAY_CLAUDE_NAMES,
      savingsBaseline: e.HOMEPILOT_GATEWAY_SAVINGS_BASELINE,
      maxModels: e.HOMEPILOT_GATEWAY_MAX_MODELS,
      maxAttempts: e.HOMEPILOT_GATEWAY_MAX_ATTEMPTS,
      stickyMinutes: e.HOMEPILOT_GATEWAY_STICKY_MINUTES,
      firstByteTimeoutMs: e.HOMEPILOT_GATEWAY_FIRST_BYTE_TIMEOUT_MS,
      idleTimeoutMs: e.HOMEPILOT_GATEWAY_IDLE_TIMEOUT_MS,
      maxBodyBytes: e.HOMEPILOT_GATEWAY_MAX_BODY_MB * 1024 * 1024,
      modelMapPath: e.HOMEPILOT_GATEWAY_MODEL_MAP,
      aliases: e.HOMEPILOT_GATEWAY_ALIASES,
      disabledProviders: e.HOMEPILOT_GATEWAY_DISABLED_PROVIDERS,
    },
    budget: {
      monthlyUsd: e.HOMEPILOT_MONTHLY_BUDGET_USD,
      alertThresholds: e.HOMEPILOT_BUDGET_ALERT_THRESHOLDS,
      baselineModel: e.HOMEPILOT_BASELINE_MODEL,
    },
    spending: {
      monthlyBudgetUsd: e.HOMEPILOT_SPENDING_BUDGET_USD,
    },
    policy: {
      tierBMode: e.HOMEPILOT_TIER_B_MODE,
      approvalTtlMinutes: e.HOMEPILOT_APPROVAL_TTL_MINUTES,
    },
    api: {
      port: e.HOMEPILOT_API_PORT,
      token: e.HOMEPILOT_API_TOKEN || undefined,
    },
  };
}

/** Load ./.env into process.env if present (values already in the environment win). */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

/** A config with safe defaults for tests and the demo. */
export function testConfig(overrides: Partial<Record<string, string>> = {}): Config {
  return loadConfig({ HOMEPILOT_DB_PATH: ':memory:', ...overrides });
}
