import type {
  DailySettledSpendByNetwork,
  DailySettledSpendDay,
  DailySettledSpendNetwork,
  PaymentAttempt
} from "@query402/shared";

/** Default upper bound for generated UTC day buckets. */
export const DEFAULT_DAILY_SPEND_MAX_DAYS = 366;

const MICRO_USD_PER_USD = 1_000_000n;

export interface DailySettledSpendOptions {
  /** Inclusive first UTC day (YYYY-MM-DD). Defaults to the earliest attempt day. */
  from?: string;
  /** Inclusive last UTC day (YYYY-MM-DD). Defaults to the latest attempt day. */
  to?: string;
  /** Maximum number of day buckets to emit. Defaults to 366. */
  maxDays?: number;
}

const UTC_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function toUtcDay(iso: string): string | null {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date.toISOString().slice(0, 10);
}

function assertValidDay(day: string, label: string): void {
  if (!UTC_DAY_PATTERN.test(day)) {
    throw new Error(`${label} must be a UTC day in YYYY-MM-DD format`);
  }
  const date = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) {
    throw new Error(`${label} is not a valid UTC day`);
  }
}

function dayToEpochDay(day: string): number {
  return Math.floor(new Date(`${day}T00:00:00.000Z`).getTime() / 86_400_000);
}

function epochDayToDay(epochDay: number): string {
  return new Date(epochDay * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Convert a USD price to exact integer micro-USD.
 * Rounds to the nearest micro-USD (6 decimal places, same precision used by
 * the rest of the analytics API).
 */
export function usdToMicroUsd(amountUsd: number): bigint {
  if (!Number.isFinite(amountUsd)) {
    return 0n;
  }
  return BigInt(Math.round(amountUsd * 1_000_000));
}

export function microUsdToUsd(microUsd: bigint): number {
  return Number(microUsd) / Number(MICRO_USD_PER_USD);
}

interface DayState {
  settled: Map<string, { count: number; micros: bigint }>;
  verified: number;
  failed: number;
  demoPaid: number;
}

function createDayState(): DayState {
  return {
    settled: new Map(),
    verified: 0,
    failed: 0,
    demoPaid: 0
  };
}

function compareAttempts(a: PaymentAttempt, b: PaymentAttempt): number {
  const aTime = new Date(a.createdAt).getTime();
  const bTime = new Date(b.createdAt).getTime();
  if (aTime !== bTime) {
    return aTime - bTime;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Build bounded UTC-day settled spend totals grouped by network.
 *
 * Empty-day behavior: when a window is derived (from/to omitted) and there are
 * no attempts, `days` is empty and `window.dayCount` is 0. When an explicit
 * `from`/`to` range is given (or attempts span multiple days), every UTC day in
 * the inclusive window appears, including days with no activity.
 */
export function buildDailySettledSpendByNetwork(
  payments: PaymentAttempt[],
  options: DailySettledSpendOptions = {}
): DailySettledSpendByNetwork {
  if (options.from) {
    assertValidDay(options.from, "from");
  }
  if (options.to) {
    assertValidDay(options.to, "to");
  }

  const maxDays = Number.isFinite(options.maxDays)
    ? Math.min(DEFAULT_DAILY_SPEND_MAX_DAYS, Math.max(1, Math.floor(options.maxDays!)))
    : DEFAULT_DAILY_SPEND_MAX_DAYS;

  // Classify attempts first so we can bound the window from valid days.
  const dayStates = new Map<string, DayState>();
  const validDays: string[] = [];
  let verifiedCount = 0;
  let failedCount = 0;
  let demoPaidCount = 0;
  let duplicateSettledCount = 0;

  const sorted = [...payments].sort(compareAttempts);
  const seenTransactionHashes = new Set<string>();

  for (const payment of sorted) {
    const day = toUtcDay(payment.createdAt);
    if (!day) {
      continue;
    }

    // Duplicate transaction references are checked only among settled attempts;
    // non-settled statuses are counted separately and never contribute spend.
    if (payment.status === "settled") {
      const reference = payment.transactionHash?.trim();
      if (reference) {
        if (seenTransactionHashes.has(reference)) {
          duplicateSettledCount += 1;
          continue;
        }
        seenTransactionHashes.add(reference);
      }
    }

    validDays.push(day);
    let state = dayStates.get(day);
    if (!state) {
      state = createDayState();
      dayStates.set(day, state);
    }

    switch (payment.status) {
      case "settled": {
        const bucket = state.settled.get(payment.network) ?? { count: 0, micros: 0n };
        bucket.count += 1;
        bucket.micros += usdToMicroUsd(payment.amountUsd);
        state.settled.set(payment.network, bucket);
        break;
      }
      case "verified":
        state.verified += 1;
        verifiedCount += 1;
        break;
      case "failed":
        state.failed += 1;
        failedCount += 1;
        break;
      case "demo-paid":
        state.demoPaid += 1;
        demoPaidCount += 1;
        break;
    }
  }

  const dataDays = [...dayStates.keys()].sort();
  const fromDay = options.from ?? dataDays[0];
  const toDay = options.to ?? dataDays[dataDays.length - 1];

  if (!fromDay || !toDay) {
    return {
      window: { from: "", to: "", dayCount: 0 },
      days: [],
      totals: {
        settledCount: 0,
        amountMicroUsd: "0",
        amountUsd: 0,
        verifiedCount: 0,
        failedCount: 0,
        demoPaidCount: 0
      },
      duplicateTransactionReferences: {
        duplicateSettledCount,
        policy: "first-wins-by-transaction-hash"
      }
    };
  }

  let fromEpoch = dayToEpochDay(fromDay);
  const toEpoch = dayToEpochDay(toDay);
  if (toEpoch < fromEpoch) {
    throw new Error("to must be on or after from");
  }

  // Bound the window to the most recent `maxDays` days when it exceeds the cap.
  if (toEpoch - fromEpoch + 1 > maxDays) {
    fromEpoch = toEpoch - maxDays + 1;
  }

  const days: DailySettledSpendDay[] = [];
  let totalSettledCount = 0;
  let totalMicroUsd = 0n;

  for (let epoch = fromEpoch; epoch <= toEpoch; epoch += 1) {
    const day = epochDayToDay(epoch);
    const state = dayStates.get(day) ?? createDayState();
    const networks: DailySettledSpendNetwork[] = [...state.settled.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([network, bucket]) => ({
        network,
        settledCount: bucket.count,
        amountMicroUsd: bucket.micros.toString(),
        amountUsd: microUsdToUsd(bucket.micros)
      }));

    let dayCount = 0;
    let dayMicros = 0n;
    for (const network of networks) {
      dayCount += network.settledCount;
      dayMicros += BigInt(network.amountMicroUsd);
    }
    totalSettledCount += dayCount;
    totalMicroUsd += dayMicros;

    days.push({
      day,
      networks,
      settledCount: dayCount,
      amountMicroUsd: dayMicros.toString(),
      amountUsd: microUsdToUsd(dayMicros),
      nonSettledCounts: {
        verified: state.verified,
        failed: state.failed,
        demoPaid: state.demoPaid
      }
    });
  }

  return {
    window: {
      from: epochDayToDay(fromEpoch),
      to: epochDayToDay(toEpoch),
      dayCount: days.length
    },
    days,
    totals: {
      settledCount: totalSettledCount,
      amountMicroUsd: totalMicroUsd.toString(),
      amountUsd: microUsdToUsd(totalMicroUsd),
      verifiedCount,
      failedCount,
      demoPaidCount
    },
    duplicateTransactionReferences: {
      duplicateSettledCount,
      policy: "first-wins-by-transaction-hash"
    }
  };
}
