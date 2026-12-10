import { createHash, randomBytes } from 'node:crypto';
import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';
import { newId } from '../ids.js';
import { startOfLocalMonth } from '../time.js';

export interface GatewayKey {
  id: string;
  name: string;
  /** First characters of the key, safe to show ("hpk-AbC1..."). */
  prefix: string;
  createdAt: string;
  disabledAt: string | null;
  monthlyLimitUsd: number | null;
  rpmLimit: number | null;
  lastUsedAt: string | null;
}

export interface GatewayKeyUsage extends GatewayKey {
  monthSpendUsd: number;
  monthSimulatedUsd: number;
  monthRequests: number;
}

const hash = (key: string): string => createHash('sha256').update(key).digest('hex');

interface Row {
  id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  disabled_at: string | null;
  monthly_limit_usd: number | null;
  rpm_limit: number | null;
  last_used_at: string | null;
}

const toKey = (r: Row): GatewayKey => ({
  id: r.id,
  name: r.name,
  prefix: r.key_prefix,
  createdAt: r.created_at,
  disabledAt: r.disabled_at,
  monthlyLimitUsd: r.monthly_limit_usd,
  rpmLimit: r.rpm_limit,
  lastUsedAt: r.last_used_at,
});

export const KEY_NAME = /^[a-z0-9][a-z0-9_.-]{0,39}$/;

/**
 * Keys that apps use to call the gateway, like OpenRouter's API keys. The key is shown once when
 * made; only its SHA-256 hash is stored, so a copied database does not leak working keys.
 */
export class GatewayKeyStore {
  private readonly recent = new Map<string, number[]>();

  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
    private readonly timezone: string,
  ) {}

  create(name: string, opts: { monthlyLimitUsd?: number | null; rpmLimit?: number | null } = {}): { key: string; record: GatewayKey } {
    if (!KEY_NAME.test(name)) throw new Error('key name: use 1-40 lowercase letters, digits, ".", "_" or "-"');
    if (this.db.get('SELECT 1 FROM gateway_keys WHERE name = ?', name)) throw new Error(`a key named "${name}" already exists`);
    const key = `hpk-${randomBytes(24).toString('base64url')}`;
    const id = newId('gwk');
    this.db.run(
      'INSERT INTO gateway_keys (id, name, key_hash, key_prefix, created_at, monthly_limit_usd, rpm_limit) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      name,
      hash(key),
      `${key.slice(0, 8)}...`,
      this.clock.now().toISOString(),
      opts.monthlyLimitUsd ?? null,
      opts.rpmLimit ?? null,
    );
    return { key, record: this.get(name)! };
  }

  get(name: string): GatewayKey | undefined {
    const r = this.db.get<Row>('SELECT * FROM gateway_keys WHERE name = ?', name);
    return r ? toKey(r) : undefined;
  }

  /** The active key matching a presented secret, or undefined. Hash lookup: constant work whatever the key. */
  verify(secret: string): GatewayKey | undefined {
    if (!secret.startsWith('hpk-')) return undefined;
    const r = this.db.get<Row>('SELECT * FROM gateway_keys WHERE key_hash = ? AND disabled_at IS NULL', hash(secret));
    return r ? toKey(r) : undefined;
  }

  touch(name: string): void {
    this.db.run('UPDATE gateway_keys SET last_used_at = ? WHERE name = ?', this.clock.now().toISOString(), name);
  }

  setDisabled(name: string, disabled: boolean): void {
    if (!this.get(name)) throw new Error(`no key named "${name}"`);
    this.db.run('UPDATE gateway_keys SET disabled_at = ? WHERE name = ?', disabled ? this.clock.now().toISOString() : null, name);
  }

  setLimits(name: string, limits: { monthlyLimitUsd?: number | null; rpmLimit?: number | null }): void {
    if (!this.get(name)) throw new Error(`no key named "${name}"`);
    if (limits.monthlyLimitUsd !== undefined) {
      if (limits.monthlyLimitUsd !== null && (!Number.isFinite(limits.monthlyLimitUsd) || limits.monthlyLimitUsd < 0)) throw new Error('monthly limit must be a positive number of dollars, or off');
      this.db.run('UPDATE gateway_keys SET monthly_limit_usd = ? WHERE name = ?', limits.monthlyLimitUsd, name);
    }
    if (limits.rpmLimit !== undefined) {
      if (limits.rpmLimit !== null && (!Number.isInteger(limits.rpmLimit) || limits.rpmLimit < 1)) throw new Error('requests per minute must be a whole number above 0, or off');
      this.db.run('UPDATE gateway_keys SET rpm_limit = ? WHERE name = ?', limits.rpmLimit, name);
    }
  }

  /** Sliding one-minute window. Returns seconds to wait when over the limit. */
  rateCheck(key: GatewayKey): number | undefined {
    if (!key.rpmLimit) return undefined;
    const now = this.clock.now().getTime();
    const hits = (this.recent.get(key.name) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= key.rpmLimit) {
      this.recent.set(key.name, hits);
      return Math.max(1, Math.ceil((60_000 - (now - hits[0]!)) / 1000));
    }
    hits.push(now);
    this.recent.set(key.name, hits);
    return undefined;
  }

  list(): GatewayKeyUsage[] {
    const from = startOfLocalMonth(this.clock.now(), this.timezone).toISOString();
    return this.db.all<Row>('SELECT * FROM gateway_keys ORDER BY created_at').map((r) => {
      const s = this.db.get<{ real: number; sim: number; n: number }>(
        `SELECT COALESCE(SUM(CASE WHEN simulated = 0 THEN cost_usd END), 0) AS real,
                COALESCE(SUM(CASE WHEN simulated = 1 THEN cost_usd END), 0) AS sim,
                COUNT(*) AS n
         FROM gateway_requests WHERE ts >= ? AND client_key = ?`,
        from,
        r.name,
      )!;
      return { ...toKey(r), monthSpendUsd: s.real, monthSimulatedUsd: s.sim, monthRequests: s.n };
    });
  }
}
