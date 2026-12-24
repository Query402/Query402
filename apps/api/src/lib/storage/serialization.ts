import type {
  AnalyticsSummary,
  ExecutionFallbackReason,
  LatencyBucket,
  PaymentAttempt,
  QueryMode,
  SettlementDigest,
  UsageEvent
} from "@query402/shared";
import { DEFAULT_RECENT_LIMIT } from "./constants.js";
import type {
  AnalyticsQueryOptions,
  SettlementDigestAssetNetworkDelta,
  SettlementDigestComparison,
  SettlementDigestCounterDecrease
} from "./types.js";
import { MAX_SETTLEMENT_DIGEST_INPUT_BYTES } from "./types.js";

type UsageExecution = NonNullable<UsageEvent["execution"]>;

function emptySpendByCategory(): Record<QueryMode, number> {
  return { search: 0, news: 0, scrape: 0 };
}

function emptyLatencyBuckets(): Record<LatencyBucket, number> {
  return { "<1s": 0, "1-3s": 0, "3-10s": 0, ">10s": 0, unknown: 0 };
}

function classifyLatency(latencyMs: number): LatencyBucket {
  if (latencyMs <= 0) return "unknown";
  if (latencyMs < 1000) return "<1s";
  if (latencyMs < 3000) return "1-3s";
  if (latencyMs < 10000) return "3-10s";
  return ">10s";
}

function emptyExecutionSummary(): NonNullable<AnalyticsSummary["executionSummary"]> {
  return {
    totalExecutions: 0,
    liveExecutions: 0,
    fallbackExecutions: 0,
    unavailableExecutions: 0,
    timeoutExecutions: 0,
    circuitOpenExecutions: 0,
    fallbackByCategory: emptySpendByCategory(),
    fallbackReasonCounts: {
      timeout: 0,
      "circuit-open": 0,
      unhealthy: 0,
      "adapter-error": 0,
      "deterministic-provider": 0,
      "missing-fallback": 0
    }
  };
}

export function buildAnalyticsSummary(
  usage: UsageEvent[],
  payments: PaymentAttempt[],
  options?: AnalyticsQueryOptions
): AnalyticsSummary {
  const spendByCategory = usage.reduce<Record<QueryMode, number>>((acc, event) => {
    acc[event.mode] += event.priceUsd;
    return acc;
  }, emptySpendByCategory());

  const settledSpendByCategory = usage.reduce<Record<QueryMode, number>>((acc, event) => {
    if (event.paymentStatus === "settled") {
      acc[event.mode] += event.priceUsd;
    }
    return acc;
  }, emptySpendByCategory());

  const demoSpendByCategory = usage.reduce<Record<QueryMode, number>>((acc, event) => {
    if (event.paymentStatus === "demo-paid") {
      acc[event.mode] += event.priceUsd;
    }
    return acc;
  }, emptySpendByCategory());

  const settledSpendUsd = Number(
    Object.values(settledSpendByCategory)
      .reduce((sum, value) => sum + value, 0)
      .toFixed(6)
  );
  const demoSpendUsd = Number(
    Object.values(demoSpendByCategory)
      .reduce((sum, value) => sum + value, 0)
      .toFixed(6)
  );
  const failedSpendUsd = Number(
    usage
      .filter((event) => event.paymentStatus === "failed")
      .reduce((sum, event) => sum + event.priceUsd, 0)
      .toFixed(6)
  );
  const totalSpendUsd = Number(
    (spendByCategory.search + spendByCategory.news + spendByCategory.scrape).toFixed(6)
  );

  const executionSummary = usage.reduce<NonNullable<AnalyticsSummary["executionSummary"]>>(
    (acc, event) => {
      const execution = event.execution;
      if (!execution) {
        return acc;
      }

      acc.totalExecutions += 1;
      if (execution.source === "live") {
        acc.liveExecutions += 1;
      } else {
        acc.fallbackExecutions += 1;
        acc.fallbackByCategory[event.mode] += 1;
        const fallbackReason = execution.fallbackReason ?? "adapter-error";
        acc.fallbackReasonCounts[fallbackReason] += 1;

        if (execution.source === "unavailable") {
          acc.unavailableExecutions += 1;
        }
      }

      if (execution.fallbackReason === "timeout") {
        acc.timeoutExecutions += 1;
      }

      if (execution.circuitBreakerState === "open") {
        acc.circuitOpenExecutions += 1;
      }

      return acc;
    },
    emptyExecutionSummary()
  );

  const recentUsageLimit = options?.recentUsageLimit ?? DEFAULT_RECENT_LIMIT;
  const recentPaymentLimit = options?.recentPaymentLimit ?? DEFAULT_RECENT_LIMIT;

  const recentTransactions = payments.slice(0, recentPaymentLimit);

  return {
    totalQueries: usage.length,
    totalSpendUsd,
    settledSpendUsd,
    demoSpendUsd,
    failedSpendUsd,
    spendByCategory,
    settledSpendByCategory,
    demoSpendByCategory,
    executionSummary,
    totalDemoQueries: usage.filter((event) => event.paymentStatus === "demo-paid").length,
    totalSettledPayments: payments.filter((payment) => payment.status === "settled").length,
    spendByPaymentSource: payments.reduce<Record<string, number>>((acc, payment) => {
      const source = payment.paymentSource ?? "wallet";
      acc[source] = Number(((acc[source] ?? 0) + payment.amountUsd).toFixed(6));
      return acc;
    }, {}),
    recentDemoActivity: payments
      .filter((payment) => payment.status === "demo-paid")
      .slice(0, recentPaymentLimit),
    recentSettledPayments: payments
      .filter((payment) => payment.status === "settled")
      .slice(0, recentPaymentLimit),
    recentTransactions,
    recentUsage: usage.slice(0, recentUsageLimit)
  };
}

export function usageEventToRow(event: UsageEvent) {
  return {
    id: event.id,
    mode: event.mode,
    endpoint: event.endpoint,
    provider_id: event.providerId,
    query_or_url: event.queryOrUrl,
    price_usd: event.priceUsd,
    network: event.network,
    payment_status: event.paymentStatus,
    payment_kind: event.paymentKind ?? null,
    payment_tx_hash: event.paymentTxHash ?? null,
    asset: event.asset ?? null,
    pay_to_address: event.payToAddress ?? null,
    amount: event.amount ?? null,
    facilitator_url: event.facilitatorUrl ?? null,
    payer_public_key: event.payerPublicKey ?? null,
    trace_id: event.traceId,
    created_at: event.createdAt,
    latency_ms: event.latencyMs,
    execution_source: event.execution?.source ?? null,
    execution_used_fallback: event.execution?.usedFallback ? 1 : 0,
    execution_fallback_reason: event.execution?.fallbackReason ?? null,
    execution_latency_estimate_ms: event.execution?.latencyEstimateMs ?? null,
    execution_observed_duration_ms: event.execution?.observedDurationMs ?? null,
    execution_circuit_breaker_state: event.execution?.circuitBreakerState ?? null,
    sponsorship_grant_id: event.sponsorshipGrantId ?? null,
    policy_decision: event.policyDecision ?? null,
    payment_source: event.paymentSource ?? null,
    sponsor_public_key: event.sponsorPublicKey ?? null,
    price_outlier: event.priceOutlier ? 1 : 0,
    price_outlier_reason: event.priceOutlierReason ?? null,
    payment_id: event.paymentId ?? null
  };
}

export function rowToUsageEvent(row: Record<string, unknown>): UsageEvent {
  const hasExecutionMetadata =
    row.execution_source !== undefined ||
    row.execution_used_fallback !== undefined ||
    row.execution_fallback_reason !== undefined ||
    row.execution_latency_estimate_ms !== undefined ||
    row.execution_observed_duration_ms !== undefined ||
    row.execution_circuit_breaker_state !== undefined;

  const priceOutlier = row.price_outlier === 1 || row.price_outlier === true;

  return {
    id: String(row.id),
    mode: row.mode as QueryMode,
    endpoint: String(row.endpoint),
    providerId: String(row.provider_id),
    queryOrUrl: String(row.query_or_url),
    priceUsd: Number(row.price_usd),
    network: String(row.network),
    paymentStatus: row.payment_status as UsageEvent["paymentStatus"],
    paymentKind: row.payment_kind ? (row.payment_kind as UsageEvent["paymentKind"]) : undefined,
    paymentTxHash: row.payment_tx_hash ? String(row.payment_tx_hash) : undefined,
    asset: row.asset ? String(row.asset) : undefined,
    payToAddress: row.pay_to_address ? String(row.pay_to_address) : undefined,
    amount: row.amount ? String(row.amount) : undefined,
    facilitatorUrl: row.facilitator_url ? String(row.facilitator_url) : undefined,
    payerPublicKey: row.payer_public_key ? String(row.payer_public_key) : undefined,
    traceId: String(row.trace_id),
    createdAt: String(row.created_at),
    latencyMs: Number(row.latency_ms),
    execution: hasExecutionMetadata
      ? {
          providerId: String(row.provider_id),
          source: (row.execution_source ?? "unavailable") as UsageExecution["source"],
          usedFallback: Boolean(row.execution_used_fallback),
          fallbackReason: row.execution_fallback_reason
            ? (row.execution_fallback_reason as ExecutionFallbackReason)
            : undefined,
          latencyEstimateMs: Number(row.execution_latency_estimate_ms ?? row.latency_ms),
          observedDurationMs: Number(row.execution_observed_duration_ms ?? row.latency_ms),
          circuitBreakerState: row.execution_circuit_breaker_state
            ? (row.execution_circuit_breaker_state as UsageExecution["circuitBreakerState"])
            : undefined
        }
      : undefined,
    sponsorshipGrantId: row.sponsorship_grant_id ? String(row.sponsorship_grant_id) : undefined,
    policyDecision: row.policy_decision ? String(row.policy_decision) : undefined,
    paymentSource: row.payment_source
      ? (row.payment_source as UsageEvent["paymentSource"])
      : undefined,
    sponsorPublicKey: row.sponsor_public_key ? String(row.sponsor_public_key) : undefined,
    priceOutlier: priceOutlier || undefined,
    priceOutlierReason: row.price_outlier_reason ? String(row.price_outlier_reason) : undefined,
    paymentId: row.payment_id ? String(row.payment_id) : undefined
  };
}

export function paymentAttemptToRow(payment: PaymentAttempt) {
  return {
    id: payment.id,
    endpoint: payment.endpoint,
    provider_id: payment.providerId,
    amount_usd: payment.amountUsd,
    network: payment.network,
    asset: payment.asset ?? null,
    amount: payment.amount ?? null,
    evidence_kind: payment.evidenceKind ?? null,
    payer_public_key: payment.payerPublicKey ?? null,
    pay_to_address: payment.payToAddress,
    facilitator_url: payment.facilitatorUrl,
    status: payment.status,
    transaction_hash: payment.transactionHash ?? null,
    facilitator_result: payment.facilitatorResult
      ? JSON.stringify(payment.facilitatorResult)
      : null,
    error: payment.error ?? null,
    created_at: payment.createdAt,
    sponsorship_grant_id: payment.sponsorshipGrantId ?? null,
    policy_decision: payment.policyDecision ?? null,
    payment_source: payment.paymentSource ?? null,
    sponsor_public_key: payment.sponsorPublicKey ?? null,
    error_code: payment.errorCode ?? null
  };
}

export function rowToPaymentAttempt(row: Record<string, unknown>): PaymentAttempt {
  return {
    id: String(row.id),
    endpoint: String(row.endpoint),
    providerId: String(row.provider_id),
    amountUsd: Number(row.amount_usd),
    network: String(row.network),
    asset: row.asset ? String(row.asset) : undefined,
    amount: row.amount ? String(row.amount) : undefined,
    evidenceKind: row.evidence_kind
      ? (row.evidence_kind as PaymentAttempt["evidenceKind"])
      : undefined,
    payerPublicKey: row.payer_public_key ? String(row.payer_public_key) : undefined,
    payToAddress: String(row.pay_to_address),
    facilitatorUrl: String(row.facilitator_url),
    status: row.status as PaymentAttempt["status"],
    transactionHash: row.transaction_hash ? String(row.transaction_hash) : undefined,
    facilitatorResult: row.facilitator_result
      ? (JSON.parse(String(row.facilitator_result)) as Record<string, unknown>)
      : undefined,
    error: row.error ? String(row.error) : undefined,
    createdAt: String(row.created_at),
    sponsorshipGrantId: row.sponsorship_grant_id ? String(row.sponsorship_grant_id) : undefined,
    policyDecision: row.policy_decision ? String(row.policy_decision) : undefined,
    paymentSource: row.payment_source
      ? (row.payment_source as PaymentAttempt["paymentSource"])
      : undefined,
    sponsorPublicKey: row.sponsor_public_key ? String(row.sponsor_public_key) : undefined,
    errorCode: row.error_code ? (row.error_code as PaymentAttempt["errorCode"]) : undefined
  };
}

export class SettlementDigestInputError extends Error {
  readonly code = "invalid_settlement_digest" as const;

  constructor(message: string) {
    super(message);
    this.name = "SettlementDigestInputError";
  }
}

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function readObject(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SettlementDigestInputError(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function readNonNegativeInteger(
  value: unknown,
  field: string,
  label: string
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new SettlementDigestInputError(`${label}.${field} must be a non-negative integer`);
  }
  return value;
}

function readNonNegativeNumber(value: unknown, field: string, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new SettlementDigestInputError(`${label}.${field} must be a non-negative number`);
  }
  return value;
}

function readTimestamp(value: unknown, field: string, label: string): string {
  if (typeof value !== "string" || !TIMESTAMP_PATTERN.test(value)) {
    throw new SettlementDigestInputError(`${label}.${field} must be an ISO-8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new SettlementDigestInputError(`${label}.${field} is not a valid timestamp`);
  }
  return new Date(parsed).toISOString();
}

function measureInput(input: unknown): number {
  if (typeof input === "string") {
    return Buffer.byteLength(input, "utf8");
  }
  try {
    return Buffer.byteLength(JSON.stringify(input), "utf8");
  } catch {
    throw new SettlementDigestInputError("Settlement digest input is not serializable");
  }
}

export function parseSettlementDigestInput(
  input: unknown,
  label = "settlementDigest"
): SettlementDigest {
  if (measureInput(input) > MAX_SETTLEMENT_DIGEST_INPUT_BYTES) {
    throw new SettlementDigestInputError(
      `${label} exceeds the ${MAX_SETTLEMENT_DIGEST_INPUT_BYTES}-byte input limit`
    );
  }

  let raw = input;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      throw new SettlementDigestInputError(`${label} is not valid JSON`);
    }
  }

  const record = readObject(raw, label);
  const totalPaidRuns = readNonNegativeInteger(record.totalPaidRuns, "totalPaidRuns", label);
  const totalSettledAmountUsd = readNonNegativeNumber(
    record.totalSettledAmountUsd,
    "totalSettledAmountUsd",
    label
  );
  const withPaymentEvidence = readNonNegativeInteger(
    record.withPaymentEvidence,
    "withPaymentEvidence",
    label
  );
  const missingPaymentEvidence = readNonNegativeInteger(
    record.missingPaymentEvidence,
    "missingPaymentEvidence",
    label
  );

  if (withPaymentEvidence + missingPaymentEvidence !== totalPaidRuns) {
    throw new SettlementDigestInputError(
      `${label}.withPaymentEvidence + ${label}.missingPaymentEvidence must equal ${label}.totalPaidRuns`
    );
  }

  const groupsRecord = readObject(
    record.settledAmountByAssetNetwork,
    `${label}.settledAmountByAssetNetwork`
  );
  const groupEntries: Array<[string, number]> = [];
  for (const [key, value] of Object.entries(groupsRecord)) {
    if (!key.trim()) {
      throw new SettlementDigestInputError(`${label}.settledAmountByAssetNetwork has an empty group key`);
    }
    groupEntries.push([
      key,
      readNonNegativeNumber(value, `settledAmountByAssetNetwork["${key}"]`, label)
    ]);
  }
  groupEntries.sort(([left], [right]) => left.localeCompare(right));

  const generatedAt = readTimestamp(record.generatedAt, "generatedAt", label);
  const latestPaymentTimestamp =
    record.latestPaymentTimestamp === null
      ? null
      : readTimestamp(record.latestPaymentTimestamp, "latestPaymentTimestamp", label);

  return {
    totalPaidRuns,
    totalSettledAmountUsd,
    settledAmountByAssetNetwork: Object.fromEntries(groupEntries),
    withPaymentEvidence,
    missingPaymentEvidence,
    latestPaymentTimestamp,
    generatedAt
  };
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

function splitGroupKey(key: string): { asset: string | null; network: string } {
  // Digest keys are `${asset}:${network}` when the asset is known and
  // `${network}` otherwise. Networks themselves contain a colon.
  const separator = key.indexOf(":");
  if (separator <= 0 || key.indexOf(":", separator + 1) === -1) {
    return { asset: null, network: key };
  }
  return { asset: key.slice(0, separator), network: key.slice(separator + 1) };
}

function formatSigned(value: number, digits = 0): string {
  const rendered = digits > 0 ? value.toFixed(digits) : String(value);
  return value > 0 ? `+${rendered}` : rendered;
}

function buildAssetNetworkDeltas(
  baseline: Record<string, number>,
  candidate: Record<string, number>
): SettlementDigestAssetNetworkDelta[] {
  const keys = Array.from(
    new Set([...Object.keys(baseline), ...Object.keys(candidate)])
  ).sort((left, right) => left.localeCompare(right));

  return keys.map((key) => {
    const baselineUsd = baseline[key] ?? 0;
    const candidateUsd = candidate[key] ?? 0;
    const { asset, network } = splitGroupKey(key);
    return {
      key,
      asset,
      network,
      baselineUsd,
      candidateUsd,
      deltaUsd: roundUsd(candidateUsd - baselineUsd)
    };
  });
}

export function compareSettlementDigests(
  baselineInput: SettlementDigest,
  candidateInput: SettlementDigest
): SettlementDigestComparison {
  const baseline = parseSettlementDigestInput(baselineInput, "baseline");
  const candidate = parseSettlementDigestInput(candidateInput, "candidate");

  const baselineKeys = Object.keys(baseline.settledAmountByAssetNetwork);
  const candidateKeys = Object.keys(candidate.settledAmountByAssetNetwork);
  const baselineNetworks = new Set(baselineKeys.map((key) => splitGroupKey(key).network));
  const candidateNetworks = new Set(candidateKeys.map((key) => splitGroupKey(key).network));

  let incompatibilityReason: string | null = null;
  if (baselineNetworks.size > 0 && candidateNetworks.size > 0) {
    const shared = [...baselineNetworks].some((network) => candidateNetworks.has(network));
    if (!shared) {
      incompatibilityReason = `Captures target different networks (baseline: ${[
        ...baselineNetworks
      ]
        .sort()
        .join(", ")}; candidate: ${[...candidateNetworks].sort().join(", ")})`;
    }
  }

  const baselineTime = Date.parse(baseline.generatedAt);
  const candidateTime = Date.parse(candidate.generatedAt);
  const timestampsReversed = candidateTime < baselineTime;

  const assetNetworkDeltas = buildAssetNetworkDeltas(
    baseline.settledAmountByAssetNetwork,
    candidate.settledAmountByAssetNetwork
  );
  const newGroups = candidateKeys.filter((key) => !(key in baseline.settledAmountByAssetNetwork)).sort();
  const missingGroups = baselineKeys.filter((key) => !(key in candidate.settledAmountByAssetNetwork)).sort();

  const counterDecreases: SettlementDigestCounterDecrease[] = [];
  const warnings: string[] = [];

  if (timestampsReversed) {
    warnings.push(
      `Candidate capture (${candidate.generatedAt}) is older than the baseline (${baseline.generatedAt}); the comparison is reversed.`
    );
  }

  const counters: Array<{
    counter: SettlementDigestCounterDecrease["counter"];
    baseline: number;
    candidate: number;
    digits: number;
  }> = [
    {
      counter: "totalPaidRuns",
      baseline: baseline.totalPaidRuns,
      candidate: candidate.totalPaidRuns,
      digits: 0
    },
    {
      counter: "totalSettledAmountUsd",
      baseline: baseline.totalSettledAmountUsd,
      candidate: candidate.totalSettledAmountUsd,
      digits: 6
    },
    {
      counter: "withPaymentEvidence",
      baseline: baseline.withPaymentEvidence,
      candidate: candidate.withPaymentEvidence,
      digits: 0
    },
    {
      counter: "missingPaymentEvidence",
      baseline: baseline.missingPaymentEvidence,
      candidate: candidate.missingPaymentEvidence,
      digits: 0
    }
  ];

  for (const counter of counters) {
    if (counter.candidate < counter.baseline) {
      counterDecreases.push({
        counter: counter.counter,
        baseline: counter.baseline,
        candidate: counter.candidate,
        delta: roundUsd(counter.candidate - counter.baseline)
      });
      warnings.push(
        `${counter.counter} decreased from ${counter.baseline.toFixed(counter.digits)} to ${counter.candidate.toFixed(counter.digits)}; this is reported as a counter decrease, not negative spending.`
      );
    }
  }

  for (const delta of assetNetworkDeltas) {
    if (delta.deltaUsd < 0) {
      warnings.push(
        `Settled amount for ${delta.key} decreased from ${delta.baselineUsd.toFixed(6)} to ${delta.candidateUsd.toFixed(6)}; this is an observed decrease, not negative spending.`
      );
    }
  }

  if (incompatibilityReason) {
    warnings.push(
      "Incompatible captures: per-network deltas are reported for inspection only and should not be read as settlement activity."
    );
  }

  return {
    comparable: incompatibilityReason === null,
    incompatibilityReason,
    baselineGeneratedAt: baseline.generatedAt,
    candidateGeneratedAt: candidate.generatedAt,
    timestampsReversed,
    baseline,
    candidate,
    totalPaidRunsDelta: candidate.totalPaidRuns - baseline.totalPaidRuns,
    totalSettledAmountUsdDelta: roundUsd(
      candidate.totalSettledAmountUsd - baseline.totalSettledAmountUsd
    ),
    evidenceCoverage: {
      baselineWithEvidence: baseline.withPaymentEvidence,
      baselineMissingEvidence: baseline.missingPaymentEvidence,
      candidateWithEvidence: candidate.withPaymentEvidence,
      candidateMissingEvidence: candidate.missingPaymentEvidence,
      withEvidenceDelta: candidate.withPaymentEvidence - baseline.withPaymentEvidence,
      missingEvidenceDelta: candidate.missingPaymentEvidence - baseline.missingPaymentEvidence
    },
    assetNetworkDeltas,
    newGroups,
    missingGroups,
    counterDecreases,
    warnings
  };
}

export function formatSettlementDigestComparison(result: SettlementDigestComparison): string {
  const lines: string[] = [
    "Settlement digest comparison",
    `Baseline generated: ${result.baselineGeneratedAt}`,
    `Candidate generated: ${result.candidateGeneratedAt}`,
    `Status: ${result.comparable ? "comparable" : "incompatible"}`,
    `Timestamps reversed: ${result.timestampsReversed ? "yes" : "no"}`
  ];

  if (result.incompatibilityReason) {
    lines.push(`Incompatibility: ${result.incompatibilityReason}`);
  }

  lines.push("", "Counters:");
  lines.push(
    `  totalPaidRuns: ${result.baseline.totalPaidRuns} -> ${result.candidate.totalPaidRuns} (delta ${formatSigned(result.totalPaidRunsDelta)})`
  );
  lines.push(
    `  totalSettledAmountUsd: ${result.baseline.totalSettledAmountUsd.toFixed(6)} -> ${result.candidate.totalSettledAmountUsd.toFixed(6)} (delta ${formatSigned(result.totalSettledAmountUsdDelta, 6)})`
  );

  lines.push("", "Evidence coverage:");
  lines.push(
    `  withPaymentEvidence: ${result.evidenceCoverage.baselineWithEvidence} -> ${result.evidenceCoverage.candidateWithEvidence} (delta ${formatSigned(result.evidenceCoverage.withEvidenceDelta)})`
  );
  lines.push(
    `  missingPaymentEvidence: ${result.evidenceCoverage.baselineMissingEvidence} -> ${result.evidenceCoverage.candidateMissingEvidence} (delta ${formatSigned(result.evidenceCoverage.missingEvidenceDelta)})`
  );

  lines.push("", "Asset/network deltas:");
  if (result.assetNetworkDeltas.length === 0) {
    lines.push("  none");
  } else {
    for (const delta of result.assetNetworkDeltas) {
      lines.push(
        `  ${delta.key}: ${delta.baselineUsd.toFixed(6)} -> ${delta.candidateUsd.toFixed(6)} (delta ${formatSigned(delta.deltaUsd, 6)})`
      );
    }
  }

  lines.push("", `New groups: ${result.newGroups.length === 0 ? "none" : result.newGroups.join(", ")}`);
  lines.push(
    `Missing groups: ${result.missingGroups.length === 0 ? "none" : result.missingGroups.join(", ")}`
  );

  lines.push("", "Counter decreases:");
  if (result.counterDecreases.length === 0) {
    lines.push("  none");
  } else {
    for (const decrease of result.counterDecreases) {
      lines.push(
        `  ${decrease.counter}: ${decrease.baseline} -> ${decrease.candidate} (delta ${formatSigned(decrease.delta)})`
      );
    }
  }

  lines.push("", "Warnings:");
  if (result.warnings.length === 0) {
    lines.push("  none");
  } else {
    for (const warning of result.warnings) {
      lines.push(`  - ${warning}`);
    }
  }

  return lines.join("\n");
}
