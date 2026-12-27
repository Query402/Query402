import type {
  AnalyticsSummary,
  DailySettledSpendByNetwork,
  PaymentAttempt,
  UsageEvent,
  SettlementDigest
} from "@query402/shared";
import type { DailySettledSpendOptions } from "../analytics-daily-spend.js";

export interface PaginationOptions {
  limit?: number;
  offset?: number;
}

export interface UsageEventCursor {
  createdAt: string;
  id: string;
}

export interface UsagePaginationOptions extends PaginationOptions {
  cursor?: UsageEventCursor;
}

export interface AnalyticsQueryOptions {
  recentUsageLimit?: number;
  recentPaymentLimit?: number;
}

export interface PaymentAttemptRange {
  /** Inclusive lower bound, ISO-8601 UTC as written by `toISOString()`. */
  since: string;
  /** Inclusive upper bound, same format. */
  until: string;
  /** Most rows to return, newest first. */
  limit: number;
}

export type DailySettledSpendQueryOptions = DailySettledSpendOptions;

export interface PaymentUsagePair {
  payment: PaymentAttempt;
  usage: UsageEvent;
}

export interface ReconciliationOptions {
  /** Maximum absolute distance between usage and payment timestamps. */
  windowMs?: number;
  /** Maximum examples retained per issue category. */
  maxExamples?: number;
}

export type ReconciliationIssueCategory =
  | "missing_payment_attempt"
  | "multiple_usage_rows"
  | "conflicting_values"
  | "unlinked_legacy"
  | "orphaned_payment_attempt";

export interface ReconciliationExample {
  category: ReconciliationIssueCategory;
  usageId?: string;
  paymentId?: string;
  providerId?: string;
  network?: string;
  reason: string;
}

export interface ReconciliationCounts {
  usageEvents: number;
  paymentAttempts: number;
  matched: number;
  missingPaymentAttempts: number;
  multipleUsageRows: number;
  conflictingProviderOrNetwork: number;
  unlinkedLegacyRows: number;
  orphanedPaymentAttempts: number;
}

export interface ReconciliationReport {
  windowMs: number;
  counts: ReconciliationCounts;
  examples: ReconciliationExample[];
}

export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  responseJson: string;
  statusCode: number;
  expiresAt: string;
}

export type IdempotencyAcquireResult =
  | { state: "acquired" }
  | { state: "cached"; statusCode: number; body: unknown }
  | { state: "in_progress" };

export interface StorageRepository {
  isAvailable(): boolean;
  close(): void;

  saveUsageEvent(event: UsageEvent): Promise<void>;
  savePaymentAttempt(payment: PaymentAttempt): Promise<void>;
  persistPaymentAndUsage(pair: PaymentUsagePair): Promise<void>;

  getUsageEvents(options?: UsagePaginationOptions): Promise<UsageEvent[]>;
  getPaymentAttempts(options?: PaginationOptions): Promise<PaymentAttempt[]>;
  /** Attempts created in the range, newest first (ties by id, descending), at most `limit`. */
  getPaymentAttemptsInRange(range: PaymentAttemptRange): Promise<PaymentAttempt[]>;
  getAnalyticsSummary(options?: AnalyticsQueryOptions): Promise<AnalyticsSummary>;
  getDailySettledSpend(
    options?: DailySettledSpendQueryOptions
  ): Promise<DailySettledSpendByNetwork>;
  getSettlementDigest(): Promise<SettlementDigest>;
  /** Read-only usage/payment reconciliation diagnostic. */
  getReconciliationReport(options?: ReconciliationOptions): Promise<ReconciliationReport>;

  acquireIdempotencyLock(
    key: string,
    requestHash: string,
    ttlSeconds: number
  ): Promise<IdempotencyAcquireResult>;
  releaseIdempotencyLock(key: string): Promise<void>;
  cacheIdempotencyResponse(
    key: string,
    requestHash: string,
    statusCode: number,
    body: unknown,
    ttlSeconds: number
  ): Promise<void>;
  getCachedIdempotencyResponse(
    key: string,
    requestHash: string
  ): Promise<{ hit: true; statusCode: number; body: unknown } | { hit: false; conflict?: boolean }>;
}

export const MAX_SETTLEMENT_DIGEST_INPUT_BYTES = 256 * 1024;

export interface SettlementDigestAssetNetworkDelta {
  key: string;
  asset: string | null;
  network: string;
  baselineUsd: number;
  candidateUsd: number;
  deltaUsd: number;
}

export type SettlementDigestCounterName =
  | "totalPaidRuns"
  | "totalSettledAmountUsd"
  | "withPaymentEvidence"
  | "missingPaymentEvidence";

export interface SettlementDigestCounterDecrease {
  counter: SettlementDigestCounterName;
  baseline: number;
  candidate: number;
  delta: number;
}

export interface SettlementDigestEvidenceCoverage {
  baselineWithEvidence: number;
  baselineMissingEvidence: number;
  candidateWithEvidence: number;
  candidateMissingEvidence: number;
  withEvidenceDelta: number;
  missingEvidenceDelta: number;
}

export interface SettlementDigestComparison {
  comparable: boolean;
  incompatibilityReason: string | null;
  baselineGeneratedAt: string;
  candidateGeneratedAt: string;
  timestampsReversed: boolean;
  baseline: SettlementDigest;
  candidate: SettlementDigest;
  totalPaidRunsDelta: number;
  totalSettledAmountUsdDelta: number;
  evidenceCoverage: SettlementDigestEvidenceCoverage;
  assetNetworkDeltas: SettlementDigestAssetNetworkDelta[];
  newGroups: string[];
  missingGroups: string[];
  counterDecreases: SettlementDigestCounterDecrease[];
  warnings: string[];
}
