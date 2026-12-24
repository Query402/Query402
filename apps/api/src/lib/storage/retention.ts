import type {
  AnalyticsSummary,
  ExecutionFallbackReason,
  PaymentAttempt,
  QueryMode,
  UsageEvent
} from "@query402/shared";

export const DEFAULT_RETENTION_DAYS = 90;
export const DEFAULT_RETENTION_BATCH_SIZE = 100;
export const MAX_RETENTION_BATCH_SIZE = 1_000;
export const DEFAULT_RETENTION_JOB_NAME = "usage-events-retention";

const MICRO_USD = 1_000_000;

export interface RetentionCursor {
  createdAt: string;
  id: string;
}

export interface AnalyticsRetentionCheckpoint {
  jobName: string;
  cutoffIso: string;
  cursor: RetentionCursor | null;
  prunedRows: number;
  batchesCompleted: number;
  completed: boolean;
  updatedAt: string;
}

export interface UsageRetentionRollup {
  prunedQueries: number;
  prunedDemoQueries: number;
  failedSpendMicroUsd: number;
  spendMicroUsdByCategory: Record<QueryMode, number>;
  settledSpendMicroUsdByCategory: Record<QueryMode, number>;
  demoSpendMicroUsdByCategory: Record<QueryMode, number>;
  executionSummary: AnalyticsSummary["executionSummary"];
}

export interface RetentionBatchProgress {
  batchNumber: number;
  batchPrunedCount: number;
  totalPrunedCount: number;
  preservedEvidenceCount: number;
  checkpoint: AnalyticsRetentionCheckpoint;
}

export interface AnalyticsRetentionOptions {
  /** Retention window in days when `cutoff` is not explicitly provided (default: 90). */
  retentionDays?: number;
  /** Explicit ISO-8601 UTC cutoff or Date; rows strictly older than `cutoff` are eligible. */
  cutoff?: string | Date;
  /** Reference clock used when computing `cutoff` from `retentionDays`. */
  now?: Date;
  /** Bounded number of expired usage rows pruned per atomic batch (1..1000, default: 100). */
  batchSize?: number;
  /** Optional cap on batches executed in a single invocation for bounded / scheduled runs. */
  maxBatches?: number;
  /** Logical checkpoint key (default: "usage-events-retention"). */
  jobName?: string;
  /** Hook invoked after each committed batch; throwing aborts subsequent batches safely. */
  onBatchComplete?: (progress: RetentionBatchProgress) => void | Promise<void>;
}

export interface AnalyticsRetentionResult {
  jobName: string;
  cutoffIso: string;
  batchSize: number;
  batchesRun: number;
  prunedCount: number;
  preservedEvidenceCount: number;
  remainingExpiredCount: number;
  resumedFromCursor: RetentionCursor | null;
  checkpoint: AnalyticsRetentionCheckpoint;
  completed: boolean;
}

function emptyCategoryMicros(): Record<QueryMode, number> {
  return { search: 0, news: 0, scrape: 0 };
}

function emptyFallbackReasonCounts(): Record<ExecutionFallbackReason, number> {
  return {
    timeout: 0,
    "circuit-open": 0,
    unhealthy: 0,
    "adapter-error": 0,
    "deterministic-provider": 0,
    "missing-fallback": 0
  };
}

export function createEmptyRetentionRollup(): UsageRetentionRollup {
  return {
    prunedQueries: 0,
    prunedDemoQueries: 0,
    failedSpendMicroUsd: 0,
    spendMicroUsdByCategory: emptyCategoryMicros(),
    settledSpendMicroUsdByCategory: emptyCategoryMicros(),
    demoSpendMicroUsdByCategory: emptyCategoryMicros(),
    executionSummary: {
      totalExecutions: 0,
      liveExecutions: 0,
      fallbackExecutions: 0,
      unavailableExecutions: 0,
      timeoutExecutions: 0,
      circuitOpenExecutions: 0,
      fallbackByCategory: { search: 0, news: 0, scrape: 0 },
      fallbackReasonCounts: emptyFallbackReasonCounts()
    }
  };
}

function toMicroUsd(amountUsd: number): number {
  if (!Number.isFinite(amountUsd)) return 0;
  return Math.round(amountUsd * MICRO_USD);
}

function fromMicroUsd(micros: number): number {
  return Number((micros / MICRO_USD).toFixed(6));
}

export interface NormalizedRetentionConfig {
  jobName: string;
  cutoffIso: string;
  batchSize: number;
  maxBatches: number | null;
}

export function normalizeRetentionOptions(
  options: AnalyticsRetentionOptions = {}
): NormalizedRetentionConfig {
  const jobName = options.jobName?.trim() || DEFAULT_RETENTION_JOB_NAME;
  if (!jobName) {
    throw new Error("jobName must be a non-empty string");
  }

  let cutoffDate: Date;
  if (options.cutoff instanceof Date) {
    cutoffDate = options.cutoff;
  } else if (typeof options.cutoff === "string") {
    cutoffDate = new Date(options.cutoff);
  } else {
    const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
    if (!Number.isFinite(retentionDays) || retentionDays < 0) {
      throw new Error("retentionDays must be a non-negative finite number");
    }
    const now = options.now ?? new Date();
    cutoffDate = new Date(now.getTime() - retentionDays * 86_400_000);
  }

  if (Number.isNaN(cutoffDate.getTime())) {
    throw new Error("cutoff must be a valid ISO-8601 timestamp or Date");
  }

  const rawBatchSize = options.batchSize ?? DEFAULT_RETENTION_BATCH_SIZE;
  if (
    !Number.isInteger(rawBatchSize) ||
    rawBatchSize < 1 ||
    rawBatchSize > MAX_RETENTION_BATCH_SIZE
  ) {
    throw new Error(`batchSize must be an integer between 1 and ${MAX_RETENTION_BATCH_SIZE}`);
  }

  let maxBatches: number | null = null;
  if (options.maxBatches !== undefined) {
    if (!Number.isInteger(options.maxBatches) || options.maxBatches < 1) {
      throw new Error("maxBatches must be a positive integer when provided");
    }
    maxBatches = options.maxBatches;
  }

  return {
    jobName,
    cutoffIso: cutoffDate.toISOString(),
    batchSize: rawBatchSize,
    maxBatches
  };
}

export function accumulateUsageIntoRollup(
  rollup: UsageRetentionRollup,
  batch: readonly UsageEvent[]
): UsageRetentionRollup {
  const next: UsageRetentionRollup = {
    prunedQueries: rollup.prunedQueries,
    prunedDemoQueries: rollup.prunedDemoQueries,
    failedSpendMicroUsd: rollup.failedSpendMicroUsd,
    spendMicroUsdByCategory: { ...rollup.spendMicroUsdByCategory },
    settledSpendMicroUsdByCategory: { ...rollup.settledSpendMicroUsdByCategory },
    demoSpendMicroUsdByCategory: { ...rollup.demoSpendMicroUsdByCategory },
    executionSummary: {
      ...rollup.executionSummary,
      fallbackByCategory: { ...rollup.executionSummary.fallbackByCategory },
      fallbackReasonCounts: { ...rollup.executionSummary.fallbackReasonCounts }
    }
  };

  for (const event of batch) {
    const micros = toMicroUsd(event.priceUsd);
    next.prunedQueries += 1;
    next.spendMicroUsdByCategory[event.mode] += micros;

    if (event.paymentStatus === "settled") {
      next.settledSpendMicroUsdByCategory[event.mode] += micros;
    } else if (event.paymentStatus === "demo-paid") {
      next.demoSpendMicroUsdByCategory[event.mode] += micros;
      next.prunedDemoQueries += 1;
    } else if (event.paymentStatus === "failed") {
      next.failedSpendMicroUsd += micros;
    }

    const execution = event.execution;
    if (execution) {
      next.executionSummary.totalExecutions += 1;
      if (execution.source === "live") {
        next.executionSummary.liveExecutions += 1;
      } else {
        next.executionSummary.fallbackExecutions += 1;
        next.executionSummary.fallbackByCategory[event.mode] += 1;
        const reason = execution.fallbackReason ?? "adapter-error";
        next.executionSummary.fallbackReasonCounts[reason] += 1;
        if (execution.source === "unavailable") {
          next.executionSummary.unavailableExecutions += 1;
        }
      }
      if (execution.fallbackReason === "timeout") {
        next.executionSummary.timeoutExecutions += 1;
      }
      if (execution.circuitBreakerState === "open") {
        next.executionSummary.circuitOpenExecutions += 1;
      }
    }
  }

  return next;
}

export function mergeRetentionRollupIntoSummary(
  summary: AnalyticsSummary,
  rollup: UsageRetentionRollup | null | undefined
): AnalyticsSummary {
  if (!rollup || rollup.prunedQueries === 0) {
    return summary;
  }

  const spendByCategory: Record<QueryMode, number> = {
    search: Number(
      (
        summary.spendByCategory.search + fromMicroUsd(rollup.spendMicroUsdByCategory.search)
      ).toFixed(6)
    ),
    news: Number(
      (summary.spendByCategory.news + fromMicroUsd(rollup.spendMicroUsdByCategory.news)).toFixed(6)
    ),
    scrape: Number(
      (
        summary.spendByCategory.scrape + fromMicroUsd(rollup.spendMicroUsdByCategory.scrape)
      ).toFixed(6)
    )
  };
  const settledSpendByCategory: Record<QueryMode, number> = {
    search: Number(
      (
        summary.settledSpendByCategory.search +
        fromMicroUsd(rollup.settledSpendMicroUsdByCategory.search)
      ).toFixed(6)
    ),
    news: Number(
      (
        summary.settledSpendByCategory.news +
        fromMicroUsd(rollup.settledSpendMicroUsdByCategory.news)
      ).toFixed(6)
    ),
    scrape: Number(
      (
        summary.settledSpendByCategory.scrape +
        fromMicroUsd(rollup.settledSpendMicroUsdByCategory.scrape)
      ).toFixed(6)
    )
  };
  const demoSpendByCategory: Record<QueryMode, number> = {
    search: Number(
      (
        summary.demoSpendByCategory.search + fromMicroUsd(rollup.demoSpendMicroUsdByCategory.search)
      ).toFixed(6)
    ),
    news: Number(
      (
        summary.demoSpendByCategory.news + fromMicroUsd(rollup.demoSpendMicroUsdByCategory.news)
      ).toFixed(6)
    ),
    scrape: Number(
      (
        summary.demoSpendByCategory.scrape + fromMicroUsd(rollup.demoSpendMicroUsdByCategory.scrape)
      ).toFixed(6)
    )
  };

  return {
    ...summary,
    totalQueries: summary.totalQueries + rollup.prunedQueries,
    totalDemoQueries: summary.totalDemoQueries + rollup.prunedDemoQueries,
    totalSpendUsd: Number(
      (spendByCategory.search + spendByCategory.news + spendByCategory.scrape).toFixed(6)
    ),
    settledSpendUsd: Number(
      (
        settledSpendByCategory.search +
        settledSpendByCategory.news +
        settledSpendByCategory.scrape
      ).toFixed(6)
    ),
    demoSpendUsd: Number(
      (demoSpendByCategory.search + demoSpendByCategory.news + demoSpendByCategory.scrape).toFixed(
        6
      )
    ),
    failedSpendUsd: Number(
      (summary.failedSpendUsd + fromMicroUsd(rollup.failedSpendMicroUsd)).toFixed(6)
    ),
    spendByCategory,
    settledSpendByCategory,
    demoSpendByCategory,
    executionSummary: {
      totalExecutions:
        summary.executionSummary.totalExecutions + rollup.executionSummary.totalExecutions,
      liveExecutions:
        summary.executionSummary.liveExecutions + rollup.executionSummary.liveExecutions,
      fallbackExecutions:
        summary.executionSummary.fallbackExecutions + rollup.executionSummary.fallbackExecutions,
      unavailableExecutions:
        summary.executionSummary.unavailableExecutions +
        rollup.executionSummary.unavailableExecutions,
      timeoutExecutions:
        summary.executionSummary.timeoutExecutions + rollup.executionSummary.timeoutExecutions,
      circuitOpenExecutions:
        summary.executionSummary.circuitOpenExecutions +
        rollup.executionSummary.circuitOpenExecutions,
      fallbackByCategory: {
        search:
          summary.executionSummary.fallbackByCategory.search +
          rollup.executionSummary.fallbackByCategory.search,
        news:
          summary.executionSummary.fallbackByCategory.news +
          rollup.executionSummary.fallbackByCategory.news,
        scrape:
          summary.executionSummary.fallbackByCategory.scrape +
          rollup.executionSummary.fallbackByCategory.scrape
      },
      fallbackReasonCounts: {
        timeout:
          summary.executionSummary.fallbackReasonCounts.timeout +
          rollup.executionSummary.fallbackReasonCounts.timeout,
        "circuit-open":
          summary.executionSummary.fallbackReasonCounts["circuit-open"] +
          rollup.executionSummary.fallbackReasonCounts["circuit-open"],
        unhealthy:
          summary.executionSummary.fallbackReasonCounts.unhealthy +
          rollup.executionSummary.fallbackReasonCounts.unhealthy,
        "adapter-error":
          summary.executionSummary.fallbackReasonCounts["adapter-error"] +
          rollup.executionSummary.fallbackReasonCounts["adapter-error"],
        "deterministic-provider":
          summary.executionSummary.fallbackReasonCounts["deterministic-provider"] +
          rollup.executionSummary.fallbackReasonCounts["deterministic-provider"],
        "missing-fallback":
          summary.executionSummary.fallbackReasonCounts["missing-fallback"] +
          rollup.executionSummary.fallbackReasonCounts["missing-fallback"]
      }
    }
  };
}

/**
 * Synthesizes a `PaymentAttempt` settlement evidence row for an expired settled
 * usage event whose settlement evidence was not yet recorded in `payment_attempts`.
 */
export function buildPreservedPaymentAttemptFromUsage(usage: UsageEvent): PaymentAttempt | null {
  if (usage.paymentStatus !== "settled" && !usage.paymentTxHash) {
    return null;
  }

  return {
    id: usage.paymentId ?? `pay_retained_${usage.id}`,
    endpoint: usage.endpoint,
    providerId: usage.providerId,
    amountUsd: usage.priceUsd,
    network: usage.network,
    asset: usage.asset,
    amount: usage.amount,
    evidenceKind: usage.paymentKind ?? "settled",
    payerPublicKey: usage.payerPublicKey,
    payToAddress: usage.payToAddress ?? "preserved-from-usage-retention",
    facilitatorUrl: usage.facilitatorUrl ?? "https://channels.openzeppelin.com/x402/testnet",
    status: "settled",
    transactionHash: usage.paymentTxHash,
    createdAt: usage.createdAt,
    sponsorshipGrantId: usage.sponsorshipGrantId,
    policyDecision: usage.policyDecision,
    paymentSource: usage.paymentSource,
    sponsorPublicKey: usage.sponsorPublicKey
  };
}

export function resolveResumeCursor(
  existing: AnalyticsRetentionCheckpoint | null,
  cutoffIso: string
): RetentionCursor | null {
  if (!existing || existing.completed || !existing.cursor) {
    return null;
  }
  if (existing.cutoffIso !== cutoffIso) {
    return null;
  }
  return existing.cursor;
}

export function formatRetentionReport(
  result: AnalyticsRetentionResult,
  format: "text" | "json" = "text"
): string {
  if (format === "json") {
    return JSON.stringify(result, null, 2);
  }

  const cursorLabel = result.checkpoint.cursor
    ? `${result.checkpoint.cursor.createdAt}#${result.checkpoint.cursor.id}`
    : "none";
  return [
    `Retention job: ${result.jobName}`,
    `Cutoff: ${result.cutoffIso}`,
    `Batch size: ${result.batchSize}`,
    `Batches run: ${result.batchesRun}`,
    `Pruned usage rows: ${result.prunedCount}`,
    `Preserved settlement evidence rows: ${result.preservedEvidenceCount}`,
    `Remaining expired rows: ${result.remainingExpiredCount}`,
    `Checkpoint cursor: ${cursorLabel}`,
    `Completed: ${result.completed ? "yes" : "no"}`
  ].join("\n");
}
