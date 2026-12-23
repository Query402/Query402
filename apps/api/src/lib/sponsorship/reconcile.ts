import type Database from "better-sqlite3";
import { getDailyWindowStart } from "./budget.js";
import { getSponsorshipDb } from "./store.js";

export interface ReconcileOptions {
  /** When false (default) nothing is written; the report shows what would change. */
  apply?: boolean;
  /** Reference time for expiry checks. Defaults to the current time. */
  now?: Date;
}

export interface ReconciledReservation {
  nonce: string;
  grantId: string;
  wallet: string;
  amountUsd: number;
  windowStart: string;
  reservedAt: string;
  expiresAt: string;
}

export interface ReconcileReport {
  mode: "dry-run" | "apply";
  now: string;
  /** Abandoned reservations freed (apply) or that would be freed (dry-run). */
  freed: ReconciledReservation[];
  freedCount: number;
  freedAmountUsd: number;
  /** Open reservations that have not reached their expiry yet. */
  preservedActive: number;
  /** Reservations whose settlement was confirmed. */
  preservedConfirmed: number;
  /** Budget totals per window after reconciliation (or as they would be). */
  windows: Array<{
    windowStart: string;
    globalSpentUsd: number;
    freedAmountUsd: number;
  }>;
}

interface Row {
  nonce: string;
  grant_id: string;
  wallet: string;
  amount_usd: number;
  window_start: string;
  reserved_at: string;
  expires_at: string;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

function readGlobalSpent(database: Database.Database, windowStart: string): number {
  const row = database
    .prepare(
      `SELECT COALESCE(SUM(spent_usd), 0) AS spent_usd FROM sponsorship_budgets
       WHERE scope = 'global' AND wallet IS NULL AND window_start = ?`
    )
    .get(windowStart) as { spent_usd: number };
  return row.spent_usd;
}

/**
 * Frees sponsorship reservations that were debited but never settled or
 * released (for example because the process stopped mid-run) once their
 * expiry has passed.
 *
 * A reservation is abandoned when its status is still `reserved` and
 * `expires_at <= now`. Confirmed charges and active (unexpired) reservations
 * are never touched. Each candidate is re-checked inside the same
 * `BEGIN IMMEDIATE` transaction that credits the budget, so a settlement that
 * confirms concurrently is preserved. Running the command again is a no-op
 * because freed reservations move to the `expired` status.
 */
export function reconcileExpiredReservations(options: ReconcileOptions = {}): ReconcileReport {
  const apply = options.apply ?? false;
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  const database = getSponsorshipDb();

  const run = database.transaction((): ReconcileReport => {
    const candidates = database
      .prepare(
        `SELECT nonce, grant_id, wallet, amount_usd, window_start, reserved_at, expires_at
         FROM sponsorship_reservations
         WHERE status = 'reserved' AND expires_at <= ?
         ORDER BY expires_at ASC, nonce ASC`
      )
      .all(nowIso) as Row[];

    const freed: ReconciledReservation[] = [];
    const freedByWindow = new Map<string, number>();

    for (const candidate of candidates) {
      if (apply) {
        const result = database
          .prepare(
            `UPDATE sponsorship_reservations
             SET status = 'expired', updated_at = ?
             WHERE nonce = ? AND status = 'reserved' AND expires_at <= ?`
          )
          .run(nowIso, candidate.nonce, nowIso);

        if (result.changes !== 1) {
          continue;
        }

        database
          .prepare(
            `UPDATE sponsorship_budgets
             SET spent_usd = MAX(0, spent_usd - ?)
             WHERE scope = 'wallet' AND wallet = ? AND window_start = ?`
          )
          .run(candidate.amount_usd, candidate.wallet, candidate.window_start);
        database
          .prepare(
            `UPDATE sponsorship_budgets
             SET spent_usd = MAX(0, spent_usd - ?)
             WHERE rowid = (
               SELECT rowid FROM sponsorship_budgets
               WHERE scope = 'global' AND wallet IS NULL AND window_start = ?
               ORDER BY rowid ASC LIMIT 1
             )`
          )
          .run(candidate.amount_usd, candidate.window_start);
      }

      freed.push({
        nonce: candidate.nonce,
        grantId: candidate.grant_id,
        wallet: candidate.wallet,
        amountUsd: candidate.amount_usd,
        windowStart: candidate.window_start,
        reservedAt: candidate.reserved_at,
        expiresAt: candidate.expires_at
      });
      freedByWindow.set(
        candidate.window_start,
        roundUsd((freedByWindow.get(candidate.window_start) ?? 0) + candidate.amount_usd)
      );
    }

    const count = (status: string, extra = "") =>
      (
        database
          .prepare(`SELECT COUNT(*) AS n FROM sponsorship_reservations WHERE status = ? ${extra}`)
          .get(...(extra ? [status, nowIso] : [status])) as { n: number }
      ).n;

    const windows = [...freedByWindow.entries()].map(([windowStart, amount]) => ({
      windowStart,
      globalSpentUsd: roundUsd(readGlobalSpent(database, windowStart)),
      freedAmountUsd: amount
    }));

    if (windows.length === 0) {
      const today = getDailyWindowStart(now);
      windows.push({
        windowStart: today,
        globalSpentUsd: roundUsd(readGlobalSpent(database, today)),
        freedAmountUsd: 0
      });
    }

    return {
      mode: apply ? "apply" : "dry-run",
      now: nowIso,
      freed,
      freedCount: freed.length,
      freedAmountUsd: roundUsd(freed.reduce((sum, item) => sum + item.amountUsd, 0)),
      preservedActive: count("reserved", "AND expires_at > ?"),
      preservedConfirmed: count("confirmed"),
      windows
    };
  });

  return run.immediate();
}
