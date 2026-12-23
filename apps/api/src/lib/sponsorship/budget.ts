import type Database from "better-sqlite3";
import { config } from "../config.js";
import { getSponsorshipDb, runInTransaction } from "./store.js";

export class SponsorshipNonceReplayError extends Error {
  readonly name = "SponsorshipNonceReplayError";
}

export class SponsorshipBudgetExceededError extends Error {
  readonly name = "SponsorshipBudgetExceededError";

  constructor(public readonly scope: "wallet" | "global") {
    super(`budget exceeded: ${scope}`);
  }
}

export class SponsorshipPreviewMismatchError extends Error {
  readonly name = "SponsorshipPreviewMismatchError";

  constructor(
    public readonly expectedAmountUsd: number,
    public readonly actualAmountUsd: number
  ) {
    super(`preview amount ${expectedAmountUsd} does not match budget amount ${actualAmountUsd}`);
  }
}

export function getDailyWindowStart(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function exceedsBudgetLimit(spentUsd: number, amountUsd: number, limitUsd: number): boolean {
  return Number((spentUsd + amountUsd).toFixed(6)) > Number(limitUsd.toFixed(6));
}

export function readSpentUsd(
  database: Database.Database,
  scope: "global" | "wallet",
  wallet: string | null,
  windowStart: string
): number {
  const row = database
    .prepare(
      `SELECT spent_usd
       FROM sponsorship_budgets
       WHERE scope = ? AND wallet IS ? AND window_start = ?`
    )
    .get(scope, wallet, windowStart) as { spent_usd: number } | undefined;

  if (wallet === null) {
    const total = database
      .prepare(
        `SELECT COALESCE(SUM(spent_usd), 0) AS spent_usd
         FROM sponsorship_budgets
         WHERE scope = ? AND wallet IS NULL AND window_start = ?`
      )
      .get(scope, windowStart) as { spent_usd: number };
    return total.spent_usd;
  }

  return row?.spent_usd ?? 0;
}

function incrementBudget(
  database: Database.Database,
  scope: "global" | "wallet",
  wallet: string | null,
  windowStart: string,
  amountUsd: number
): void {
  if (wallet === null) {
    // SQLite treats NULLs as distinct inside a PRIMARY KEY, so the
    // ON CONFLICT upsert below never matches the global row and would insert
    // a new row per reservation. Update the existing global row explicitly.
    const updated = database
      .prepare(
        `UPDATE sponsorship_budgets
         SET spent_usd = spent_usd + ?
         WHERE scope = ? AND wallet IS NULL AND window_start = ?`
      )
      .run(amountUsd, scope, windowStart);

    if (updated.changes === 0) {
      database
        .prepare(
          `INSERT INTO sponsorship_budgets (scope, wallet, spent_usd, window_start)
           VALUES (?, NULL, ?, ?)`
        )
        .run(scope, amountUsd, windowStart);
    }
    return;
  }

  database
    .prepare(
      `INSERT INTO sponsorship_budgets (scope, wallet, spent_usd, window_start)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(scope, wallet, window_start)
       DO UPDATE SET spent_usd = spent_usd + excluded.spent_usd`
    )
    .run(scope, wallet, amountUsd, windowStart);
}

function decrementBudget(
  database: Database.Database,
  scope: "global" | "wallet",
  wallet: string | null,
  windowStart: string,
  amountUsd: number
): void {
  if (wallet === null) {
    // Only adjust the first global row so duplicate rows left by older
    // versions are not each credited the full amount.
    database
      .prepare(
        `UPDATE sponsorship_budgets
         SET spent_usd = MAX(0, spent_usd - ?)
         WHERE rowid = (
           SELECT rowid FROM sponsorship_budgets
           WHERE scope = ? AND wallet IS NULL AND window_start = ?
           ORDER BY rowid ASC LIMIT 1
         )`
      )
      .run(amountUsd, scope, windowStart);
    return;
  }

  database
    .prepare(
      `UPDATE sponsorship_budgets
       SET spent_usd = MAX(0, spent_usd - ?)
       WHERE scope = ? AND wallet IS ? AND window_start = ?`
    )
    .run(amountUsd, scope, wallet, windowStart);
}

export function isNonceConsumed(nonce: string): boolean {
  const database = getSponsorshipDb();
  const row = database
    .prepare(`SELECT 1 AS found FROM sponsorship_nonces WHERE nonce = ?`)
    .get(nonce);
  return Boolean(row);
}

export function wouldExceedBudget(
  wallet: string,
  amountUsd: number,
  windowStart = getDailyWindowStart()
): "wallet" | "global" | null {
  const database = getSponsorshipDb();
  const walletSpent = readSpentUsd(database, "wallet", wallet, windowStart);

  if (exceedsBudgetLimit(walletSpent, amountUsd, config.SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD)) {
    return "wallet";
  }

  const globalSpent = readSpentUsd(database, "global", null, windowStart);

  if (exceedsBudgetLimit(globalSpent, amountUsd, config.SPONSORSHIP_GLOBAL_DAILY_BUDGET_USD)) {
    return "global";
  }

  return null;
}

export function checkAndReserveBudget(input: {
  wallet: string;
  amountUsd: number;
  nonce: string;
  grantId: string;
}): void {
  runInTransaction((database) => {
    const windowStart = getDailyWindowStart();
    const consumedAt = new Date().toISOString();

    const existingNonce = database
      .prepare(`SELECT 1 AS found FROM sponsorship_nonces WHERE nonce = ?`)
      .get(input.nonce);

    if (existingNonce) {
      throw new SponsorshipNonceReplayError();
    }

    const walletSpent = readSpentUsd(database, "wallet", input.wallet, windowStart);
    if (
      exceedsBudgetLimit(
        walletSpent,
        input.amountUsd,
        config.SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD
      )
    ) {
      throw new SponsorshipBudgetExceededError("wallet");
    }

    const globalSpent = readSpentUsd(database, "global", null, windowStart);
    if (
      exceedsBudgetLimit(globalSpent, input.amountUsd, config.SPONSORSHIP_GLOBAL_DAILY_BUDGET_USD)
    ) {
      throw new SponsorshipBudgetExceededError("global");
    }

    database
      .prepare(
        `INSERT INTO sponsorship_nonces (nonce, grant_id, consumed_at)
         VALUES (?, ?, ?)`
      )
      .run(input.nonce, input.grantId, consumedAt);

    incrementBudget(database, "wallet", input.wallet, windowStart, input.amountUsd);
    incrementBudget(database, "global", null, windowStart, input.amountUsd);

    // Track the reservation so abandoned (never settled, never released)
    // reservations can be reconciled later. See reconcile.ts.
    const reservedAtMs = Date.now();
    database
      .prepare(
        `INSERT INTO sponsorship_reservations
           (nonce, grant_id, wallet, amount_usd, window_start, status, reserved_at, expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'reserved', ?, ?, ?)`
      )
      .run(
        input.nonce,
        input.grantId,
        input.wallet,
        input.amountUsd,
        windowStart,
        new Date(reservedAtMs).toISOString(),
        new Date(reservedAtMs + config.SPONSORSHIP_GRANT_TTL_SECONDS * 1000).toISOString(),
        new Date(reservedAtMs).toISOString()
      );
  });
}

export interface ReservationRef {
  nonce?: string;
  grantId?: string;
}

interface ReservationRow {
  nonce: string;
  grant_id: string;
  wallet: string;
  amount_usd: number;
  window_start: string;
  status: "reserved" | "confirmed" | "released" | "expired";
}

function findReservation(
  database: Database.Database,
  ref: ReservationRef | undefined,
  wallet?: string,
  amountUsd?: number
): ReservationRow | undefined {
  if (ref?.nonce) {
    return database
      .prepare(`SELECT * FROM sponsorship_reservations WHERE nonce = ?`)
      .get(ref.nonce) as ReservationRow | undefined;
  }

  if (ref?.grantId) {
    return database
      .prepare(
        `SELECT * FROM sponsorship_reservations WHERE grant_id = ? ORDER BY reserved_at DESC LIMIT 1`
      )
      .get(ref.grantId) as ReservationRow | undefined;
  }

  if (wallet !== undefined && amountUsd !== undefined) {
    // Legacy callers only know the wallet and amount: settle the oldest open
    // reservation that matches.
    return database
      .prepare(
        `SELECT * FROM sponsorship_reservations
         WHERE wallet = ? AND status = 'reserved'
           AND ABS(amount_usd - ?) < 0.0000005
         ORDER BY reserved_at ASC LIMIT 1`
      )
      .get(wallet, amountUsd) as ReservationRow | undefined;
  }

  return undefined;
}

function setReservationStatus(
  database: Database.Database,
  nonce: string,
  status: ReservationRow["status"]
): void {
  database
    .prepare(`UPDATE sponsorship_reservations SET status = ?, updated_at = ? WHERE nonce = ?`)
    .run(status, new Date().toISOString(), nonce);
}

/**
 * Marks a reservation as confirmed (settled). Accepts the grant id or nonce so
 * the exact reservation is finalized; with no reference the most recent open
 * reservation is confirmed, preserving the original no-argument call.
 *
 * If reconciliation already expired the reservation (the run outlived the
 * grant TTL), the charge is re-applied because the settlement did succeed.
 */
export function commitBudget(ref?: ReservationRef | string): void {
  const reference: ReservationRef | undefined = typeof ref === "string" ? { grantId: ref } : ref;

  runInTransaction((database) => {
    let row: ReservationRow | undefined;
    if (reference) {
      row = findReservation(database, reference);
    } else {
      row = database
        .prepare(
          `SELECT * FROM sponsorship_reservations WHERE status = 'reserved'
           ORDER BY reserved_at DESC LIMIT 1`
        )
        .get() as ReservationRow | undefined;
    }

    if (!row || row.status === "confirmed" || row.status === "released") {
      return;
    }

    if (row.status === "expired") {
      incrementBudget(database, "wallet", row.wallet, row.window_start, row.amount_usd);
      incrementBudget(database, "global", null, row.window_start, row.amount_usd);
    }

    setReservationStatus(database, row.nonce, "confirmed");
  });
}

/**
 * Releases a reservation after a failed run. Pass the grant id or nonce to
 * release the exact reservation; the legacy (wallet, amount) form releases the
 * oldest matching open reservation.
 *
 * Releasing a reservation that reconciliation already expired does not credit
 * the budget a second time.
 */
export function releaseBudget(
  wallet: string,
  amountUsd: number,
  ref?: ReservationRef | string
): void {
  const reference: ReservationRef | undefined = typeof ref === "string" ? { grantId: ref } : ref;

  runInTransaction((database) => {
    const row = findReservation(database, reference, wallet, amountUsd);

    if (!row) {
      // Untracked legacy spend: keep the previous behaviour.
      const windowStart = getDailyWindowStart();
      decrementBudget(database, "wallet", wallet, windowStart, amountUsd);
      decrementBudget(database, "global", null, windowStart, amountUsd);
      return;
    }

    if (row.status !== "reserved") {
      return;
    }

    decrementBudget(database, "wallet", row.wallet, row.window_start, row.amount_usd);
    decrementBudget(database, "global", null, row.window_start, row.amount_usd);
    setReservationStatus(database, row.nonce, "released");
  });
}

export interface BudgetSnapshot {
  windowStart: string;
  walletSpentUsd: number;
  globalSpentUsd: number;
  walletRemainingUsd: number;
  globalRemainingUsd: number;
  walletLimitUsd: number;
  globalLimitUsd: number;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

export function readBudgetSnapshot(
  wallet: string,
  windowStart = getDailyWindowStart()
): BudgetSnapshot {
  const database = getSponsorshipDb();
  const walletSpentUsd = readSpentUsd(database, "wallet", wallet, windowStart);
  const globalSpentUsd = readSpentUsd(database, "global", null, windowStart);
  const walletLimitUsd = config.SPONSORSHIP_PER_WALLET_DAILY_BUDGET_USD;
  const globalLimitUsd = config.SPONSORSHIP_GLOBAL_DAILY_BUDGET_USD;

  return {
    windowStart,
    walletSpentUsd,
    globalSpentUsd,
    walletRemainingUsd: roundUsd(Math.max(walletLimitUsd - walletSpentUsd, 0)),
    globalRemainingUsd: roundUsd(Math.max(globalLimitUsd - globalSpentUsd, 0)),
    walletLimitUsd,
    globalLimitUsd
  };
}

export function getRemainingBudget(wallet: string): number | null {
  return readBudgetSnapshot(wallet).walletRemainingUsd;
}

export interface GrantWithDebitInput {
  wallet: string;
  amountUsd: number;
  nonce: string;
  grantId: string;
  /** Amount the policy preview authorized. Must match `amountUsd`. */
  previewAmountUsd: number;
}

/**
 * Atomically applies the grant debit only when the policy preview and the
 * budget store agree on the exact spend. The nonce insert, budget debit, and
 * amount validation all run inside a single transaction, so a failed grant
 * leaves the remaining budget unchanged and two overlapping grants cannot
 * spend the last unit twice.
 */
export function grantWithDebit(input: GrantWithDebitInput): void {
  if (Number(input.previewAmountUsd.toFixed(6)) !== Number(input.amountUsd.toFixed(6))) {
    throw new SponsorshipPreviewMismatchError(input.previewAmountUsd, input.amountUsd);
  }

  checkAndReserveBudget({
    wallet: input.wallet,
    amountUsd: input.amountUsd,
    nonce: input.nonce,
    grantId: input.grantId
  });
}
