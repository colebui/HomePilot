import type { Clock } from '../clock.js';
import type { Db } from '../db/database.js';

export interface AllowlistRow {
  model: string;
  enabled: boolean;
  updatedAt: string;
  updatedBy: string;
}

/**
 * The checklist of models the router may choose from. A model that is not listed, or is listed
 * as disabled, is never picked, whatever its ranking.
 */
export class ModelAllowlist {
  constructor(
    private readonly db: Db,
    private readonly clock: Clock,
  ) {}

  /** First run only: enable these. Never overrides a choice the owner already made. */
  seed(models: string[]): void {
    for (const m of models) {
      this.db.run(
        "INSERT OR IGNORE INTO routing_models (model, enabled, updated_at, updated_by) VALUES (?, 1, ?, 'default')",
        m,
        this.clock.now().toISOString(),
      );
    }
  }

  set(model: string, enabled: boolean, by: string): void {
    this.db.run(
      `INSERT INTO routing_models (model, enabled, updated_at, updated_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(model) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      model,
      enabled,
      this.clock.now().toISOString(),
      by,
    );
  }

  isEnabled(model: string): boolean {
    return this.db.get<{ enabled: number }>('SELECT enabled FROM routing_models WHERE model = ?', model)?.enabled === 1;
  }

  enabledIds(): Set<string> {
    return new Set(this.db.all<{ model: string }>('SELECT model FROM routing_models WHERE enabled = 1').map((r) => r.model));
  }

  list(): AllowlistRow[] {
    return this.db
      .all<{ model: string; enabled: number; updated_at: string; updated_by: string }>('SELECT * FROM routing_models ORDER BY model')
      .map((r) => ({ model: r.model, enabled: r.enabled === 1, updatedAt: r.updated_at, updatedBy: r.updated_by }));
  }
}
