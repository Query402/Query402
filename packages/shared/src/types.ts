import { z } from "zod";
import {
  paidRouteErrorCodeSchema,
  signedGrantSchema,
  sponsorshipGrantSchema,
  sponsorshipChallengeSchema,
  demoScenarioSchema,
  demoScenarioManifestSchema
} from "./schemas.js";

export type QueryMode = "search" | "news" | "scrape";
export type ProviderCategory = QueryMode;
export type SourceType = "live" | "deterministic-fallback" | "unavailable";
export type Provenance = "mock" | "fallback" | "live" | "unknown";
export type ExecutionFallbackReason =
  | "timeout"
  | "circuit-open"
  | "unhealthy"
  | "adapter-error"
  | "deterministic-provider"
  | "missing-fallback";
export type CircuitBreakerState = "closed" | "half-open" | "open";
export type PaymentSource = "sponsored" | "wallet" | "demo";
export type PaidRouteErrorCode = z.infer<typeof paidRouteErrorCodeSchema>;

export type LatencyBucket = "<1s" | "1-3s" | "3-10s" | ">10s" | "unknown";

export type LatencyBand = "fast" | "standard" | "slow" | "not-verified";
export type ReliabilityBand = "demo" | "fallback" | "live" | "not-verified";
export type PaymentMode = "demo" | "x402" | "sponsored";
export type PaymentModeBand = "x402" | "demo" | "sponsored" | "not-verified";

export interface SponsorshipBudget {
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
  windowStart: string;
}

export interface SponsorshipGrantPreview {
  maxAmountUsd: number;
  ttlSeconds: number;
  expiresInSeconds: number;
  restrictions: {
    mode: QueryMode | null;
    providerId: string | null;
  };
}

export interface SponsorshipPreview {
  sponsorshipEnabled: boolean;
  storageAvailable: boolean;
  available: boolean;
  decision: string;
  network: string;
  wallet: string;
  mode: QueryMode;
  provider: string;
  providerName: string;
  grant: SponsorshipGrantPreview;
  quotedPriceUsd: number;
  priceFitsGrant: boolean;
  perWalletBudget: SponsorshipBudget;
  globalBudget: SponsorshipBudget;
  reason?: string;
}

export interface SlaBadges {
  latencyBand: LatencyBand;
  latencyLabel: string;
  reliabilityBand: ReliabilityBand;
  reliabilityLabel: string;
  paymentMode: PaymentMode | "not-verified";
  paymentLabel: string;
}

export interface ProviderExecutionMetadata {
  providerId: string;
  source: SourceType;
  usedFallback: boolean;
  /** True when the provider exceeded the execution timeout. */
  timedOut?: boolean;
  fallbackReason?: ExecutionFallbackReason;
  latencyEstimateMs: number;
  observedDurationMs: number;
  circuitBreakerState?: CircuitBreakerState;
}

export interface ProviderSlaBadge {
  latencyBand: LatencyBand;
  reliabilityBand: ReliabilityBand;
  paymentMode: PaymentModeBand;
  badgeCopy: string;
}

export interface ProviderCapability {
  id: string;
  name: string;
  category: ProviderCategory;
  priceUsd: number;
  sourceType: SourceType;
  latencyEstimateMs: number;
  enabled: boolean;
  hasFallback: boolean;
  caveat: string | null;
}

export interface ProviderDefinition {
  id: string;
  name: string;
  category: ProviderCategory;
  priceUsd: number;
  description: string;
  latencyEstimateMs: number;
  qualityScore: number;
  sourceType: SourceType;
  /** Optional for backward compatibility with pre-provenance catalog consumers. */
  provenance?: Provenance;
  enabled: boolean;
  slaBadge: ProviderSlaBadge;
  /** Dashboard-facing summary derived from slaBadge. */
  slaBadges: SlaBadges;
}

export interface ProviderResultItem {
  title: string;
  url: string;
  snippet: string;
  score: number;
}

export interface QueryResult {
  mode: QueryMode;
  providerId: string;
  providerName: string;
  priceUsd: number;
  latencyMs: number;
  timestamp: string;
  traceId: string;
  items: ProviderResultItem[];
  source: SourceType;
  execution: ProviderExecutionMetadata;
  raw?: Record<string, unknown>;
}

export type PaymentEvidenceStatus = "demo-paid" | "verified" | "settled" | "failed";

export interface BasePaymentEvidence {
  status: PaymentEvidenceStatus;
  network: string;
  amountUsd: number;
  payToAddress: string;
  facilitatorUrl: string;
  payerPublicKey?: string;
  error?: string;
}

export interface DemoPaymentEvidence extends BasePaymentEvidence {
  status: "demo-paid";
  demoId: string;
}

export interface VerifiedPaymentEvidence extends BasePaymentEvidence {
  status: "verified";
  paymentPayload: string;
}

export interface SettledPaymentEvidence extends BasePaymentEvidence {
  status: "settled";
  transactionHash: string;
  paymentPayload: string;
}

export interface FailedPaymentEvidence extends BasePaymentEvidence {
  status: "failed";
  error: string;
  paymentPayload?: string;
}

export type PaymentEvidence =
  DemoPaymentEvidence | VerifiedPaymentEvidence | SettledPaymentEvidence | FailedPaymentEvidence;

export interface UsageEvent {
  id: string;
  mode: QueryMode;
  endpoint: string;
  providerId: string;
  queryOrUrl: string;
  priceUsd: number;
  network: string;
  /**
   * "paid" is a legacy aggregated status meaning a wallet payment was accepted
   * but settlement state was not yet known; analytics resolves it through the
   * matching payment attempt.
   */
  paymentStatus: "verified" | "settled" | "failed" | "demo-paid" | "paid";
  paymentKind?: "demo" | "verified" | "settled" | "failed";
  paymentTxHash?: string;
  asset?: string;
  payToAddress?: string;
  amount?: string;
  facilitatorUrl?: string;
  payerPublicKey?: string;
  traceId: string;
  /** Payment attempt that produced this usage event. Optional on legacy rows. */
  paymentId?: string;
  /** Structured settlement evidence attached when a payment settles or fails. */
  paymentEvidence?: PaymentAttempt["evidence"];
  createdAt: string;
  latencyMs: number;
  execution?: ProviderExecutionMetadata;
  sponsorshipGrantId?: string;
  policyDecision?: string;
  paymentSource?: PaymentSource;
  sponsorPublicKey?: string;
  priceOutlier?: boolean;
  priceOutlierReason?: string;
}

export interface PaymentAttempt {
  id: string;
  endpoint: string;
  providerId: string;
  amountUsd: number;
  network: string;
  asset?: string;
  amount?: string;
  evidenceKind?: "demo" | "verified" | "settled" | "failed";
  payerPublicKey?: string;
  payToAddress: string;
  facilitatorUrl: string;
  status: "demo-paid" | "verified" | "settled" | "failed";
  transactionHash?: string;
  facilitatorResult?: Record<string, unknown>;
  error?: string;
  createdAt: string;
  sponsorshipGrantId?: string;
  policyDecision?: string;
  paymentSource?: PaymentSource;
  sponsorPublicKey?: string;
  errorCode?: PaidRouteErrorCode;
  /** Settlement lifecycle evidence captured by the x402 middleware. */
  evidence?: PaymentEvidence;
}

export interface AnalyticsSummary {
  totalQueries: number;
  totalSpendUsd: number;
  settledSpendUsd: number;
  demoSpendUsd: number;
  failedSpendUsd: number;
  spendByCategory: Record<QueryMode, number>;
  settledSpendByCategory: Record<QueryMode, number>;
  demoSpendByCategory: Record<QueryMode, number>;
  executionSummary: {
    totalExecutions: number;
    liveExecutions: number;
    fallbackExecutions: number;
    unavailableExecutions: number;
    timeoutExecutions: number;
    circuitOpenExecutions: number;
    fallbackByCategory: Record<QueryMode, number>;
    fallbackReasonCounts: Record<ExecutionFallbackReason, number>;
  };
  totalDemoQueries: number;
  totalSettledPayments: number;
  spendByPaymentSource: Record<string, number>;
  recentDemoActivity: PaymentAttempt[];
  recentSettledPayments: PaymentAttempt[];
  recentTransactions: PaymentAttempt[];
  recentUsage: UsageEvent[];
}

// Privacy-safe analytics types

/**
 * Aggregated metrics separated by demo and settlement status
 */
export interface SettlementMetrics {
  count: number;
  volumeUsd: number;
}

export interface CategoryMetrics {
  search: SettlementMetrics;
  news: SettlementMetrics;
  scrape: SettlementMetrics;
}

/**
 * Public analytics aggregation - privacy-safe, no raw queries/URLs/payer data
 */
export interface PrivacySafeAnalyticsAggregation {
  /** Demo-paid queries without settlement */
  demoPaid: {
    totalCount: number;
    totalVolumeUsd: number;
    byCategory: CategoryMetrics;
  };
  /** Verified payments - on-chain record exists */
  verified: {
    totalCount: number;
    totalVolumeUsd: number;
    byCategory: CategoryMetrics;
  };
  /** Settled payments - fully confirmed on-chain */
  settled: {
    totalCount: number;
    totalVolumeUsd: number;
    byCategory: CategoryMetrics;
  };
  /** Failed payment attempts */
  failed: {
    totalCount: number;
    totalVolumeUsd: number;
    byCategory: CategoryMetrics;
  };
}

/**
 * Redacted usage record for public analytics endpoints
 * No raw query text, URLs, or full payer addresses
 */
export interface PrivacySafeUsageRecord {
  id: string;
  mode: QueryMode;
  endpoint: string;
  providerId: string;
  priceUsd: number;
  paymentStatus: "demo-paid" | "paid" | "failed";
  createdAt: string;
  latencyMs: number;
  traceId: string;
  /** Hashed payer identifier (redacted in public endpoint) */
  payerHash?: string;
}

/**
 * Cursor-based pagination parameters
 */
export interface CursorPaginationParams {
  cursor?: string;
  limit: number;
}

export interface PaginatedAnalyticsResponse {
  success: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  data: PrivacySafeAnalyticsRecord[];
}

export interface PrivacySafeAnalyticsRecord {
  id: string;
  timestamp: string;
  payerAddress: string;
  volumeType: "demo" | "settled";
  amount: number;
  asset: string;
}

/**
 * Cursor-based pagination metadata returned alongside paginated results
 */
export interface CursorPaginationMeta {
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
}

/**
 * Detailed analytics for authorized access
 * Still redacts sensitive fields but includes more data
 */
export interface DetailedAnalyticsRecord {
  id: string;
  mode: QueryMode;
  endpoint: string;
  providerId: string;
  priceUsd: number;
  paymentStatus: "demo-paid" | "paid" | "failed";
  paymentTxHash?: string;
  payerKeyHash?: string;
  createdAt: string;
  latencyMs: number;
  traceId: string;
}

/**
 * Settled spend for one network on one UTC day. Monetary totals are exact
 * integer micro-USD (1 USD = 1,000,000 micro-USD) so fractional prices never
 * drift through floating point addition.
 */
export interface DailySettledSpendNetwork {
  network: string;
  settledCount: number;
  amountMicroUsd: string;
  amountUsd: number;
}

/**
 * One bounded UTC calendar day bucket. Days without activity are still present
 * when the requested window covers them: `networks` is empty and every total
 * is zero.
 */
export interface DailySettledSpendDay {
  day: string;
  networks: DailySettledSpendNetwork[];
  settledCount: number;
  amountMicroUsd: string;
  amountUsd: number;
  /** Verified-but-unsettled, failed and demo attempts, kept out of spend. */
  nonSettledCounts: {
    verified: number;
    failed: number;
    demoPaid: number;
  };
}

/**
 * Daily settled spend grouped by network.
 *
 * Duplicate transaction references: among settled attempts, attempts that
 * share a non-empty `transactionHash` are counted once (first attempt wins,
 * ordered by `createdAt` ascending then `id` ascending). The duplicate attempts
 * are reported in `duplicateTransactionReferences` and never added to spend.
 * Attempts without a transaction reference are each counted as settled.
 */
export interface DailySettledSpendByNetwork {
  /** Inclusive UTC day window covered by `days`. */
  window: {
    from: string;
    to: string;
    dayCount: number;
  };
  /** UTC days in ascending order, including empty days inside the window. */
  days: DailySettledSpendDay[];
  totals: {
    settledCount: number;
    amountMicroUsd: string;
    amountUsd: number;
    verifiedCount: number;
    failedCount: number;
    demoPaidCount: number;
  };
  duplicateTransactionReferences: {
    duplicateSettledCount: number;
    policy: "first-wins-by-transaction-hash";
  };
}

/**
 * Detailed analytics response for private/authorized endpoints
 */
export interface DetailedAnalyticsResponse {
  aggregation: PrivacySafeAnalyticsAggregation;
  dailySettledSpendByNetwork: DailySettledSpendByNetwork;
  records: DetailedAnalyticsRecord[];
  pagination: CursorPaginationMeta;
  /** Present on the protected endpoint; see PaymentFailureBreakdown. */
  paymentFailures?: PaymentFailureBreakdown;
  /** Present on the detailed analytics entry point; see SponsorshipUtilizationReport. */
  sponsorshipUtilization?: SponsorshipUtilizationReport;
}

/** `legacy` covers attempts saved before `paymentSource` existed or with a value this build does not know. */
export type PaymentFailureSource = PaymentSource | "legacy";

/** A known paid-route error code, or `unknown` for a missing or unrecognised one. */
export type PaymentFailureErrorKey = PaidRouteErrorCode | "unknown";

export interface PaymentFailureGroup {
  provider: string;
  source: PaymentFailureSource;
  /** Sample size: every attempt in the window for this provider and source. */
  attempts: number;
  failures: number;
  /** failures / attempts, or null when there were no attempts. */
  failureRate: number | null;
  /** True when `attempts` is below `lowSampleThreshold`; the rate is weak evidence. */
  lowSample: boolean;
  /** Failures by code. Always has every known code and `unknown`, so a missing code reads as 0. */
  errorCodes: Record<PaymentFailureErrorKey, number>;
}

export interface PaymentFailureSection {
  attempts: number;
  failures: number;
  failureRate: number | null;
  groups: PaymentFailureGroup[];
}

/** Payment failures over a bounded window, by provider, payment source and error code. */
export interface PaymentFailureBreakdown {
  window: { since: string; until: string };
  /** Most attempts read for the window. */
  sampleLimit: number;
  /** True when the window held at least `sampleLimit` attempts, so older ones were not counted. */
  truncated: boolean;
  lowSampleThreshold: number;
  /** Real payment traffic. */
  live: PaymentFailureSection;
  /** Demo traffic, kept out of `live` rates. */
  demo: PaymentFailureSection;
}

/**
 * Analytics configuration
 */
export interface AnalyticsConfig {
  /** Retention days for sensitive fields (queryOrUrl, payerPublicKey) */
  retentionDays: number;
  /** Maximum records per page */
  maxPageLimit: number;
  /** Default page limit */
  defaultPageLimit: number;
}

export type SponsorshipGrant = z.infer<typeof sponsorshipGrantSchema>;
export type SignedGrant = z.infer<typeof signedGrantSchema>;
export type SponsorshipChallenge = z.infer<typeof sponsorshipChallengeSchema>;
export type DemoScenario = z.infer<typeof demoScenarioSchema>;
export type DemoScenarioManifest = z.infer<typeof demoScenarioManifestSchema>;

export interface PrivacySafeAnalyticsResponse {
  aggregation: PrivacySafeAnalyticsAggregation;
  recentRecords: PrivacySafeUsageRecord[];
  pagination: CursorPaginationMeta;
}

export interface SettlementDigest {
  totalPaidRuns: number;
  totalSettledAmountUsd: number;
  settledAmountByAssetNetwork: Record<string, number>;
  withPaymentEvidence: number;
  missingPaymentEvidence: number;
  latestPaymentTimestamp: string | null;
  generatedAt: string;
}

export interface SponsorshipPreviewBudget {
  limitUsd: number;
  spentUsd: number;
  remainingUsd: number;
  windowStart: string;
}

export interface SponsorshipPreviewRestrictions {
  mode: QueryMode | null;
  providerId: string | null;
}

export interface SponsorshipPreviewGrant {
  maxAmountUsd: number;
  ttlSeconds: number;
  expiresInSeconds: number;
  restrictions: SponsorshipPreviewRestrictions;
}

export interface SponsorshipPreview {
  sponsorshipEnabled: boolean;
  storageAvailable: boolean;
  available: boolean;
  decision: string;
  network: string;
  wallet: string;
  mode: QueryMode;
  provider: string;
  providerName: string;
  grant: SponsorshipPreviewGrant;
  quotedPriceUsd: number;
  priceFitsGrant: boolean;
  perWalletBudget: SponsorshipPreviewBudget;
  globalBudget: SponsorshipPreviewBudget;
  reason?: string;
}

export type SponsorshipBudgetScope = "global" | "wallet";

/**
 * Explicit release event emitted when a sponsorship reservation is freed
 * (for example, when execution fails after reserving budget).
 */
export interface SponsorshipReleaseEvent {
  id: string;
  /** Wallet address whose reservation was released (also releases global budget). */
  wallet: string;
  /** Exact decimal amount released in the event currency (or USD when omitted). */
  amountUsd: number;
  /** Optional decimal amount string for exact micro-unit parsing. */
  amount?: string;
  /** Currency/asset code (e.g. "USDC", "XLM", "EURC", "USD"). Defaults to "USD". */
  asset?: string;
  /** ISO-8601 UTC timestamp when the release occurred. */
  releasedAt: string;
  /** Optional sponsorship grant identifier linked to the reservation. */
  sponsorshipGrantId?: string;
  /** Optional machine-readable reason for the release. */
  reason?: string;
}

/**
 * Exact per-currency sponsorship utilization totals for a single budget.
 * Monetary totals use exact integer micro-units (1 unit = 1,000,000 micro-units)
 * so fractional values never drift through floating-point addition.
 */
export interface SponsorshipUtilizationCurrencyTotals {
  currency: string;
  reservedCount: number;
  reservedMicroUnits: string;
  reservedAmount: number;
  settledCount: number;
  settledMicroUnits: string;
  settledAmount: number;
  releasedCount: number;
  releasedMicroUnits: string;
  releasedAmount: number;
  /** Active/pending reservations: max(0, reserved - settled - released). */
  outstandingMicroUnits: string;
  outstandingAmount: number;
  /** Net budget consumed: max(0, reserved - released). */
  netUtilizedMicroUnits: string;
  netUtilizedAmount: number;
  /** settledMicroUnits / reservedMicroUnits, or null when nothing was reserved. */
  settlementRate: number | null;
}

export interface SponsorshipBudgetUtilization {
  /** Stable budget identifier: "global" or "wallet:<walletKey>". */
  budgetId: string;
  scope: SponsorshipBudgetScope;
  /** Privacy-safe hashed wallet key for wallet budgets; null for global. */
  walletKey: string | null;
  /** Per-currency exact totals sorted alphabetically. Mixed currencies are never summed together. */
  currencies: SponsorshipUtilizationCurrencyTotals[];
}

/**
 * Flat, export-ready sponsorship utilization row (one per budget and currency),
 * suitable for JSON or RFC 4180 CSV export.
 */
export interface SponsorshipUtilizationExportRow {
  windowFrom: string;
  windowTo: string;
  budgetId: string;
  scope: SponsorshipBudgetScope;
  walletKey: string;
  currency: string;
  reservedCount: number;
  reservedMicroUnits: string;
  reservedAmount: number;
  settledCount: number;
  settledMicroUnits: string;
  settledAmount: number;
  releasedCount: number;
  releasedMicroUnits: string;
  releasedAmount: number;
  outstandingMicroUnits: string;
  outstandingAmount: number;
  netUtilizedMicroUnits: string;
  netUtilizedAmount: number;
  settlementRate: number | null;
}

/**
 * Sponsorship utilization report over a bounded UTC time window.
 *
 * Combines reservation, settlement, and release totals per budget (global and
 * per-wallet) with exact integer micro-unit arithmetic, segregated by currency.
 */
export interface SponsorshipUtilizationReport {
  window: {
    from: string;
    to: string;
    /** True when the window does not align to full UTC calendar day boundaries. */
    partialPeriod: boolean;
    durationMs: number;
  };
  /** Per-budget breakdowns (global first, then wallet budgets sorted by budgetId). */
  budgets: SponsorshipBudgetUtilization[];
  /** Overall totals per currency across the global scope (never double-counts wallet+global). */
  totalsByCurrency: SponsorshipUtilizationCurrencyTotals[];
  /** Flat exportable breakdown rows (one per budget + currency) for JSON/CSV consumers. */
  exportRows: SponsorshipUtilizationExportRow[];
  /** Transparent counts of records included, excluded, deduplicated, or skipped. */
  diagnostics: {
    includedPaymentCount: number;
    includedReleaseEventCount: number;
    excludedNonSponsoredCount: number;
    excludedOutOfWindowCount: number;
    skippedInvalidTimestampCount: number;
    skippedInvalidAmountCount: number;
    duplicateGrantSettlementCount: number;
  };
}
