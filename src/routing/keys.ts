import { createHash } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { startOfLocalMonth } from '../time.js';

export interface KnownKey {
  label: string;
  /** Environment variable, and Keychain account name under service "homepilot". */
  secretName: string;
  provider: string;
  purpose: string;
  /** Where to get one. */
  getUrl: string;
  requiredWhen: string;
}

export const KNOWN_KEYS: KnownKey[] = [
  {
    label: 'openrouter:default',
    secretName: 'OPENROUTER_API_KEY',
    provider: 'openrouter',
    purpose: 'Every model call: reading texts, agent jobs, reviewer checks and images.',
    getUrl: 'https://openrouter.ai/settings/keys',
    requiredWhen: 'HOMEPILOT_MODEL_PROVIDER=openrouter',
  },
  {
    label: 'anthropic:default',
    secretName: 'ANTHROPIC_API_KEY',
    provider: 'anthropic',
    purpose: 'Model gateway: Claude models called directly (prompt caching and thinking work fully). Optional.',
    getUrl: 'https://platform.claude.com/settings/keys',
    requiredWhen: 'optional: without it the gateway reaches Claude through OpenRouter',
  },
  {
    label: 'openai:default',
    secretName: 'OPENAI_API_KEY',
    provider: 'openai',
    purpose: 'Model gateway: OpenAI models called directly. Optional.',
    getUrl: 'https://platform.openai.com/api-keys',
    requiredWhen: 'optional: without it the gateway reaches OpenAI models through OpenRouter',
  },
  {
    label: 'google:default',
    secretName: 'GEMINI_API_KEY',
    provider: 'google',
    purpose: 'Model gateway: Gemini models called directly (Google AI Studio key). Optional.',
    getUrl: 'https://aistudio.google.com/apikey',
    requiredWhen: 'optional: without it the gateway reaches Gemini through OpenRouter',
  },
  {
    label: 'deepseek:default',
    secretName: 'DEEPSEEK_API_KEY',
    provider: 'deepseek',
    purpose: 'Model gateway: DeepSeek models called directly. Optional.',
    getUrl: 'https://platform.deepseek.com/api_keys',
    requiredWhen: 'optional: without it the gateway reaches DeepSeek through OpenRouter',
  },
  {
    label: 'artificialanalysis:default',
    secretName: 'ARTIFICIAL_ANALYSIS_API_KEY',
    provider: 'artificialanalysis',
    purpose: 'Refreshing model rankings. Free tier covers LLMs and text-to-image; coding-agent data needs Pro.',
    getUrl: 'https://artificialanalysis.ai/data-api',
    requiredWhen: 'running homepilot rankings refresh',
  },
];

export interface KeyCheck {
  usageUsd: number | null;
  limitUsd: number | null;
  limitRemainingUsd: number | null;
  isFreeTier: boolean | null;
}

export interface KeyStatus extends KnownKey {
  present: boolean;
  source: 'env' | 'keychain' | 'missing';
  /** First 8 hex characters of SHA-256 of the key: tells keys apart without revealing them. */
  fingerprint: string | null;
  monthSpendUsd: number;
  monthSimulatedUsd: number;
  monthCalls: number;
  monthlyLimitUsd: number | null;
  lastCheckedAt: string | null;
  lastCheck: KeyCheck | null;
}

export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

/**
 * Tracks API keys without ever storing them: where each one is found (env or Keychain), a short
 * fingerprint, what it has spent this month, an optional monthly cap, and the last usage check.
 */
export class KeyRing {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly opts: {
      timezone: string;
      env: Record<string, string | undefined>;
      /** Keychain lookup (macOS). Tests pass a stub. */
      keychain: (name: string) => string | undefined;
    },
  ) {}

  private lookup(name: string): { value: string | undefined; source: KeyStatus['source'] } {
    const env = this.opts.env[name];
    if (env) return { value: env, source: 'env' };
    const kc = this.opts.keychain(name);
    if (kc) return { value: kc, source: 'keychain' };
    return { value: undefined, source: 'missing' };
  }

  secret(label: string): string | undefined {
    const k = KNOWN_KEYS.find((x) => x.label === label);
    return k ? this.lookup(k.secretName).value : undefined;
  }

  limitFor(label: string): number | null {
    return this.db.get<{ monthly_limit_usd: number | null }>('SELECT monthly_limit_usd FROM api_keys WHERE label = ?', label)?.monthly_limit_usd ?? null;
  }

  setLimit(label: string, usd: number | null): void {
    if (!KNOWN_KEYS.some((k) => k.label === label)) throw new Error(`unknown key "${label}"`);
    if (usd !== null && (!Number.isFinite(usd) || usd < 0)) throw new Error('limit must be a positive number of dollars, or off');
    this.db.run(
      `INSERT INTO api_keys (label, monthly_limit_usd, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(label) DO UPDATE SET monthly_limit_usd = excluded.monthly_limit_usd, updated_at = excluded.updated_at`,
      label,
      usd,
      this.clock.now().toISOString(),
    );
  }

  recordCheck(label: string, check: KeyCheck): void {
    const now = this.clock.now().toISOString();
    this.db.run(
      `INSERT INTO api_keys (label, last_checked_at, last_check, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(label) DO UPDATE SET last_checked_at = excluded.last_checked_at, last_check = excluded.last_check, updated_at = excluded.updated_at`,
      label,
      now,
      JSON.stringify(check),
      now,
    );
  }

  status(): KeyStatus[] {
    const from = startOfLocalMonth(this.clock.now(), this.opts.timezone).toISOString();
    return KNOWN_KEYS.map((k) => {
      const { value, source } = this.lookup(k.secretName);
      const spend = this.db.get<{ real: number; sim: number; n: number }>(
        `SELECT COALESCE(SUM(CASE WHEN cost_kind IN ('provider_reported','estimated') THEN cost_usd END), 0) AS real,
                COALESCE(SUM(CASE WHEN cost_kind = 'simulated' THEN cost_usd END), 0) AS sim,
                COUNT(*) AS n
         FROM llm_calls WHERE ts >= ? AND key_label = ?`,
        from,
        k.label,
      )!;
      const row = this.db.get<{ monthly_limit_usd: number | null; last_checked_at: string | null; last_check: string | null }>(
        'SELECT monthly_limit_usd, last_checked_at, last_check FROM api_keys WHERE label = ?',
        k.label,
      );
      let lastCheck: KeyCheck | null = null;
      try {
        lastCheck = row?.last_check ? (JSON.parse(row.last_check) as KeyCheck) : null;
      } catch {
        lastCheck = null;
      }
      return {
        ...k,
        present: value !== undefined,
        source,
        fingerprint: value ? fingerprint(value) : null,
        monthSpendUsd: spend.real,
        monthSimulatedUsd: spend.sim,
        monthCalls: spend.n,
        monthlyLimitUsd: row?.monthly_limit_usd ?? null,
        lastCheckedAt: row?.last_checked_at ?? null,
        lastCheck,
      };
    });
  }
}
