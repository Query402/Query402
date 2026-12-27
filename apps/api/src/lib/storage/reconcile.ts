import type { PaymentAttempt, UsageEvent } from "@query402/shared";
import type {
  ReconciliationCounts,
  ReconciliationExample,
  ReconciliationIssueCategory,
  ReconciliationOptions,
  ReconciliationReport
} from "./types.js";

export const DEFAULT_RECONCILIATION_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_RECONCILIATION_EXAMPLES = 3;

const ISSUE_ORDER: ReconciliationIssueCategory[] = [
  "missing_payment_attempt",
  "multiple_usage_rows",
  "conflicting_values",
  "unlinked_legacy",
  "orphaned_payment_attempt"
];

function parseTime(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function withinWindow(usage: UsageEvent, payment: PaymentAttempt, windowMs: number): boolean {
  const usageTime = parseTime(usage.createdAt);
  const paymentTime = parseTime(payment.createdAt);
  if (usageTime === null || paymentTime === null) {
    return false;
  }
  return Math.abs(usageTime - paymentTime) <= windowMs;
}

function normalizeOptions(options: ReconciliationOptions = {}) {
  const windowMs =
    Number.isFinite(options.windowMs) && (options.windowMs ?? -1) >= 0
      ? options.windowMs!
      : DEFAULT_RECONCILIATION_WINDOW_MS;
  const maxExamples =
    Number.isFinite(options.maxExamples) && (options.maxExamples ?? -1) >= 0
      ? Math.floor(options.maxExamples!)
      : DEFAULT_RECONCILIATION_EXAMPLES;
  return { windowMs, maxExamples };
}

function emptyCounts(usageEvents: number, paymentAttempts: number): ReconciliationCounts {
  return {
    usageEvents,
    paymentAttempts,
    matched: 0,
    missingPaymentAttempts: 0,
    multipleUsageRows: 0,
    conflictingProviderOrNetwork: 0,
    unlinkedLegacyRows: 0,
    orphanedPaymentAttempts: 0
  };
}

/**
 * Read-only reconciliation of usage events against payment attempts. Matching
 * is by usage.paymentId and is limited to a bounded time window; legacy rows
 * without a paymentId are reported separately instead of being guessed.
 */
export function buildReconciliationReport(input: {
  usageEvents: readonly UsageEvent[];
  paymentAttempts: readonly PaymentAttempt[];
  options?: ReconciliationOptions;
}): ReconciliationReport {
  const { windowMs, maxExamples } = normalizeOptions(input.options);
  const counts = emptyCounts(input.usageEvents.length, input.paymentAttempts.length);
  const paymentsById = new Map(input.paymentAttempts.map((payment) => [payment.id, payment]));
  const usageCountsByPaymentId = new Map<string, number>();

  for (const usage of input.usageEvents) {
    if (usage.paymentId) {
      usageCountsByPaymentId.set(
        usage.paymentId,
        (usageCountsByPaymentId.get(usage.paymentId) ?? 0) + 1
      );
    }
  }

  const examples: ReconciliationExample[] = [];
  const exampleCounts = new Map<ReconciliationIssueCategory, number>();

  const addExample = (example: ReconciliationExample) => {
    const current = exampleCounts.get(example.category) ?? 0;
    if (current >= maxExamples) {
      return;
    }
    exampleCounts.set(example.category, current + 1);
    examples.push(example);
  };

  const orderedUsage = [...input.usageEvents].sort((a, b) => {
    const timeA = parseTime(a.createdAt) ?? 0;
    const timeB = parseTime(b.createdAt) ?? 0;
    if (timeA !== timeB) {
      return timeB - timeA;
    }
    return a.id.localeCompare(b.id);
  });

  for (const usage of orderedUsage) {
    if (!usage.paymentId) {
      counts.unlinkedLegacyRows += 1;
      addExample({
        category: "unlinked_legacy",
        usageId: usage.id,
        providerId: usage.providerId,
        network: usage.network,
        reason: "usage event has no paymentId"
      });
      continue;
    }

    const payment = paymentsById.get(usage.paymentId);
    if (!payment) {
      counts.missingPaymentAttempts += 1;
      addExample({
        category: "missing_payment_attempt",
        usageId: usage.id,
        paymentId: usage.paymentId,
        providerId: usage.providerId,
        network: usage.network,
        reason: "payment attempt not found"
      });
      continue;
    }

    if (!withinWindow(usage, payment, windowMs)) {
      counts.missingPaymentAttempts += 1;
      addExample({
        category: "missing_payment_attempt",
        usageId: usage.id,
        paymentId: usage.paymentId,
        providerId: usage.providerId,
        network: usage.network,
        reason: "payment attempt outside time window"
      });
      continue;
    }

    if ((usageCountsByPaymentId.get(usage.paymentId) ?? 0) > 1) {
      counts.multipleUsageRows += 1;
      addExample({
        category: "multiple_usage_rows",
        usageId: usage.id,
        paymentId: usage.paymentId,
        providerId: usage.providerId,
        network: usage.network,
        reason: "payment attempt is referenced by multiple usage rows"
      });
      continue;
    }

    if (payment.providerId !== usage.providerId || payment.network !== usage.network) {
      counts.conflictingProviderOrNetwork += 1;
      addExample({
        category: "conflicting_values",
        usageId: usage.id,
        paymentId: usage.paymentId,
        providerId: usage.providerId,
        network: usage.network,
        reason: "providerId or network differs from payment attempt"
      });
      continue;
    }

    counts.matched += 1;
  }

  const orphanedPayments = input.paymentAttempts
    .filter((payment) => !usageCountsByPaymentId.has(payment.id))
    .sort((a, b) => {
      const timeA = parseTime(a.createdAt) ?? 0;
      const timeB = parseTime(b.createdAt) ?? 0;
      if (timeA !== timeB) {
        return timeB - timeA;
      }
      return a.id.localeCompare(b.id);
    });

  counts.orphanedPaymentAttempts = orphanedPayments.length;
  for (const payment of orphanedPayments) {
    addExample({
      category: "orphaned_payment_attempt",
      paymentId: payment.id,
      providerId: payment.providerId,
      network: payment.network,
      reason: "no usage event references this payment attempt"
    });
  }

  examples.sort((a, b) => {
    const categoryOrder = ISSUE_ORDER.indexOf(a.category) - ISSUE_ORDER.indexOf(b.category);
    if (categoryOrder !== 0) {
      return categoryOrder;
    }
    return (a.usageId ?? a.paymentId ?? "").localeCompare(b.usageId ?? b.paymentId ?? "");
  });

  return { windowMs, counts, examples };
}

/**
 * Render the report in a stable order. Only identifiers, provider, network and
 * a reason are emitted; payment payloads, payer keys, amounts and transaction
 * hashes are deliberately excluded.
 */
export function formatReconciliationReport(
  report: ReconciliationReport,
  format: "text" | "json" = "text"
): string {
  if (format === "json") {
    return JSON.stringify(report, null, 2);
  }

  const lines = [
    `Reconciliation window: ${report.windowMs}ms`,
    `Usage events: ${report.counts.usageEvents}`,
    `Payment attempts: ${report.counts.paymentAttempts}`,
    `Matched: ${report.counts.matched}`,
    `Missing payment attempts: ${report.counts.missingPaymentAttempts}`,
    `Multiple usage rows: ${report.counts.multipleUsageRows}`,
    `Conflicting provider/network: ${report.counts.conflictingProviderOrNetwork}`,
    `Unlinked legacy rows: ${report.counts.unlinkedLegacyRows}`,
    `Orphaned payment attempts: ${report.counts.orphanedPaymentAttempts}`,
    "",
    "Examples (redacted):"
  ];

  if (report.examples.length === 0) {
    lines.push("  none");
  } else {
    for (const example of report.examples) {
      const identifiers = [
        example.usageId ? `usage=${example.usageId}` : null,
        example.paymentId ? `payment=${example.paymentId}` : null,
        example.providerId ? `provider=${example.providerId}` : null,
        example.network ? `network=${example.network}` : null
      ]
        .filter(Boolean)
        .join(" ");
      lines.push(`  - ${example.category}: ${identifiers} (${example.reason})`);
    }
  }

  return lines.join("\n");
}
