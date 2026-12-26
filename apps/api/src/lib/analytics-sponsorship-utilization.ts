import type {
  PaymentAttempt,
  SponsorshipBudgetScope,
  SponsorshipBudgetUtilization,
  SponsorshipReleaseEvent,
  SponsorshipUtilizationCurrencyTotals,
  SponsorshipUtilizationExportRow,
  SponsorshipUtilizationReport
} from "@query402/shared";
import { hashPayerKey } from "./analytics-privacy.js";
import { type AnalyticsCsvColumn, toCsv } from "./analytics-csv.js";

/** Maximum allowed time-window span for sponsorship utilization reports (366 days). */
export const MAX_SPONSORSHIP_WINDOW_DAYS = 366;

const MAX_SPONSORSHIP_WINDOW_MS = MAX_SPONSORSHIP_WINDOW_DAYS * 86_400_000;
const MICRO_UNITS_SCALE = 1_000_000n;
const DEFAULT_CURRENCY = "USD";
const DECIMAL_AMOUNT_PATTERN = /^(\d+)(?:\.(\d+))?$/;

/**
 * Thrown when the requested sponsorship utilization time window is invalid
 * (malformed ISO-8601 timestamp, `from > to`, or span exceeding
 * {@link MAX_SPONSORSHIP_WINDOW_DAYS} days).
 *
 * Callers on HTTP entry points map this error to HTTP 400 with a structured
 * error payload. Malformed individual records inside a valid window do not
 * throw; they are skipped and counted in `report.diagnostics`.
 */
export class SponsorshipUtilizationWindowError extends Error {
  readonly name = "SponsorshipUtilizationWindowError";
}

export interface SponsorshipUtilizationOptions {
  /** Inclusive ISO-8601 start timestamp (or YYYY-MM-DD, interpreted as 00:00:00.000Z). */
  from?: string;
  /** Inclusive ISO-8601 end timestamp (or YYYY-MM-DD, interpreted as 23:59:59.999Z). */
  to?: string;
  /** Optional explicit release events (e.g. budget releases without a persisted payment row). */
  releaseEvents?: SponsorshipReleaseEvent[];
  /** Maximum allowed window span in days. Defaults to 366. */
  maxWindowDays?: number;
}

const UTC_DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseWindowBound(raw: string, bound: "from" | "to"): Date {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SponsorshipUtilizationWindowError(
      `${bound} must be a valid ISO-8601 timestamp or YYYY-MM-DD date`
    );
  }

  if (UTC_DATE_ONLY_PATTERN.test(trimmed)) {
    const suffix = bound === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z";
    const parsed = new Date(`${trimmed}${suffix}`);
    if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
      throw new SponsorshipUtilizationWindowError(`${bound} is not a valid calendar date`);
    }
    return parsed;
  }

  // Require an explicit timezone designator (Z or +/-HH:MM) for full timestamps so
  // window boundaries never depend on the host server's local timezone.
  if (!/(Z|[+-]\d{2}:\d{2})$/i.test(trimmed)) {
    throw new SponsorshipUtilizationWindowError(
      `${bound} must include an explicit UTC offset or Z designator`
    );
  }

  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new SponsorshipUtilizationWindowError(`${bound} must be a valid ISO-8601 timestamp`);
  }
  return parsed;
}

function parseRecordTimestamp(iso: string): number | null {
  if (!iso || typeof iso !== "string") {
    return null;
  }
  const time = Date.parse(iso);
  return Number.isNaN(time) ? null : time;
}

/**
 * Parse a non-negative decimal amount into exact integer micro-units
 * (1 unit = 1,000,000 micro-units) without intermediate IEEE-754 addition drift.
 *
 * Accepts either a canonical decimal string (preferred when present) or a
 * finite non-negative JS number. Returns `null` for invalid or negative inputs.
 */
export function parseExactMicroUnits(amountUsd: number, rawAmount?: string): bigint | null {
  if (typeof rawAmount === "string" && rawAmount.trim().length > 0) {
    const trimmed = rawAmount.trim();
    const match = DECIMAL_AMOUNT_PATTERN.exec(trimmed);
    if (match) {
      const whole = BigInt(match[1]);
      const fracRaw = match[2] ?? "";
      if (fracRaw.length <= 6) {
        const padded = fracRaw.padEnd(6, "0");
        return whole * MICRO_UNITS_SCALE + BigInt(padded);
      }
      // Round half-up at the 7th decimal place.
      const kept = BigInt(fracRaw.slice(0, 6));
      const nextDigit = Number(fracRaw[6]);
      const rounded = nextDigit >= 5 ? kept + 1n : kept;
      return whole * MICRO_UNITS_SCALE + rounded;
    }
  }

  if (typeof amountUsd !== "number" || !Number.isFinite(amountUsd) || amountUsd < 0) {
    return null;
  }

  return BigInt(Math.round(amountUsd * 1_000_000));
}

export function microUnitsToDecimal(microUnits: bigint): number {
  return Number(microUnits) / Number(MICRO_UNITS_SCALE);
}

function normalizeCurrency(asset?: string): string {
  const trimmed = asset?.trim();
  if (!trimmed) {
    return DEFAULT_CURRENCY;
  }
  return trimmed.toUpperCase();
}

function isSponsoredAttempt(attempt: PaymentAttempt): boolean {
  return (
    attempt.paymentSource === "sponsored" ||
    (typeof attempt.sponsorshipGrantId === "string" && attempt.sponsorshipGrantId.trim().length > 0)
  );
}

function resolveWalletKey(attempt: PaymentAttempt): string {
  const rawWallet = attempt.payerPublicKey?.trim() || attempt.sponsorPublicKey?.trim();
  if (!rawWallet) {
    return "unknown";
  }
  return hashPayerKey(rawWallet) ?? "unknown";
}

function resolveReleaseWalletKey(event: SponsorshipReleaseEvent): string {
  const rawWallet = event.wallet?.trim();
  if (!rawWallet) {
    return "unknown";
  }
  return hashPayerKey(rawWallet) ?? "unknown";
}

function isFullUtcDayWindow(fromDate: Date, toDate: Date): boolean {
  const startsAtMidnight =
    fromDate.getUTCHours() === 0 &&
    fromDate.getUTCMinutes() === 0 &&
    fromDate.getUTCSeconds() === 0 &&
    fromDate.getUTCMilliseconds() === 0;
  const endsAtDayEnd =
    toDate.getUTCHours() === 23 &&
    toDate.getUTCMinutes() === 59 &&
    toDate.getUTCSeconds() === 59 &&
    toDate.getUTCMilliseconds() === 999;
  return startsAtMidnight && endsAtDayEnd;
}

interface CurrencyAccumulator {
  reservedCount: number;
  reservedMicros: bigint;
  settledCount: number;
  settledMicros: bigint;
  releasedCount: number;
  releasedMicros: bigint;
}

function createCurrencyAccumulator(): CurrencyAccumulator {
  return {
    reservedCount: 0,
    reservedMicros: 0n,
    settledCount: 0,
    settledMicros: 0n,
    releasedCount: 0,
    releasedMicros: 0n
  };
}

interface BudgetAccumulator {
  budgetId: string;
  scope: SponsorshipBudgetScope;
  walletKey: string | null;
  currencies: Map<string, CurrencyAccumulator>;
}

function getOrCreateBudget(
  map: Map<string, BudgetAccumulator>,
  scope: SponsorshipBudgetScope,
  walletKey: string | null
): BudgetAccumulator {
  const budgetId = scope === "global" ? "global" : `wallet:${walletKey ?? "unknown"}`;
  let entry = map.get(budgetId);
  if (!entry) {
    entry = {
      budgetId,
      scope,
      walletKey: scope === "global" ? null : (walletKey ?? "unknown"),
      currencies: new Map()
    };
    map.set(budgetId, entry);
  }
  return entry;
}

function getOrCreateCurrency(budget: BudgetAccumulator, currency: string): CurrencyAccumulator {
  let entry = budget.currencies.get(currency);
  if (!entry) {
    entry = createCurrencyAccumulator();
    budget.currencies.set(currency, entry);
  }
  return entry;
}

function finalizeCurrencyTotals(
  currency: string,
  acc: CurrencyAccumulator
): SponsorshipUtilizationCurrencyTotals {
  const rawOutstanding = acc.reservedMicros - acc.settledMicros - acc.releasedMicros;
  const outstandingMicros = rawOutstanding > 0n ? rawOutstanding : 0n;
  const rawNetUtilized = acc.reservedMicros - acc.releasedMicros;
  const netUtilizedMicros = rawNetUtilized > 0n ? rawNetUtilized : 0n;

  const settlementRate =
    acc.reservedMicros > 0n
      ? Number((Number(acc.settledMicros) / Number(acc.reservedMicros)).toFixed(6))
      : null;

  return {
    currency,
    reservedCount: acc.reservedCount,
    reservedMicroUnits: acc.reservedMicros.toString(),
    reservedAmount: microUnitsToDecimal(acc.reservedMicros),
    settledCount: acc.settledCount,
    settledMicroUnits: acc.settledMicros.toString(),
    settledAmount: microUnitsToDecimal(acc.settledMicros),
    releasedCount: acc.releasedCount,
    releasedMicroUnits: acc.releasedMicros.toString(),
    releasedAmount: microUnitsToDecimal(acc.releasedMicros),
    outstandingMicroUnits: outstandingMicros.toString(),
    outstandingAmount: microUnitsToDecimal(outstandingMicros),
    netUtilizedMicroUnits: netUtilizedMicros.toString(),
    netUtilizedAmount: microUnitsToDecimal(netUtilizedMicros),
    settlementRate
  };
}

function compareAttempts(a: PaymentAttempt, b: PaymentAttempt): number {
  const aTime = parseRecordTimestamp(a.createdAt) ?? 0;
  const bTime = parseRecordTimestamp(b.createdAt) ?? 0;
  if (aTime !== bTime) {
    return aTime - bTime;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareReleaseEvents(a: SponsorshipReleaseEvent, b: SponsorshipReleaseEvent): number {
  const aTime = parseRecordTimestamp(a.releasedAt) ?? 0;
  const bTime = parseRecordTimestamp(b.releasedAt) ?? 0;
  if (aTime !== bTime) {
    return aTime - bTime;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build a sponsorship utilization report over a bounded UTC time window.
 *
 * Semantics:
 * - Only sponsored payment attempts (`paymentSource === "sponsored"` or non-empty
 *   `sponsorshipGrantId`) and explicit `releaseEvents` are included.
 * - Every sponsored reservation debits both the per-wallet budget and the global
 *   budget, matching `apps/api/src/lib/sponsorship/budget.ts`.
 * - `verified` attempts count toward reserved totals (active/outstanding).
 * - `settled` (and sponsored `demo-paid`) attempts count toward reserved and
 *   settled totals. Duplicate settled `transactionHash` references use a
 *   first-wins policy so settled totals are never inflated.
 * - `failed` sponsored attempts count toward reserved and released totals
 *   (matching `releaseBudget` on execution failure).
 * - Explicit `releaseEvents` add to released totals for both the wallet budget
 *   and global budget.
 * - Mixed currencies are strictly segregated per `(budgetId, currency)`.
 *
 * Failure behavior:
 * - Throws {@link SponsorshipUtilizationWindowError} if `from` or `to` is
 *   malformed, lacks a UTC timezone designator (for full timestamps), if
 *   `from > to`, or if the window exceeds `maxWindowDays` (default 366).
 * - Skips individual records with malformed timestamps or invalid/negative
 *   amounts without throwing, reporting exact counts in `diagnostics`.
 */
export function buildSponsorshipUtilizationReport(
  payments: PaymentAttempt[],
  options: SponsorshipUtilizationOptions = {}
): SponsorshipUtilizationReport {
  const maxWindowDays = options.maxWindowDays ?? MAX_SPONSORSHIP_WINDOW_DAYS;
  if (!Number.isInteger(maxWindowDays) || maxWindowDays < 1) {
    throw new SponsorshipUtilizationWindowError("maxWindowDays must be a positive integer");
  }
  const maxWindowMs = Math.min(maxWindowDays * 86_400_000, MAX_SPONSORSHIP_WINDOW_MS);

  const releaseEvents = options.releaseEvents ?? [];

  const diagnostics = {
    includedPaymentCount: 0,
    includedReleaseEventCount: 0,
    excludedNonSponsoredCount: 0,
    excludedOutOfWindowCount: 0,
    skippedInvalidTimestampCount: 0,
    skippedInvalidAmountCount: 0,
    duplicateGrantSettlementCount: 0
  };

  // Validate explicit bounds first so invalid caller inputs fail fast even when
  // the dataset is empty.
  const explicitFrom = options.from !== undefined ? parseWindowBound(options.from, "from") : null;
  const explicitTo = options.to !== undefined ? parseWindowBound(options.to, "to") : null;

  if (explicitFrom && explicitTo && explicitFrom.getTime() > explicitTo.getTime()) {
    throw new SponsorshipUtilizationWindowError("from must be on or before to");
  }

  // Collect valid timestamps to derive default window bounds when omitted.
  let earliestMs: number | null = null;
  let latestMs: number | null = null;
  for (const attempt of payments) {
    if (!isSponsoredAttempt(attempt)) {
      continue;
    }
    const ts = parseRecordTimestamp(attempt.createdAt);
    if (ts === null) {
      continue;
    }
    if (earliestMs === null || ts < earliestMs) earliestMs = ts;
    if (latestMs === null || ts > latestMs) latestMs = ts;
  }
  for (const event of releaseEvents) {
    const ts = parseRecordTimestamp(event.releasedAt);
    if (ts === null) {
      continue;
    }
    if (earliestMs === null || ts < earliestMs) earliestMs = ts;
    if (latestMs === null || ts > latestMs) latestMs = ts;
  }

  let fromDate: Date;
  let toDate: Date;
  if (explicitFrom && explicitTo) {
    fromDate = explicitFrom;
    toDate = explicitTo;
  } else if (explicitFrom) {
    fromDate = explicitFrom;
    toDate =
      latestMs !== null && latestMs >= explicitFrom.getTime() ? new Date(latestMs) : explicitFrom;
  } else if (explicitTo) {
    toDate = explicitTo;
    fromDate =
      earliestMs !== null && earliestMs <= explicitTo.getTime() ? new Date(earliestMs) : explicitTo;
  } else if (earliestMs !== null && latestMs !== null) {
    fromDate = new Date(earliestMs);
    toDate = new Date(latestMs);
  } else {
    const emptyNow = new Date(0);
    return {
      window: {
        from: emptyNow.toISOString(),
        to: emptyNow.toISOString(),
        partialPeriod: false,
        durationMs: 0
      },
      budgets: [],
      totalsByCurrency: [],
      exportRows: [],
      diagnostics: {
        ...diagnostics,
        excludedNonSponsoredCount: payments.filter((p) => !isSponsoredAttempt(p)).length,
        skippedInvalidTimestampCount:
          payments.filter(
            (p) => isSponsoredAttempt(p) && parseRecordTimestamp(p.createdAt) === null
          ).length + releaseEvents.filter((e) => parseRecordTimestamp(e.releasedAt) === null).length
      }
    };
  }

  const fromMs = fromDate.getTime();
  const toMs = toDate.getTime();
  const durationMs = toMs - fromMs;

  if (durationMs < 0) {
    throw new SponsorshipUtilizationWindowError("from must be on or before to");
  }
  if (durationMs > maxWindowMs) {
    throw new SponsorshipUtilizationWindowError(
      `Requested window exceeds maximum of ${maxWindowDays} days`
    );
  }

  const budgetMap = new Map<string, BudgetAccumulator>();
  const seenSettledTxHashes = new Set<string>();

  const sortedPayments = [...payments].sort(compareAttempts);
  for (const attempt of sortedPayments) {
    if (!isSponsoredAttempt(attempt)) {
      diagnostics.excludedNonSponsoredCount += 1;
      continue;
    }

    const ts = parseRecordTimestamp(attempt.createdAt);
    if (ts === null) {
      diagnostics.skippedInvalidTimestampCount += 1;
      continue;
    }

    if (ts < fromMs || ts > toMs) {
      diagnostics.excludedOutOfWindowCount += 1;
      continue;
    }

    const micros = parseExactMicroUnits(attempt.amountUsd, attempt.amount);
    if (micros === null) {
      diagnostics.skippedInvalidAmountCount += 1;
      continue;
    }

    const currency = normalizeCurrency(attempt.asset);
    const walletKey = resolveWalletKey(attempt);

    const isSettledStatus = attempt.status === "settled" || attempt.status === "demo-paid";
    const txHash = attempt.transactionHash?.trim();
    if (isSettledStatus && txHash) {
      if (seenSettledTxHashes.has(txHash)) {
        diagnostics.duplicateGrantSettlementCount += 1;
        continue;
      }
      seenSettledTxHashes.add(txHash);
    }

    diagnostics.includedPaymentCount += 1;

    const globalBudget = getOrCreateBudget(budgetMap, "global", null);
    const walletBudget = getOrCreateBudget(budgetMap, "wallet", walletKey);

    for (const target of [globalBudget, walletBudget]) {
      const bucket = getOrCreateCurrency(target, currency);
      bucket.reservedCount += 1;
      bucket.reservedMicros += micros;

      if (isSettledStatus) {
        bucket.settledCount += 1;
        bucket.settledMicros += micros;
      } else if (attempt.status === "failed") {
        bucket.releasedCount += 1;
        bucket.releasedMicros += micros;
      }
    }
  }

  const sortedReleases = [...releaseEvents].sort(compareReleaseEvents);
  for (const event of sortedReleases) {
    const ts = parseRecordTimestamp(event.releasedAt);
    if (ts === null) {
      diagnostics.skippedInvalidTimestampCount += 1;
      continue;
    }

    if (ts < fromMs || ts > toMs) {
      diagnostics.excludedOutOfWindowCount += 1;
      continue;
    }

    const micros = parseExactMicroUnits(event.amountUsd, event.amount);
    if (micros === null) {
      diagnostics.skippedInvalidAmountCount += 1;
      continue;
    }

    const currency = normalizeCurrency(event.asset);
    const walletKey = resolveReleaseWalletKey(event);

    diagnostics.includedReleaseEventCount += 1;

    const globalBudget = getOrCreateBudget(budgetMap, "global", null);
    const walletBudget = getOrCreateBudget(budgetMap, "wallet", walletKey);

    for (const target of [globalBudget, walletBudget]) {
      const bucket = getOrCreateCurrency(target, currency);
      bucket.releasedCount += 1;
      bucket.releasedMicros += micros;
    }
  }

  const sortedBudgets = [...budgetMap.values()].sort((a, b) => {
    if (a.scope !== b.scope) {
      return a.scope === "global" ? -1 : 1;
    }
    return a.budgetId < b.budgetId ? -1 : a.budgetId > b.budgetId ? 1 : 0;
  });

  const windowFromIso = fromDate.toISOString();
  const windowToIso = toDate.toISOString();

  const budgets: SponsorshipBudgetUtilization[] = sortedBudgets.map((entry) => {
    const currencies = [...entry.currencies.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([currency, acc]) => finalizeCurrencyTotals(currency, acc));

    return {
      budgetId: entry.budgetId,
      scope: entry.scope,
      walletKey: entry.walletKey,
      currencies
    };
  });

  const globalEntry = budgets.find((b) => b.scope === "global");
  const totalsByCurrency: SponsorshipUtilizationCurrencyTotals[] = globalEntry
    ? globalEntry.currencies.map((c) => ({ ...c }))
    : [];

  const exportRows: SponsorshipUtilizationExportRow[] = [];
  for (const budget of budgets) {
    for (const currencyTotals of budget.currencies) {
      exportRows.push({
        windowFrom: windowFromIso,
        windowTo: windowToIso,
        budgetId: budget.budgetId,
        scope: budget.scope,
        walletKey: budget.walletKey ?? "",
        currency: currencyTotals.currency,
        reservedCount: currencyTotals.reservedCount,
        reservedMicroUnits: currencyTotals.reservedMicroUnits,
        reservedAmount: currencyTotals.reservedAmount,
        settledCount: currencyTotals.settledCount,
        settledMicroUnits: currencyTotals.settledMicroUnits,
        settledAmount: currencyTotals.settledAmount,
        releasedCount: currencyTotals.releasedCount,
        releasedMicroUnits: currencyTotals.releasedMicroUnits,
        releasedAmount: currencyTotals.releasedAmount,
        outstandingMicroUnits: currencyTotals.outstandingMicroUnits,
        outstandingAmount: currencyTotals.outstandingAmount,
        netUtilizedMicroUnits: currencyTotals.netUtilizedMicroUnits,
        netUtilizedAmount: currencyTotals.netUtilizedAmount,
        settlementRate: currencyTotals.settlementRate
      });
    }
  }

  return {
    window: {
      from: windowFromIso,
      to: windowToIso,
      partialPeriod: !isFullUtcDayWindow(fromDate, toDate),
      durationMs
    },
    budgets,
    totalsByCurrency,
    exportRows,
    diagnostics
  };
}

export const SPONSORSHIP_UTILIZATION_CSV_COLUMNS: AnalyticsCsvColumn<SponsorshipUtilizationExportRow>[] =
  [
    { header: "window_from", select: (r) => r.windowFrom, neutralizeFormulas: false },
    { header: "window_to", select: (r) => r.windowTo, neutralizeFormulas: false },
    { header: "budget_id", select: (r) => r.budgetId, neutralizeFormulas: true },
    { header: "scope", select: (r) => r.scope, neutralizeFormulas: false },
    { header: "wallet_key", select: (r) => r.walletKey, neutralizeFormulas: true },
    { header: "currency", select: (r) => r.currency, neutralizeFormulas: true },
    { header: "reserved_count", select: (r) => r.reservedCount, neutralizeFormulas: false },
    {
      header: "reserved_micro_units",
      select: (r) => r.reservedMicroUnits,
      neutralizeFormulas: false
    },
    { header: "reserved_amount", select: (r) => r.reservedAmount, neutralizeFormulas: false },
    { header: "settled_count", select: (r) => r.settledCount, neutralizeFormulas: false },
    {
      header: "settled_micro_units",
      select: (r) => r.settledMicroUnits,
      neutralizeFormulas: false
    },
    { header: "settled_amount", select: (r) => r.settledAmount, neutralizeFormulas: false },
    { header: "released_count", select: (r) => r.releasedCount, neutralizeFormulas: false },
    {
      header: "released_micro_units",
      select: (r) => r.releasedMicroUnits,
      neutralizeFormulas: false
    },
    { header: "released_amount", select: (r) => r.releasedAmount, neutralizeFormulas: false },
    {
      header: "outstanding_micro_units",
      select: (r) => r.outstandingMicroUnits,
      neutralizeFormulas: false
    },
    {
      header: "outstanding_amount",
      select: (r) => r.outstandingAmount,
      neutralizeFormulas: false
    },
    {
      header: "net_utilized_micro_units",
      select: (r) => r.netUtilizedMicroUnits,
      neutralizeFormulas: false
    },
    {
      header: "net_utilized_amount",
      select: (r) => r.netUtilizedAmount,
      neutralizeFormulas: false
    },
    { header: "settlement_rate", select: (r) => r.settlementRate, neutralizeFormulas: false }
  ];

/**
 * Serialize a sponsorship utilization report as an RFC 4180 CSV document with
 * spreadsheet formula neutralization on string columns.
 */
export function buildSponsorshipUtilizationCsv(report: SponsorshipUtilizationReport): string {
  return toCsv(SPONSORSHIP_UTILIZATION_CSV_COLUMNS, report.exportRows);
}
